import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DEFAULT_INDICATOR_SETTINGS, sanitizeIndicatorSettings } from '../../shared/indicators/defaults.js';
import { IndicatorSettingsStore } from '../src/services/indicatorSettingsStore.js';

describe('Stage 1: Central Indicator Settings Store & Defaults', () => {
    it('provides standard industry defaults and falls back safely on invalid/out-of-bounds values', () => {
        expect(DEFAULT_INDICATOR_SETTINGS.rsi.period).toBe(14);
        expect(DEFAULT_INDICATOR_SETTINGS.rsi.overbought).toBe(70);
        expect(DEFAULT_INDICATOR_SETTINGS.rsi.oversold).toBe(30);
        expect(DEFAULT_INDICATOR_SETTINGS.macd.fastPeriod).toBe(12);
        expect(DEFAULT_INDICATOR_SETTINGS.macd.slowPeriod).toBe(26);
        expect(DEFAULT_INDICATOR_SETTINGS.macd.signalPeriod).toBe(9);
        expect(DEFAULT_INDICATOR_SETTINGS.useLiveCandle).toBe(false);

        const { settings, warnings } = sanitizeIndicatorSettings({
            rsi: { period: -5, overbought: 150, oversold: 0 },
            bb: { stdDevMult: 99, maType: 'INVALID' },
            supertrend: { multiplier: -1 }
        });

        expect(settings.rsi.period).toBe(14);
        expect(settings.rsi.overbought).toBe(70);
        expect(settings.rsi.oversold).toBe(30);
        expect(settings.bb.stdDevMult).toBe(2);
        expect(settings.bb.maType).toBe('SMA');
        expect(settings.supertrend.multiplier).toBe(3);
        expect(warnings.length).toBeGreaterThan(0);
    });

    it('persists settings per user/strategy, supports named presets, resets, and audit logs across restarts', () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'ind-test-'));
        const dbPath = path.join(dir, 'indicators.db');

        try {
            const store1 = new IndicatorSettingsStore(dbPath);
            store1.saveSettings({
                userId: 'user1',
                strategyId: 'scalp',
                settings: {
                    ...DEFAULT_INDICATOR_SETTINGS,
                    rsi: { ...DEFAULT_INDICATOR_SETTINGS.rsi, enabled: true, period: 9, overbought: 75, oversold: 25 }
                },
                changedBy: 'user1',
                summary: 'Tuned RSI to 9'
            });

            store1.savePreset({
                userId: 'user1',
                name: 'Scalping 9',
                settings: {
                    ...DEFAULT_INDICATOR_SETTINGS,
                    rsi: { ...DEFAULT_INDICATOR_SETTINGS.rsi, enabled: true, period: 9 }
                }
            });
            store1.close();

            // Reopen DB after restart
            const store2 = new IndicatorSettingsStore(dbPath);
            const loaded = store2.getSettings('user1', 'scalp');
            expect(loaded.settings.rsi.enabled).toBe(true);
            expect(loaded.settings.rsi.period).toBe(9);
            expect(loaded.settings.rsi.overbought).toBe(75);

            const presets = store2.listPresets('user1');
            expect(presets).toHaveLength(1);
            expect(presets[0].name).toBe('Scalping 9');

            const logs = store2.getLogs('user1', 'scalp');
            expect(logs).toHaveLength(1);
            expect(logs[0].summary).toBe('Tuned RSI to 9');
            expect(logs[0].oldValue.rsi.period).toBe(14);
            expect(logs[0].newValue.rsi.period).toBe(9);

            // Reset single indicator
            const afterReset = store2.resetSettings({ userId: 'user1', strategyId: 'scalp', indicatorKey: 'rsi' });
            expect(afterReset.settings.rsi.period).toBe(14);

            // Delete preset
            expect(store2.deletePreset({ userId: 'user1', name: 'Scalping 9' })).toBe(true);
            expect(store2.listPresets('user1')).toHaveLength(0);
            store2.close();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
