import Database from 'better-sqlite3';
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { cloneDefaultIndicatorSettings, sanitizeIndicatorSettings } from '../../../shared/indicators/defaults.js';

export class IndicatorSettingsStore {
    db;
    jsonFile;

    constructor(dbPath = path.join(process.cwd(), '.cache', 'indicators.db')) {
        if (dbPath !== ':memory:') {
            mkdirSync(path.dirname(dbPath), { recursive: true });
        }
        this.db = new Database(dbPath);
        this.db.pragma('journal_mode = WAL');
        this.initSchema();
        this.jsonFile = path.join(process.cwd(), '.data', 'indicator-settings.json');
    }

    initSchema() {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS indicator_settings (
                user_id TEXT NOT NULL,
                strategy_id TEXT NOT NULL,
                settings_json TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (user_id, strategy_id)
            );

            CREATE TABLE IF NOT EXISTS indicator_presets (
                user_id TEXT NOT NULL,
                name TEXT NOT NULL,
                settings_json TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (user_id, name)
            );

            CREATE TABLE IF NOT EXISTS indicator_change_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id TEXT NOT NULL,
                strategy_id TEXT NOT NULL,
                timestamp INTEGER NOT NULL,
                changed_by TEXT NOT NULL,
                summary TEXT NOT NULL,
                old_value_json TEXT NOT NULL,
                new_value_json TEXT NOT NULL
            );
        `);
    }

    getSettings(userId = 'default', strategyId = 'default') {
        const row = this.db
            .prepare('SELECT settings_json FROM indicator_settings WHERE user_id = ? AND strategy_id = ?')
            .get(userId, strategyId);
        if (!row) {
            return { settings: cloneDefaultIndicatorSettings(), warnings: [] };
        }
        try {
            const parsed = JSON.parse(row.settings_json);
            return sanitizeIndicatorSettings(parsed);
        } catch {
            return {
                settings: cloneDefaultIndicatorSettings(),
                warnings: ['Stored indicator settings were corrupted; reverted safely to defaults.']
            };
        }
    }

    saveSettings({ userId = 'default', strategyId = 'default', settings, changedBy = 'user', summary = 'Updated indicator settings' }) {
        const prev = this.getSettings(userId, strategyId).settings;
        const { settings: clean, warnings } = sanitizeIndicatorSettings(settings);
        const now = Date.now();

        this.db
            .prepare(`
                INSERT INTO indicator_settings (user_id, strategy_id, settings_json, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(user_id, strategy_id) DO UPDATE SET
                    settings_json = excluded.settings_json,
                    updated_at = excluded.updated_at
            `)
            .run(userId, strategyId, JSON.stringify(clean), now);

        this.db
            .prepare(`
                INSERT INTO indicator_change_logs (user_id, strategy_id, timestamp, changed_by, summary, old_value_json, new_value_json)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            `)
            .run(userId, strategyId, now, changedBy, summary, JSON.stringify(prev), JSON.stringify(clean));

        const mirror = this.readJsonMirror();
        mirror.version = 1;
        mirror.updatedAt = new Date().toISOString();
        mirror.settings = mirror.settings || {};
        mirror.settings[`${userId}:${strategyId}`] = clean;
        mirror.logs = Array.isArray(mirror.logs) ? mirror.logs : [];
        mirror.logs.unshift({ timestamp: now, changedBy, summary, oldValue: prev, newValue: clean });
        mirror.logs = mirror.logs.slice(0, 500);
        this.writeJsonMirror(mirror);

        return { settings: clean, warnings };
    }

    resetSettings({ userId = 'default', strategyId = 'default', indicatorKey = null, changedBy = 'user' }) {
        const defaults = cloneDefaultIndicatorSettings();
        const current = this.getSettings(userId, strategyId).settings;
        if (!indicatorKey) {
            return this.saveSettings({
                userId,
                strategyId,
                settings: defaults,
                changedBy,
                summary: 'Reset all indicators to defaults'
            });
        }
        if (!(indicatorKey in defaults)) {
            return { settings: current, warnings: [`Unknown indicator "${indicatorKey}"`] };
        }
        const next = { ...current, [indicatorKey]: defaults[indicatorKey], activePreset: 'Custom' };
        return this.saveSettings({
            userId,
            strategyId,
            settings: next,
            changedBy,
            summary: `Reset ${indicatorKey} to default`
        });
    }

    listPresets(userId = 'default') {
        return this.db
            .prepare('SELECT name, settings_json, updated_at FROM indicator_presets WHERE user_id = ? ORDER BY name ASC')
            .all(userId)
            .map((r) => ({
                name: r.name,
                settings: sanitizeIndicatorSettings(JSON.parse(r.settings_json)).settings,
                updatedAt: r.updated_at
            }));
    }

    savePreset({ userId = 'default', name, settings }) {
        const cleanName = String(name || '').trim();
        if (!cleanName) throw new Error('Preset name is required.');
        const { settings: clean, warnings } = sanitizeIndicatorSettings({ ...settings, activePreset: cleanName });
        const now = Date.now();
        this.db
            .prepare(`
                INSERT INTO indicator_presets (user_id, name, settings_json, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(user_id, name) DO UPDATE SET
                    settings_json = excluded.settings_json,
                    updated_at = excluded.updated_at
            `)
            .run(userId, cleanName, JSON.stringify(clean), now);
        return { name: cleanName, settings: clean, warnings };
    }

    loadPreset({ userId = 'default', strategyId = 'default', name, changedBy = 'user' }) {
        const row = this.db
            .prepare('SELECT settings_json FROM indicator_presets WHERE user_id = ? AND name = ?')
            .get(userId, name);
        if (!row) throw new Error(`Preset "${name}" not found.`);
        const parsed = JSON.parse(row.settings_json);
        return this.saveSettings({
            userId,
            strategyId,
            settings: { ...parsed, activePreset: name },
            changedBy,
            summary: `Loaded preset "${name}"`
        });
    }

    deletePreset({ userId = 'default', name }) {
        const res = this.db
            .prepare('DELETE FROM indicator_presets WHERE user_id = ? AND name = ?')
            .run(userId, name);
        return res.changes > 0;
    }

    getLogs(userId = 'default', strategyId = 'default', limit = 50) {
        return this.db
            .prepare('SELECT * FROM indicator_change_logs WHERE user_id = ? AND strategy_id = ? ORDER BY timestamp DESC, id DESC LIMIT ?')
            .all(userId, strategyId, limit)
            .map((r) => ({
                id: r.id,
                timestamp: r.timestamp,
                changedBy: r.changed_by,
                summary: r.summary,
                oldValue: JSON.parse(r.old_value_json),
                newValue: JSON.parse(r.new_value_json)
            }));
    }

    readJsonMirror() {
        try {
            return JSON.parse(readFileSync(this.jsonFile, 'utf8'));
        } catch {
            return { version: 1, settings: {}, presets: {}, logs: [] };
        }
    }

    writeJsonMirror(payload) {
        mkdirSync(path.dirname(this.jsonFile), { recursive: true });
        const tempPath = `${this.jsonFile}.tmp`;
        writeFileSync(tempPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
        renameSync(tempPath, this.jsonFile);
    }

    close() {
        this.db.close();
    }
}
