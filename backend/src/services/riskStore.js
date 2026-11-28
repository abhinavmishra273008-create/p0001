import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

export const DEFAULT_RISK_SETTINGS = {
    accountId: 'default',
    strategyId: 'default',
    paperMode: false,

    // 1. Stop Loss
    slEnabled: true,
    slMode: 'POINTS', // 'POINTS' | 'PERCENT'
    slValue: 20,

    // 2. Cost-to-Cost (CTC)
    ctcEnabled: true,
    ctcTriggerPoints: 30,
    ctcBufferPoints: 0,

    // 3. Profit Lock
    profitLockEnabled: false,
    profitLockTrigger: 1000,
    profitLockAmount: 800,
    profitLockTrailing: false,

    // 4. Universal Exit
    universalExitEnabled: true,
    maxDailyLoss: 2000,
    maxDailyProfitEnabled: false,
    maxDailyProfit: 5000,

    // 5. Consecutive SL Hit Limit
    consecutiveSlEnabled: true,
    maxConsecutiveSlHits: 3,
    consecutiveSlResetRule: 'NON_LOSS' // 'NON_LOSS' | 'STRICT_PROFIT' | 'NEXT_DAY_ONLY'
};

export function getIstTradingDate(now = new Date()) {
    const formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    });
    return formatter.format(now); // YYYY-MM-DD
}

export class RiskStore {
    db;

    constructor(dbPath = path.join(process.cwd(), '.cache', 'risk.db')) {
        if (dbPath !== ':memory:') {
            mkdirSync(path.dirname(dbPath), { recursive: true });
        }
        this.db = new Database(dbPath);
        this.db.pragma('journal_mode = WAL');
        this.initSchema();
    }

    initSchema() {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS risk_settings (
                account_id TEXT NOT NULL,
                strategy_id TEXT NOT NULL,
                settings_json TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (account_id, strategy_id)
            );

            CREATE TABLE IF NOT EXISTS risk_daily_state (
                account_id TEXT NOT NULL,
                strategy_id TEXT NOT NULL,
                trading_date TEXT NOT NULL,
                realized_pnl REAL NOT NULL DEFAULT 0,
                consecutive_sl_hits INTEGER NOT NULL DEFAULT 0,
                algo_state TEXT NOT NULL DEFAULT 'RUNNING',
                stop_reason TEXT,
                stop_rule TEXT,
                manual_override_at INTEGER,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (account_id, strategy_id)
            );

            CREATE TABLE IF NOT EXISTS risk_guards (
                id TEXT PRIMARY KEY,
                account_id TEXT NOT NULL,
                strategy_id TEXT NOT NULL,
                symbol TEXT NOT NULL,
                side TEXT NOT NULL,
                quantity INTEGER NOT NULL,
                entry_price REAL NOT NULL,
                status TEXT NOT NULL,
                guard_json TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                closed_at INTEGER
            );

            CREATE TABLE IF NOT EXISTS risk_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                account_id TEXT NOT NULL,
                strategy_id TEXT NOT NULL,
                timestamp INTEGER NOT NULL,
                rule TEXT NOT NULL,
                symbol TEXT,
                side TEXT,
                price REAL,
                pnl REAL,
                mode TEXT NOT NULL DEFAULT 'LIVE',
                detail TEXT
            );
        `);
    }

    getSettings(accountId = 'default', strategyId = 'default') {
        const row = this.db
            .prepare('SELECT settings_json FROM risk_settings WHERE account_id = ? AND strategy_id = ?')
            .get(accountId, strategyId);
        if (!row) return { ...DEFAULT_RISK_SETTINGS, accountId, strategyId };
        try {
            return { ...DEFAULT_RISK_SETTINGS, ...JSON.parse(row.settings_json), accountId, strategyId };
        } catch {
            return { ...DEFAULT_RISK_SETTINGS, accountId, strategyId };
        }
    }

    saveSettings(settings) {
        const accountId = settings.accountId || 'default';
        const strategyId = settings.strategyId || 'default';
        const merged = { ...DEFAULT_RISK_SETTINGS, ...settings, accountId, strategyId };
        this.db
            .prepare(`
                INSERT INTO risk_settings (account_id, strategy_id, settings_json, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(account_id, strategy_id) DO UPDATE SET
                    settings_json = excluded.settings_json,
                    updated_at = excluded.updated_at
            `)
            .run(accountId, strategyId, JSON.stringify(merged), Date.now());
        return merged;
    }

    getDailyState(accountId = 'default', strategyId = 'default', today = getIstTradingDate()) {
        const row = this.db
            .prepare('SELECT * FROM risk_daily_state WHERE account_id = ? AND strategy_id = ?')
            .get(accountId, strategyId);

        if (!row || row.trading_date !== today) {
            const fresh = {
                accountId,
                strategyId,
                tradingDate: today,
                realizedPnl: 0,
                consecutiveSlHits: 0,
                algoState: 'RUNNING',
                stopReason: null,
                stopRule: null,
                manualOverrideAt: null,
                updatedAt: Date.now()
            };
            this.saveDailyState(fresh);
            return fresh;
        }

        return {
            accountId: row.account_id,
            strategyId: row.strategy_id,
            tradingDate: row.trading_date,
            realizedPnl: Number(row.realized_pnl || 0),
            consecutiveSlHits: Number(row.consecutive_sl_hits || 0),
            algoState: row.algo_state || 'RUNNING',
            stopReason: row.stop_reason || null,
            stopRule: row.stop_rule || null,
            manualOverrideAt: row.manual_override_at || null,
            updatedAt: Number(row.updated_at || Date.now())
        };
    }

    saveDailyState(state) {
        const now = Date.now();
        this.db
            .prepare(`
                INSERT INTO risk_daily_state (
                    account_id, strategy_id, trading_date, realized_pnl,
                    consecutive_sl_hits, algo_state, stop_reason, stop_rule,
                    manual_override_at, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(account_id, strategy_id) DO UPDATE SET
                    trading_date = excluded.trading_date,
                    realized_pnl = excluded.realized_pnl,
                    consecutive_sl_hits = excluded.consecutive_sl_hits,
                    algo_state = excluded.algo_state,
                    stop_reason = excluded.stop_reason,
                    stop_rule = excluded.stop_rule,
                    manual_override_at = excluded.manual_override_at,
                    updated_at = excluded.updated_at
            `)
            .run(
                state.accountId || 'default',
                state.strategyId || 'default',
                state.tradingDate || getIstTradingDate(),
                Number(state.realizedPnl || 0),
                Number(state.consecutiveSlHits || 0),
                state.algoState || 'RUNNING',
                state.stopReason || null,
                state.stopRule || null,
                state.manualOverrideAt || null,
                now
            );
        return { ...state, updatedAt: now };
    }

    saveGuard(guard) {
        this.db
            .prepare(`
                INSERT INTO risk_guards (
                    id, account_id, strategy_id, symbol, side, quantity,
                    entry_price, status, guard_json, created_at, closed_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    status = excluded.status,
                    guard_json = excluded.guard_json,
                    closed_at = excluded.closed_at
            `)
            .run(
                guard.id,
                guard.accountId || 'default',
                guard.strategyId || 'default',
                guard.symbol,
                guard.side,
                guard.quantity,
                guard.entryPrice,
                guard.status,
                JSON.stringify(guard),
                guard.createdAt || Date.now(),
                guard.closedAt || null
            );
    }

    loadGuards(accountId = 'default', strategyId = 'default') {
        const activeRows = this.db
            .prepare("SELECT guard_json FROM risk_guards WHERE account_id = ? AND strategy_id = ? AND status = 'ACTIVE' ORDER BY created_at DESC")
            .all(accountId, strategyId);
        const historyRows = this.db
            .prepare("SELECT guard_json FROM risk_guards WHERE account_id = ? AND strategy_id = ? AND status != 'ACTIVE' ORDER BY closed_at DESC LIMIT 50")
            .all(accountId, strategyId);

        const parse = (r) => {
            try {
                return JSON.parse(r.guard_json);
            } catch {
                return null;
            }
        };

        return {
            active: activeRows.map(parse).filter(Boolean),
            history: historyRows.map(parse).filter(Boolean)
        };
    }

    appendLog({ accountId = 'default', strategyId = 'default', timestamp = Date.now(), rule, symbol = null, side = null, price = null, pnl = null, mode = 'LIVE', detail = '' }) {
        const info = this.db
            .prepare(`
                INSERT INTO risk_logs (account_id, strategy_id, timestamp, rule, symbol, side, price, pnl, mode, detail)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `)
            .run(accountId, strategyId, timestamp, rule, symbol, side, price, pnl, mode, detail);

        return {
            id: Number(info.lastInsertRowid),
            accountId,
            strategyId,
            timestamp,
            rule,
            symbol,
            side,
            price,
            pnl,
            mode,
            detail
        };
    }

    getLogs(accountId = 'default', strategyId = 'default', limit = 100) {
        return this.db
            .prepare('SELECT * FROM risk_logs WHERE account_id = ? AND strategy_id = ? ORDER BY timestamp DESC, id DESC LIMIT ?')
            .all(accountId, strategyId, limit)
            .map((r) => ({
                id: r.id,
                accountId: r.account_id,
                strategyId: r.strategy_id,
                timestamp: r.timestamp,
                rule: r.rule,
                symbol: r.symbol,
                side: r.side,
                price: r.price,
                pnl: r.pnl,
                mode: r.mode,
                detail: r.detail
            }));
    }

    close() {
        this.db.close();
    }
}
