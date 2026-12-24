import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { EventEmitter } from 'node:events';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDebugEnabled, logDebug, logInfo, logWarn } from '../logger.js';
import { candleDirection } from '../../../shared/indicators/candleColor.js';
import { calculateOrderCharges, calculateRoundTripPnl, normalizeChargeRates, sumTradeLogCharges } from '../../../shared/charges.js';
import { evaluateIndicatorState } from './indicatorEvaluator.js';
import { marketableLimitPrice } from './signalManager.js';
import {
    resolveOptionContract,
    resolveOptionContractByDelta,
    resolveOptionContractByStrike
} from '../services/optionStrikeService.js';
import {
    HA_HOLD_STRATEGY_ID,
    getHaHoldWarnings,
    validateHaHoldRule
} from './haHoldRuleStore.js';

export const HA_HOLD_EXIT_REASONS = {
    INITIAL_STOP: 'INITIAL_STOP',
    PROFIT_TARGET_HIT: 'PROFIT_TARGET_HIT',
    CTC_COST_EXIT: 'CTC_COST_EXIT',
    SQUARE_OFF_TIME: 'SQUARE_OFF_TIME',
    UNIVERSAL_PROFIT: 'HA_UNIVERSAL_PROFIT',
    UNIVERSAL_EXIT: 'UNIVERSAL_EXIT',
    MANUAL_RISK_EXIT: 'MANUAL_RISK_EXIT',
    MANUAL_EXIT: 'MANUAL_EXIT',
    CLOSED_DURING_DOWNTIME: 'CLOSED_DURING_DOWNTIME'
};

export const PROFIT_TARGET_DONE = 'PROFIT_TARGET_DONE';
const CAPITAL_RETRY_MS = 30_000;
const EXIT_RETRY_MS = 1_000;

const POSITION_STATES = new Set(['IN_POSITION', 'ENTERING', 'EXITING']);
const SCHEDULE_LOCKED_STATES = new Set(['IN_POSITION', 'ENTERING', 'EXITING', 'RISK_LOCKED', 'DISABLED', 'PAUSED', 'MAX_TRADES_DONE', PROFIT_TARGET_DONE]);
const LOCKABLE_STATES = new Set(['WAITING_FOR_START_TIME', 'SCANNING_GREEN_ENTRY', 'NO_NEW_ENTRIES']);
const TICK_INTERVAL = 'ONE_MINUTE';

function istDayKey(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(date);
    const get = (type) => parts.find((part) => part.type === type)?.value;
    return `${get('year')}-${get('month')}-${get('day')}`;
}

function istClockMs(ms = Date.now()) {
    return new Date(Number(ms) + 19_800_000).toISOString().slice(11, 23);
}

function minuteBucketSec(ms = Date.now()) {
    return Math.floor(Number(ms) / 60_000) * 60;
}

const round2 = (n) => Math.round(Number(n) * 100) / 100;
const makeTradeId = () => `A2-${crypto.randomUUID().slice(0, 12)}`;

/** Realized P&L of a trade log: each BUY paired with the next SELL of the same tradeId or leg. */
export function realizedPnlFromTradeLog(tradeLog) {
    const open = new Map();
    let pnl = 0;
    for (const row of Array.isArray(tradeLog) ? tradeLog : []) {
        const key = String(row?.tradeId || row?.legKey || row?.ruleId || '');
        if (row?.side === 'BUY') {
            open.set(key, row);
        } else if (row?.side === 'SELL' && open.has(key)) {
            const buy = open.get(key);
            open.delete(key);
            const buyPx = Number(buy.fillPrice ?? buy.price);
            const sellPx = Number(row.fillPrice ?? row.price);
            if (Number.isFinite(buyPx) && Number.isFinite(sellPx)) {
                pnl += (sellPx - buyPx) * Number(buy.quantity || row.quantity || 0);
            }
        }
    }
    return round2(pnl);
}

export class HaHoldManager extends EventEmitter {
    constructor({
        accountManager,
        primaryRouter = null,
        instrumentService,
        getLatestTicks,
        riskService = null,
        ruleStore = null,
        indicatorStore = null,
        candleAggregator = null,
        historicalCandleService = null,
        optionChainService = null,
        subscribeSymbol = null,
        stateFile = null,
        timelineTracker = null
    } = {}) {
        super();
        this.strategyId = HA_HOLD_STRATEGY_ID;
        this.timelineTracker = timelineTracker || null;
        this.accountManager = accountManager;
        this.primaryRouter = primaryRouter;
        this.instrumentService = instrumentService;
        this.getLatestTicks = getLatestTicks;
        this.riskService = riskService;
        this.ruleStore = ruleStore;
        this.indicatorStore = indicatorStore;
        this.candleAggregator = candleAggregator;
        this.historicalCandleService = historicalCandleService;
        this.optionChainService = optionChainService;
        this.subscribeSymbol = subscribeSymbol;

        this.stateFile = stateFile
            || (ruleStore?.filePath
                ? path.join(path.dirname(ruleStore.filePath), 'ha-hold-state.json')
                : path.join(process.cwd(), '.data', 'ha-hold-state.json'));

        this.stopAll = false;
        this.startupSynced = true;
        this.dayKey = istDayKey();
        this.ruleStates = new Map();
        this.inFlightRules = new Set();
        this.activeEntries = new Map(); // legKey -> open trade state
        this.uncertainEntries = new Map(); // legKey -> { symbol, accountId, intentId, at } (check broker before retry!)
        this.pendingExitRetries = new Map(); // legKey -> { reason, attempts, nextRetryAt, lastError }
        this.lastExitedCandleTime = new Map();
        this.lastExitAt = new Map();
        this.entriesToday = new Map();
        this.tradeLog = [];
        this.alerts = [];
        this.resolvedLegContracts = new Map();
        this.subscribedLegContracts = new Set();
        this.spotInstrumentCache = new Map();
        this.spotInstrumentCacheSource = null;
        this.scheduleClock = null;
        this.clockRunning = false;
        this.lastStatusBroadcast = 0;
        this.statusThrottleMs = 500;
        this.stateWriteQueue = Promise.resolve();
        this.lastSkipKey = new Map();
        this.realizedPnlToday = 0;
        this.universalHit = null;
        this.dayCapital = null;
        this.capitalLoading = null;
        this.lastCapitalAttempt = 0;
        this.capitalWarned = false;
        this.enforcingUniversal = false;
    }

    // ---------------------------------------------------------------- alerts

    emitAlert(code, message, meta = {}) {
        const alert = {
            at: Date.now(),
            istTime: istClockMs(Date.now()),
            strategyId: this.strategyId,
            code,
            message,
            ...meta
        };
        this.alerts.unshift(alert);
        if (this.alerts.length > 100) this.alerts.length = 100;
        logWarn(`ALGO2 ALERT [${code}]: ${message}`, meta);
        this.riskService?.record?.(code, message, { strategyId: this.strategyId, ...meta });
        this.emit('haHold:alert', alert);
        return alert;
    }

    // ---------------------------------------------------------------- lifecycle & persistence

    async init() {
        if (this.ruleStore) await this.ruleStore.load();
        await this.loadPersistedState();
        const rules = this.ruleStore ? await this.ruleStore.list() : [];
        for (const rule of rules) {
            for (const key of this.getLegKeys(rule)) {
                if (this.activeEntries.has(key)) {
                    this.ruleStates.set(key, 'IN_POSITION');
                } else {
                    this.ruleStates.set(key, this.initialLegState(rule, key));
                }
            }
            if (this.isDualLegRule(rule)) {
                if (rule.resolvedContracts) {
                    this.resolvedLegContracts.set(rule.id, { ...rule.resolvedContracts, at: Date.now() });
                }
                this.syncAggregateRuleState(rule);
            }
            if (this.isRuleActive(rule) && !this.isEntriesPaused()) void this.prepareRuleData(rule);
        }
        if (this.riskService?.on) {
            this.riskService.on('risk:force_exit', (event) => void this.handleRiskForceExit(event));
            this.riskService.on('risk:position_closed', (event) => void this.handleRiskPositionClosed(event));
            this.riskService.on('risk:locked', (event) => this.handleRiskLocked(event));
            this.riskService.on('risk:unlocked', () => this.handleRiskUnlocked());
            this.riskService.on('risk:fill_confirmed', (event) => this.handleFillConfirmed(event));
            this.riskService.on('risk:fill_abandoned', (event) => this.handleFillAbandoned(event));
            this.riskService.on('risk:partial_fill', (event) => this.handlePartialFill(event));
            this.riskService.on('risk:order_failed', (event) => this.handleOrderFailed(event));
        }
        this.emitStatus();
    }

    getRulesSync() {
        if (!this.ruleStore) return [];
        if (this.ruleStore.loaded && Array.isArray(this.ruleStore.rules)) return this.ruleStore.rules;
        return null;
    }

    getSlippageLimits() {
        return this.accountManager?.getSlippageLimits?.()
            || this.riskService?.getSlippageLimits?.()
            || null;
    }

    /**
     * When live fill confirmation times out (after PENDING_FILL_MAX_MS), RiskManagementService
     * keeps the interim price and abandons the pending fill. Unlock entry.fillConfirmed here too
     * so Algo 2 C2C is never permanently disabled on a live order whose broker status lagged.
     */
    handleFillAbandoned(event) {
        if (!event || (event.strategyId && event.strategyId !== this.strategyId)) return;
        const symbol = String(event.symbol || '').toUpperCase();
        if (!symbol) return;
        let updated = false;
        for (const [legKey, entry] of this.activeEntries.entries()) {
            if (String(entry.symbol || '').toUpperCase() !== symbol) continue;
            if (event.orderId && entry.orderId && String(entry.orderId) !== String(event.orderId)) continue;
            if (entry.fillConfirmed) continue;
            entry.fillConfirmed = true;
            entry.fillSource = 'INTERIM_TIMEOUT_FALLBACK';
            updated = true;
            this.emitAlert(
                'FILL_TIMEOUT_FALLBACK_INTERIM',
                `Algo 2 fill confirmation timed out on ${symbol} (${event.reason || 'FILL_NOT_CONFIRMED'}); keeping interim price ${entry.initialPoint} so C2C stays active.`,
                { legKey, symbol, orderId: event.orderId || entry.orderId || null, interimPrice: entry.initialPoint }
            );
        }
        if (updated) {
            void this.persistState();
            this.emitStatus();
        }
    }

    setStartupSynced(ready) {
        this.startupSynced = Boolean(ready);
        this.emitStatus();
        return this.startupSynced;
    }

    handlePartialFill(event) {
        if (!event || (event.strategyId && event.strategyId !== this.strategyId)) return;
        const symbol = String(event.symbol || '').toUpperCase();
        const filledQty = Math.max(0, Math.floor(Number(event.filledQty || 0)));
        if (!symbol || filledQty <= 0) return;
        let updated = false;
        for (const [legKey, entry] of this.activeEntries.entries()) {
            if (String(entry.symbol || '').toUpperCase() !== symbol) continue;
            if (event.orderId && entry.orderId && String(entry.orderId) !== String(event.orderId)) continue;
            if (event.isFinal) entry.quantity = filledQty;
            entry.filledQty = filledQty;
            if (Number(event.avgPrice) > 0) {
                entry.initialPoint = Number(event.avgPrice);
                entry.costPrice = Number(event.avgPrice);
                entry.entryPrice = Number(event.avgPrice);
                entry.fillPrice = Number(event.avgPrice);
            }
            for (let i = this.tradeLog.length - 1; i >= 0; i -= 1) {
                const row = this.tradeLog[i];
                if (row.side === 'BUY' && (entry.tradeId ? row.tradeId === entry.tradeId : row.legKey === legKey)) {
                    if (event.isFinal) row.quantity = filledQty;
                    if (Number(event.avgPrice) > 0) {
                        row.price = Number(event.avgPrice);
                        row.fillPrice = Number(event.avgPrice);
                    }
                    break;
                }
            }
            updated = true;
            this.emitAlert(
                'PARTIAL_FILL',
                `Algo 2 order ${entry.orderId || ''} on ${symbol} partially filled (${filledQty}/${event.expectedQty || entry.quantity})`,
                { legKey, symbol, filledQty, expectedQty: event.expectedQty || entry.quantity, isFinal: Boolean(event.isFinal) }
            );
        }
        if (updated) {
            if (event.orderId) this.timelineTracker?.confirmFill?.({ orderId: event.orderId, fillPrice: avgPrice, fillAt });
            void this.persistState();
            this.emitStatus();
        }
    }

    handleOrderFailed(event) {
        if (!event || (event.strategyId && event.strategyId !== this.strategyId)) return;
        const symbol = String(event.symbol || '').toUpperCase();
        if (!symbol) return;
        const rules = this.ruleStore ? this.ruleStore.rules : [];
        let changed = false;
        for (const [legKey, entry] of Array.from(this.activeEntries.entries())) {
            if (String(entry.symbol || '').toUpperCase() !== symbol) continue;
            if (event.orderId && entry.orderId && String(entry.orderId) !== String(event.orderId)) continue;
            this.activeEntries.delete(legKey);
            this.pendingExitRetries.delete(legKey);
            const idx = this.tradeLog.findIndex((r) => r.side === 'BUY' && (entry.tradeId ? r.tradeId === entry.tradeId : r.legKey === legKey));
            if (idx >= 0) this.tradeLog.splice(idx, 1);
            const prevCount = this.entriesToday.get(legKey) || 0;
            if (prevCount > 0) this.entriesToday.set(legKey, prevCount - 1);
            const rule = rules.find((r) => r.id === entry.ruleId) || null;
            if (rule) {
                this.ruleStates.set(legKey, this.initialLegState(rule, legKey));
                this.syncAggregateRuleState(rule);
            }
            this.emitAlert(
                'ENTRY_ORDER_FAILED',
                `Algo 2 entry on ${symbol} failed at broker (${event.reason || 'REJECTED'}); phantom entry cleared immediately.`,
                { legKey, symbol, orderId: event.orderId || entry.orderId || null, reason: event.reason || 'ORDER_FAILED' }
            );
            changed = true;
        }
        if (changed) {
            void this.persistState();
            this.emitStatus();
        }
    }

    /**
     * On restart, restore ONLY persisted trades that match an actual open position
     * in `riskService.positions` (which reflects restored / broker-synced positions).
     * Any stale persisted trade whose position is no longer open is reconciled with a
     * SELL row (fillPrice = 'UNKNOWN') + alert, never resurrected as a phantom trade.
     */
    async loadPersistedState() {
        if (!this.stateFile) return;
        try {
            const parsed = JSON.parse(await readFile(this.stateFile, 'utf8'));
            if (parsed?.dayKey !== this.dayKey) return;
            if (Array.isArray(parsed.tradeLog)) this.tradeLog = parsed.tradeLog.slice(-500);
            if (parsed.entriesToday && typeof parsed.entriesToday === 'object') {
                this.entriesToday = new Map(Object.entries(parsed.entriesToday).map(([k, v]) => [k, Number(v) || 0]));
            }
            if (parsed.lastExitedCandleTime && typeof parsed.lastExitedCandleTime === 'object') {
                this.lastExitedCandleTime = new Map(Object.entries(parsed.lastExitedCandleTime).map(([k, v]) => [k, Number(v)]));
            }
            if (parsed.lastExitAt && typeof parsed.lastExitAt === 'object') {
                this.lastExitAt = new Map(Object.entries(parsed.lastExitAt).map(([k, v]) => [k, Number(v)]));
            }
            this.realizedPnlToday = Number.isFinite(Number(parsed.realizedPnlToday))
                ? Number(parsed.realizedPnlToday)
                : realizedPnlFromTradeLog(this.tradeLog);
            this.universalHit = parsed.universalHit && typeof parsed.universalHit === 'object' ? parsed.universalHit : null;

            let reconciledStale = false;
            if (parsed.activeEntries && typeof parsed.activeEntries === 'object') {
                for (const [legKey, entry] of Object.entries(parsed.activeEntries)) {
                    if (!entry?.symbol) continue;
                    const symUpper = String(entry.symbol).toUpperCase();
                    const openPos = this.riskService?.positions?.get(symUpper) || null;
                    const hasOpenPosition = this.riskService
                        ? Boolean(openPos && Number(openPos.quantity || 0) > 0 && this.riskService.getStrategyQuantity(symUpper, this.strategyId) > 0)
                        : true;

                    if (hasOpenPosition) {
                        const initialPoint = Number(entry.initialPoint ?? entry.costPrice ?? entry.entryPrice ?? openPos?.entryPrice ?? 0);
                        this.activeEntries.set(legKey, {
                            ...entry,
                            tradeId: entry.tradeId || makeTradeId(),
                            initialPoint,
                            costPrice: initialPoint,
                            entryPrice: initialPoint,
                            initialStopEnabled: entry.initialStopEnabled !== false,
                            stopBufferPts: entry.stopBufferPts == null ? null : Math.max(0, Number(entry.stopBufferPts)),
                            targetPts: Math.max(0, Number(entry.targetPts ?? 0)),
                            ctcArmed: Boolean(entry.ctcArmed),
                            fillConfirmed: entry.fillConfirmed !== false
                        });
                    } else {
                        reconciledStale = true;
                        const nowMs = Date.now();
                        this.appendUnknownSell(entry, legKey, HA_HOLD_EXIT_REASONS.CLOSED_DURING_DOWNTIME, nowMs);
                        this.emitAlert(
                            'RESTART_STALE_TRADE_RECONCILED',
                            `Algo 2 persisted trade ${entry.tradeId || legKey} (${symUpper}) had no matching open position on restart; logged SELL with UNKNOWN fill price.`,
                            { legKey, symbol: symUpper, tradeId: entry.tradeId || null }
                        );
                    }
                }
            }
            if (reconciledStale) void this.persistState();
        } catch {
            // No saved state for today yet
        }
    }

    appendUnknownSell(entry, legKey, exitReason, nowMs = Date.now()) {
        const candleTime = minuteBucketSec(nowMs);
        const row = {
            tradeId: entry.tradeId || makeTradeId(),
            strategyId: this.strategyId,
            ruleId: entry.ruleId || legKey.split(':')[0],
            legKey,
            symbol: String(entry.symbol || '').toUpperCase(),
            side: entry.side === 'SELL' ? 'BUY' : 'SELL',
            quantity: Number(entry.quantity || 0),
            triggerPrice: null,
            triggerAt: nowMs,
            orderSentAt: null,
            fillAt: nowMs,
            fillPrice: 'UNKNOWN',
            slippage: null,
            price: null,
            reason: exitReason,
            exitReason,
            candleTime,
            time: nowMs
        };
        this.tradeLog.push(row);
        if (this.tradeLog.length > 500) this.tradeLog.splice(0, this.tradeLog.length - 500);
        this.lastExitedCandleTime.set(legKey, candleTime);
        this.lastExitAt.set(legKey, nowMs);
        this.emit('trade:recorded', row);
    }

    persistState() {
        if (!this.stateFile) return Promise.resolve();
        const payload = {
            version: 2,
            strategyId: this.strategyId,
            dayKey: this.dayKey,
            updatedAt: new Date().toISOString(),
            activeEntries: Object.fromEntries(this.activeEntries.entries()),
            entriesToday: Object.fromEntries(this.entriesToday.entries()),
            lastExitedCandleTime: Object.fromEntries(this.lastExitedCandleTime.entries()),
            lastExitAt: Object.fromEntries(this.lastExitAt.entries()),
            tradeLog: this.tradeLog.slice(-500),
            realizedPnlToday: this.realizedPnlToday,
            universalHit: this.universalHit
        };
        const op = this.stateWriteQueue.catch(() => {}).then(async () => {
            await mkdir(path.dirname(this.stateFile), { recursive: true });
            const tmp = `${this.stateFile}.${process.pid}.${Date.now()}.tmp`;
            await writeFile(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
            await rename(tmp, this.stateFile);
        });
        this.stateWriteQueue = op.catch(() => {});
        return op;
    }

    setStopAll(value) {
        this.stopAll = Boolean(value);
        this.emitStatus();
        return this.stopAll;
    }

    isEntriesPaused() {
        return Boolean(this.ruleStore?.entriesPaused);
    }

    /**
     * Pause new entries ONLY (exits and exit retries keep running!).
     * Persisted to disk so the pause survives a server restart.
     */
    async pauseEntries(reason = 'MANUAL_EXIT_ALL') {
        if (this.ruleStore?.setEntriesPaused) {
            await this.ruleStore.setEntriesPaused(true, reason);
        }
        for (const rule of this.ruleStore?.rules || []) {
            for (const key of this.getLegKeys(rule)) {
                if (!this.activeEntries.has(key) && !POSITION_STATES.has(this.ruleStates.get(key))) {
                    this.ruleStates.set(key, 'PAUSED');
                }
            }
            this.syncAggregateRuleState(rule);
        }
        this.emitStatus({ type: 'PAUSED', reason });
        return this.getStatus();
    }

    async resumeEntries() {
        if (this.ruleStore?.setEntriesPaused) {
            await this.ruleStore.setEntriesPaused(false, null);
        }
        for (const rule of this.ruleStore?.rules || []) {
            for (const key of this.getLegKeys(rule)) {
                if (!this.activeEntries.has(key) && !POSITION_STATES.has(this.ruleStates.get(key))) {
                    this.ruleStates.set(key, this.initialLegState(rule, key));
                }
            }
            this.syncAggregateRuleState(rule);
            if (this.isRuleActive(rule)) void this.prepareRuleData(rule);
        }
        this.emitStatus({ type: 'RESUMED' });
        return this.getStatus();
    }

    isMasterEnabled() {
        return this.ruleStore ? this.ruleStore.masterEnabled !== false : true;
    }

    isRuleActive(rule) {
        return Boolean(rule?.enabled) && this.isMasterEnabled();
    }

    getStrategySettings() {
        return this.ruleStore?.getSettings?.() || { allowSameContractAcrossStrategies: false, risk: {} };
    }

    allowSameContractAcrossStrategies() {
        return Boolean(this.getStrategySettings().allowSameContractAcrossStrategies);
    }

    getStrategyRisk() {
        return this.getStrategySettings().risk || {};
    }

    signalIntervalsInUse() {
        const rules = this.ruleStore?.rules || [];
        if (rules.some((r) => this.isRuleActive(r)) || this.activeEntries.size > 0) {
            return new Set([TICK_INTERVAL]);
        }
        return new Set();
    }

    // ---------------------------------------------------------------- schedule & state helpers

    istMinutes(date = new Date()) {
        const parts = new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Asia/Kolkata', hourCycle: 'h23', hour: '2-digit', minute: '2-digit'
        }).formatToParts(date);
        const get = (type) => parts.find((part) => part.type === type)?.value;
        return Number(get('hour')) * 60 + Number(get('minute'));
    }

    parseTime(value, fallback) {
        const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value || ''));
        return match ? Number(match[1]) * 60 + Number(match[2]) : fallback;
    }

    getScheduleMinutes(rule) {
        const start = this.parseTime(rule?.schedule?.startTime, 9 * 60 + 20);
        const noEntry = this.parseTime(rule?.schedule?.noNewEntryAfter, 14 * 60 + 45);
        const rawSquareOff = this.parseTime(rule?.schedule?.squareOffTime, 15 * 60 + 15);
        const squareOff = rule?.schedule?.squareOffAtEndTime === true
            ? Math.min(noEntry, rawSquareOff)
            : rawSquareOff;
        return { start, noEntry, squareOff };
    }

    isDualLegRule(rule) {
        return Boolean(rule?.strikeSelection?.enabled && String(rule.strikeSelection.optionType || '').toUpperCase() === 'BOTH');
    }

    getLegKeys(rule) {
        return this.isDualLegRule(rule) ? [`${rule.id}:CE`, `${rule.id}:PE`] : [rule.id];
    }

    maxEntriesReached(rule, legKey) {
        const max = Math.max(0, Number(rule?.maxEntriesPerDay) || 0);
        return max > 0 && (this.entriesToday.get(legKey) || 0) >= max;
    }

    canEnterNow(rule, legKey, nowMs = Date.now()) {
        if (this.maxEntriesReached(rule, legKey)) return false;
        const last = this.lastExitAt.get(legKey);
        const delayMs = Math.max(0, Number(rule?.reentryDelaySec ?? 0)) * 1000;
        if (last && delayMs > 0 && nowMs - last < delayMs) return false;
        return true;
    }

    initialLegState(rule, legKey = rule?.id) {
        if (!this.isRuleActive(rule)) return 'DISABLED';
        if (this.isEntriesPaused()) return 'PAUSED';
        if (this.universalHit) return PROFIT_TARGET_DONE;
        if (this.riskService?.canTrade?.() === false) return 'RISK_LOCKED';
        if (this.maxEntriesReached(rule, legKey)) return 'MAX_TRADES_DONE';
        return 'WAITING_FOR_START_TIME';
    }

    postExitState(rule, legKey, reason = '') {
        const why = String(reason || '');
        if (why === 'SQUARE_OFF_TIME') return 'SQUARED_OFF';
        if (this.isEntriesPaused()) return 'PAUSED';
        if (why.includes('RISK') || why === 'UNIVERSAL_EXIT' || this.riskService?.canTrade?.() === false) return 'RISK_LOCKED';
        if (!this.isRuleActive(rule)) return 'DISABLED';
        if (this.universalHit) return PROFIT_TARGET_DONE;
        if (this.maxEntriesReached(rule, legKey)) return 'MAX_TRADES_DONE';
        return 'SCANNING_GREEN_ENTRY';
    }

    syncAggregateRuleState(rule) {
        if (!this.isDualLegRule(rule)) return;
        const fallback = this.isRuleActive(rule) ? (this.isEntriesPaused() ? 'PAUSED' : 'WAITING_FOR_START_TIME') : 'DISABLED';
        const ceState = this.ruleStates.get(`${rule.id}:CE`) || fallback;
        const peState = this.ruleStates.get(`${rule.id}:PE`) || fallback;
        const states = [ceState, peState];
        let agg = fallback;
        if (states.includes('IN_POSITION')) agg = 'IN_POSITION';
        else if (states.includes('ENTERING') || states.includes('EXITING')) agg = 'ENTERING';
        else if (states.includes('PAUSED')) agg = 'PAUSED';
        else if (states.includes('RISK_LOCKED')) agg = 'RISK_LOCKED';
        else if (states.includes('SCANNING_GREEN_ENTRY')) agg = 'SCANNING_GREEN_ENTRY';
        else if (states.includes('SQUARED_OFF')) agg = 'SQUARED_OFF';
        else if (states.includes('NO_NEW_ENTRIES')) agg = 'NO_NEW_ENTRIES';
        else if (states.includes(PROFIT_TARGET_DONE)) agg = PROFIT_TARGET_DONE;
        else if (states.every((s) => s === 'MAX_TRADES_DONE')) agg = 'MAX_TRADES_DONE';
        else if (states.every((s) => s === 'DISABLED')) agg = 'DISABLED';
        this.ruleStates.set(rule.id, agg);
    }

    resetDayIfNeeded(now = new Date()) {
        const currentDay = istDayKey(now);
        if (currentDay === this.dayKey) return;
        this.dayKey = currentDay;
        this.lastExitedCandleTime.clear();
        this.lastExitAt.clear();
        this.entriesToday.clear();
        this.tradeLog = [];
        this.realizedPnlToday = 0;
        this.universalHit = null;
        this.dayCapital = null;
        this.lastCapitalAttempt = 0;
        this.capitalWarned = false;
        const rules = this.ruleStore ? this.ruleStore.rules : [];
        for (const rule of rules) {
            for (const key of this.getLegKeys(rule)) {
                const state = this.ruleStates.get(key);
                if (state === 'SQUARED_OFF' || state === 'RISK_LOCKED' || state === 'MAX_TRADES_DONE' || state === PROFIT_TARGET_DONE) {
                    this.ruleStates.set(key, this.initialLegState(rule, key));
                }
            }
            this.syncAggregateRuleState(rule);
        }
        void this.persistState();
    }

    // ---------------------------------------------------------------- instrument & strike helpers

    resolveInstrument({ tradingsymbol = '', symboltoken = '', exchange = 'NSE' } = {}) {
        if (!this.instrumentService) return null;
        if (symboltoken && exchange) {
            const byToken = this.instrumentService.getByExchangeToken?.(exchange, symboltoken);
            if (byToken) return byToken;
        }
        if (tradingsymbol) {
            const exact = this.instrumentService.getBySymbol?.(tradingsymbol);
            if (exact) return exact;
            const searched = this.instrumentService.search?.(tradingsymbol, 1)?.[0];
            if (searched && String(searched.symbol || '').toUpperCase() === String(tradingsymbol).toUpperCase()) {
                return searched;
            }
        }
        return null;
    }

    getSpotInstrumentForUnderlying(underlying = 'NIFTY') {
        const key = String(underlying || 'NIFTY').trim().toUpperCase();
        const source = this.instrumentService?.symbols || null;
        if (source !== this.spotInstrumentCacheSource) {
            this.spotInstrumentCache.clear();
            this.spotInstrumentCacheSource = source;
        }
        if (this.spotInstrumentCache.has(key)) return this.spotInstrumentCache.get(key);
        let found = this.instrumentService?.getSpotInstrument?.(key) || null;
        if (!found) {
            const map = {
                NIFTY: 'Nifty 50',
                BANKNIFTY: 'Nifty Bank',
                FINNIFTY: 'Nifty Fin Service',
                MIDCPNIFTY: 'NIFTY MID SELECT',
                SENSEX: 'SENSEX'
            };
            found = this.instrumentService?.getBySymbol?.(map[key] || key) || null;
        }
        if (found) this.spotInstrumentCache.set(key, found);
        return found;
    }

    getSpotPrice(underlying = 'NIFTY') {
        const spotInst = this.getSpotInstrumentForUnderlying(underlying);
        const ticks = this.getLatestTicks?.() || {};
        if (spotInst?.symbol && Number(ticks[spotInst.symbol]?.tick?.ltp) > 0) {
            return Number(ticks[spotInst.symbol].tick.ltp);
        }
        return 0;
    }

    latestLtp(symbol) {
        if (!symbol) return 0;
        const record = this.getLatestTicks?.()?.[symbol];
        if (!record || record.stale) return 0;
        const ltp = Number(record.tick?.ltp);
        return Number.isFinite(ltp) && ltp > 0 ? ltp : 0;
    }

    latestQuote(symbol, fallbackLtp = 0) {
        const record = symbol ? this.getLatestTicks?.()?.[symbol] : null;
        if (record && !record.stale && record.tick) {
            return { ...record.tick, ltp: Number(record.tick.ltp || fallbackLtp || 0) };
        }
        return fallbackLtp > 0 ? { ltp: Number(fallbackLtp) } : null;
    }

    async resolveStrikeForRule(rule) {
        const sel = rule?.strikeSelection;
        if (!sel?.enabled) return { ok: false, error: 'Strike selection is not enabled' };
        const underlying = String(sel.underlying || 'NIFTY').trim().toUpperCase();
        const optionType = String(sel.optionType || 'CE').trim().toUpperCase() === 'PE' ? 'PE' : 'CE';
        const expiries = this.instrumentService?.getOptionExpiries?.(underlying)
            || this.instrumentService?.getExpiries?.(underlying)
            || [];
        const expiry = sel.expiry || expiries[0] || '';
        if (!expiry) return { ok: false, error: `No option expiries found for ${underlying}` };
        let spotPrice = this.getSpotPrice(underlying);
        if (!(spotPrice > 0) && this.optionChainService?.getOptionChain && sel.mode !== 'EXACT_STRIKE') {
            try {
                const chain = await this.optionChainService.getOptionChain(underlying, expiry, 12);
                if (Number(chain?.spotPrice) > 0 && chain?.spotSource !== 'estimated') {
                    spotPrice = Number(chain.spotPrice);
                }
            } catch {
                // fallback
            }
        }
        if (sel.mode === 'DELTA') {
            return resolveOptionContractByDelta({
                instrumentService: this.instrumentService,
                optionChainService: this.optionChainService,
                underlying, expiry, optionType,
                targetDelta: sel.targetDelta ?? 0.5,
                spotPrice
            });
        }
        if (sel.mode === 'EXACT_STRIKE') {
            return resolveOptionContractByStrike({
                instrumentService: this.instrumentService,
                underlying, expiry, optionType,
                strikePrice: sel.strikePrice,
                spotPrice
            });
        }
        return resolveOptionContract({
            instrumentService: this.instrumentService,
            underlying, expiry, optionType,
            selection: sel.moneyness || 'ATM',
            spotPrice
        });
    }

    async resolveBothStrikesForRule(rule, force = false) {
        const cached = this.resolvedLegContracts.get(rule.id);
        if (!force && cached && (cached.CE || cached.PE) && Date.now() - (cached.at || 0) < 5_000) {
            return cached;
        }
        const [ceRes, peRes] = await Promise.all([
            this.resolveStrikeForRule({ ...rule, strikeSelection: { ...rule.strikeSelection, optionType: 'CE' } }),
            this.resolveStrikeForRule({ ...rule, strikeSelection: { ...rule.strikeSelection, optionType: 'PE' } })
        ]);
        const next = {
            CE: ceRes?.ok ? ceRes.contract : (cached?.CE || rule.resolvedContracts?.CE || null),
            PE: peRes?.ok ? peRes.contract : (cached?.PE || rule.resolvedContracts?.PE || null),
            at: Date.now()
        };
        this.resolvedLegContracts.set(rule.id, next);
        return next;
    }

    async resolveSingleStrikeCached(rule) {
        const type = rule?.strikeSelection?.optionType === 'PE' ? 'PE' : 'CE';
        const cached = this.resolvedLegContracts.get(rule.id);
        if (cached?.[type] && Date.now() - (cached.at || 0) < 5_000) return cached[type];
        const res = await this.resolveStrikeForRule(rule);
        const contract = res?.ok ? res.contract : (cached?.[type] || rule.resolvedContracts?.[type] || null);
        this.resolvedLegContracts.set(rule.id, { [type]: contract, at: Date.now() });
        if (contract) this.ensureLegSubscriptions({ [type]: contract });
        return contract;
    }

    ensureLegSubscriptions(pair) {
        if (typeof this.subscribeSymbol !== 'function') return;
        for (const contract of [pair?.CE, pair?.PE]) {
            if (!contract?.symbol || !contract?.token) continue;
            const key = `${contract.exchange || ''}:${contract.token}`;
            if (this.subscribedLegContracts.has(key)) continue;
            this.subscribedLegContracts.add(key);
            void Promise.resolve(this.subscribeSymbol(contract)).catch(() => {
                this.subscribedLegContracts.delete(key);
            });
        }
    }

    getSignalSourceInstrument(rule) {
        return this.resolveInstrument(rule);
    }

    getRequiredInstruments() {
        const out = [];
        const seen = new Set();
        const push = (inst) => {
            if (!inst || (!inst.symbol && !inst.token)) return;
            const key = `${inst.exchange || ''}:${inst.token || ''}:${inst.symbol || ''}`;
            if (seen.has(key)) return;
            seen.add(key);
            out.push({
                symbol: inst.symbol || '',
                token: inst.token ? String(inst.token) : '',
                exchange: inst.exchange || '',
                exchangeType: inst.exchangeType
            });
        };
        for (const entry of this.activeEntries.values()) push(entry);
        for (const rule of this.ruleStore?.rules || []) {
            if (!this.isRuleActive(rule)) continue;
            if (rule.strikeSelection?.enabled) {
                push(this.getSpotInstrumentForUnderlying(rule.strikeSelection.underlying));
                const mem = this.resolvedLegContracts.get(rule.id) || rule.resolvedContracts || {};
                push(mem.CE);
                push(mem.PE);
            } else {
                push(this.resolveInstrument(rule));
            }
        }
        return out;
    }

    async prepareRuleData(rule) {
        const instruments = [];
        if (rule?.strikeSelection?.enabled) {
            const spotInst = this.getSpotInstrumentForUnderlying(rule.strikeSelection.underlying);
            if (spotInst) instruments.push(spotInst);
        }
        if (this.isDualLegRule(rule)) {
            const pair = await this.resolveBothStrikesForRule(rule, false);
            for (const c of [pair.CE, pair.PE]) {
                if (c?.symbol && c?.token) instruments.push(c);
            }
        } else if (rule?.strikeSelection?.enabled) {
            const res = await this.resolveStrikeForRule(rule);
            if (res?.ok && res.contract) instruments.push(res.contract);
        } else {
            const tradeInst = this.resolveInstrument(rule);
            if (tradeInst) instruments.push(tradeInst);
        }

        const seen = new Set();
        for (const instrument of instruments) {
            if (!instrument?.symbol || seen.has(instrument.symbol)) continue;
            seen.add(instrument.symbol);
            try {
                if (typeof this.subscribeSymbol === 'function') await this.subscribeSymbol(instrument);
            } catch {
                // best effort
            }
            try {
                const existing = this.candleAggregator?.getHistory?.(instrument.symbol, TICK_INTERVAL) || [];
                if (existing.length < 60 && this.historicalCandleService?.getCandles) {
                    const res = await this.historicalCandleService.getCandles({
                        exchange: instrument.exchange,
                        symbol: instrument.symbol,
                        symboltoken: instrument.token,
                        interval: TICK_INTERVAL,
                        allowBroker: true
                    });
                    const bars = Array.isArray(res) ? res : res?.candles;
                    if (Array.isArray(bars) && bars.length > 0) {
                        this.candleAggregator?.seedFromHistory?.(instrument.symbol, TICK_INTERVAL, bars);
                    }
                }
            } catch {
                // live ticks still build candles
            }
        }
    }

    // ---------------------------------------------------------------- original candle helpers (NEVER Heikin-Ashi!)

    buildSeries(symbol, candle = null) {
        const history = this.candleAggregator?.getHistory?.(symbol, TICK_INTERVAL) || [];
        const active = candle || this.candleAggregator?.getActiveCandle?.(symbol, TICK_INTERVAL) || null;
        if (!active || active.time == null) return history;
        if (!history.length) return [active];
        const map = new Map(history.map((bar) => [bar.time, bar]));
        map.set(active.time, active);
        return Array.from(map.values()).sort((a, b) => a.time - b.time);
    }

    /** Evaluates strictly the original traded 1-minute OHLC candle (never Heikin-Ashi). */
    originalCandleColor(candle, buffer = 0) {
        if (!candle) return 'neutral';
        return candleDirection(candle, { chartType: 'candle', buffer }) || 'neutral';
    }

    checkOptionalEntryFilters(rule, symbol, candle, tickMode) {
        const filters = (rule?.entryFilters || []).filter((f) => f?.enabled !== false);
        if (filters.length === 0) return { ok: true, values: null };
        const rawSeries = this.buildSeries(symbol, candle);
        const series = rule.filterBar === 'closed' && tickMode && rawSeries.length > 1
            ? rawSeries.slice(0, -1)
            : rawSeries;
        const indicatorSettings = this.indicatorStore?.getSettings?.('default', 'default')?.settings || {};
        const values = {};
        for (const f of filters) {
            const res = evaluateIndicatorState({
                indicator: f.indicator,
                candles: series,
                indicatorSettings,
                direction: 'BULLISH'
            });
            values[f.indicator] = res?.state || 'NEUTRAL';
            if (!res?.ok) return { ok: false, values };
        }
        return { ok: true, values };
    }

    // ---------------------------------------------------------------- structured logging

    logEvaluation({
        level = 'debug',
        nowMs = Date.now(),
        ltp = 0,
        entry = null,
        rule = null,
        legKey = null,
        symbol = '',
        candle = null,
        candleColor = null,
        decision = 'HOLD',
        reason = ''
    }) {
        if (level === 'debug' && !isDebugEnabled()) return null;
        const record = {
            istTime: istClockMs(nowMs),
            ts: nowMs,
            ltp: Number(ltp || 0),
            tradeId: entry?.tradeId || null,
            initialPoint: entry?.initialPoint ?? null,
            stopPrice: entry && entry.initialStopEnabled !== false && entry.stopBufferPts != null
                ? round2(entry.initialPoint - Number(entry.stopBufferPts || 0))
                : null,
            targetPrice: entry && Number(entry.targetPts) > 0 ? round2(entry.initialPoint + Number(entry.targetPts)) : null,
            ctcArmed: Boolean(entry?.ctcArmed),
            candle: candle ? {
                time: candle.time,
                open: Number(candle.open),
                high: Number(candle.high),
                low: Number(candle.low),
                close: Number(candle.close),
                color: candleColor || 'neutral'
            } : null,
            decision,
            reason,
            strategyId: this.strategyId,
            ruleId: rule?.id || entry?.ruleId || null,
            legId: legKey,
            symbol
        };
        if (level === 'info') {
            logInfo(`ALGO2 ${decision} ${legKey || ''} ${symbol} ltp=${record.ltp} reason=${reason}`, record);
            this.emit('haHold:decision', record);
        } else {
            logDebug(`ALGO2 TICK ${legKey || ''} ${symbol} ltp=${record.ltp}`, record);
        }
        return record;
    }

    // ---------------------------------------------------------------- rules & settings CRUD

    async setMasterEnabled(enabled) {
        if (!this.ruleStore) throw new Error('HA Hold rule store unavailable');
        const nextEnabled = Boolean(enabled);
        if (nextEnabled) {
            const configured = (await this.ruleStore.list())
                .filter((r) => r.tradingsymbol || r.symboltoken || r.strikeSelection?.enabled);
            if (configured.length === 0) {
                throw new Error('Configure and save at least one Algo 2 rule before turning automation ON.');
            }
            const activeSet = configured.filter((r) => r.enabled);
            const toCheck = activeSet.length > 0 ? activeSet : configured;
            for (const rule of toCheck) {
                const errors = validateHaHoldRule(rule, { requireStartFields: true });
                if (errors.length) {
                    const err = new Error(errors.join(' '));
                    err.statusCode = 400;
                    throw err;
                }
            }
            if (activeSet.length === 0) {
                for (const rule of configured) {
                    await this.ruleStore.saveRule({ ...rule, enabled: true }, { requireStartFields: true });
                }
            }
        }
        await this.ruleStore.setMasterEnabled(nextEnabled);
        for (const rule of await this.ruleStore.list()) {
            for (const key of this.getLegKeys(rule)) {
                if (!POSITION_STATES.has(this.ruleStates.get(key))) {
                    this.ruleStates.set(key, this.initialLegState(rule, key));
                }
            }
            this.syncAggregateRuleState(rule);
            if (this.isRuleActive(rule) && !this.isEntriesPaused()) void this.prepareRuleData(rule);
        }
        this.emitStatus();
        return this.getStatus();
    }

    async saveSettings(patch = {}) {
        if (!this.ruleStore) throw new Error('HA Hold rule store unavailable');
        const before = JSON.stringify(this.universalProfitSettings());
        await this.ruleStore.saveSettings(patch);
        if (this.universalHit && JSON.stringify(this.universalProfitSettings()) !== before) {
            this.universalHit = null;
            for (const rule of this.ruleStore.rules || []) {
                for (const key of this.getLegKeys(rule)) {
                    if (this.ruleStates.get(key) === PROFIT_TARGET_DONE) this.ruleStates.set(key, this.initialLegState(rule, key));
                }
                this.syncAggregateRuleState(rule);
            }
            void this.persistState();
        }
        const { mode, value } = this.universalProfitSettings();
        if (mode === 'PERCENT' && value > 0) void this.refreshDayCapital();
        this.emitStatus();
        return this.getStatus();
    }

    // ---------------------------------------------------------------- Algo 2 universal profit

    universalProfitSettings() {
        const risk = this.getStrategyRisk();
        return {
            mode: risk.universal_profit_mode === 'PERCENT' ? 'PERCENT' : 'AMOUNT',
            value: Math.max(0, Number(risk.universal_profit_value) || 0)
        };
    }

    universalProfitTarget() {
        const { mode, value } = this.universalProfitSettings();
        if (!(value > 0)) return null;
        if (mode === 'AMOUNT') return value;
        const capital = this.dayCapital?.day === this.dayKey ? Number(this.dayCapital.value) : 0;
        return capital > 0 ? round2((capital * value) / 100) : null;
    }

    async refreshDayCapital(nowMs = Date.now()) {
        if (this.dayCapital?.day === this.dayKey && this.dayCapital.value > 0) return this.dayCapital.value;
        if (this.capitalLoading) return this.capitalLoading;
        if (this.lastCapitalAttempt && nowMs - this.lastCapitalAttempt < CAPITAL_RETRY_MS) return 0;
        this.lastCapitalAttempt = nowMs;
        this.capitalLoading = (async () => {
            let value = 0;
            try {
                value = Number(await this.riskService?.getDayCapital?.()) || 0;
            } catch {
                value = 0;
            }
            if (value > 0) {
                this.dayCapital = { day: this.dayKey, value };
            } else if (!this.capitalWarned) {
                this.capitalWarned = true;
                logWarn('ALGO2 universal profit %: trading capital is not known yet, so the % target is not checked until it is');
            }
            return value;
        })().finally(() => {
            this.capitalLoading = null;
        });
        return this.capitalLoading;
    }

    getChargeRates() {
        const stored = this.indicatorStore?.getSettings?.('default', 'default')?.settings;
        return normalizeChargeRates(stored?.charges || this.riskService?.getChargeRates?.() || null);
    }

    dayPnlBreakdown(priceFor = {}) {
        const rates = this.getChargeRates();
        let unrealized = 0;
        let openExitCharges = 0;
        for (const entry of this.activeEntries.values()) {
            const sym = String(entry.symbol || '').toUpperCase();
            const ltp = Number(priceFor[sym]) || this.latestLtp(entry.symbol) || 0;
            if (!(ltp > 0)) continue;
            const dir = entry.side === 'SELL' ? -1 : 1;
            const qty = Number(entry.quantity || 0);
            unrealized += dir * (ltp - Number(entry.initialPoint ?? entry.costPrice ?? 0)) * qty;
            openExitCharges += calculateOrderCharges({
                side: entry.side === 'SELL' ? 'BUY' : 'SELL',
                price: ltp,
                quantity: qty,
                rates
            }).total;
        }
        const grossDayPnl = round2(this.realizedPnlToday + unrealized);
        const chargesPaid = sumTradeLogCharges(this.tradeLog, rates);
        const totalCharges = round2(chargesPaid + openExitCharges);
        const netDayPnl = round2(grossDayPnl - totalCharges);
        return {
            grossRealizedPnl: round2(this.realizedPnlToday),
            unrealizedPnl: round2(unrealized),
            grossDayPnl,
            chargesPaid,
            openExitCharges: round2(openExitCharges),
            totalCharges,
            netDayPnl
        };
    }

    /** Universal Exit evaluates Net P&L (gross P&L minus brokerage + statutory charges). */
    dayPnl(priceFor = {}) {
        return this.dayPnlBreakdown(priceFor).netDayPnl;
    }

    checkUniversalReached(nowMs = Date.now(), priceFor = {}) {
        if (this.universalHit) return true;
        const target = this.universalProfitTarget();
        if (target == null) return false;
        const breakdown = this.dayPnlBreakdown(priceFor);
        const pnl = breakdown.netDayPnl;
        if (pnl < target) return false;
        const { mode, value } = this.universalProfitSettings();
        this.universalHit = {
            at: nowMs,
            pnl,
            grossPnl: breakdown.grossDayPnl,
            charges: breakdown.totalCharges,
            netPnl: pnl,
            target,
            mode,
            value
        };
        this.logEvaluation({
            level: 'info',
            nowMs,
            decision: 'UNIVERSAL_PROFIT_HIT',
            reason: `NET_PNL_${pnl.toFixed(2)}>=TARGET_${target.toFixed(2)}(gross=${breakdown.grossDayPnl.toFixed(2)},chg=${breakdown.totalCharges.toFixed(2)})${mode === 'PERCENT' ? `(${value}%)` : ''}`
        });
        void this.persistState();
        return true;
    }

    async enforceUniversalProfit(nowMs = Date.now(), priceFor = {}) {
        if (!this.checkUniversalReached(nowMs, priceFor)) return false;
        if (this.enforcingUniversal) return true;
        this.enforcingUniversal = true;
        try {
            const rules = this.ruleStore ? this.ruleStore.rules : [];
            for (const [legKey, entry] of Array.from(this.activeEntries.entries())) {
                if (this.inFlightRules.has(legKey)) continue;
                const rule = rules.find((r) => r.id === entry.ruleId) || null;
                const sym = String(entry.symbol || '').toUpperCase();
                await this.dispatchExit(rule, legKey, HA_HOLD_EXIT_REASONS.UNIVERSAL_PROFIT, {
                    ltp: Number(priceFor[sym]) || this.latestLtp(entry.symbol) || entry.initialPoint,
                    nowMs
                });
            }
            let changed = false;
            for (const rule of rules) {
                for (const key of this.getLegKeys(rule)) {
                    const state = this.ruleStates.get(key);
                    if (this.activeEntries.has(key) || POSITION_STATES.has(state)) continue;
                    if (state === PROFIT_TARGET_DONE || state === 'DISABLED' || state === 'SQUARED_OFF' || state === 'PAUSED') continue;
                    this.ruleStates.set(key, PROFIT_TARGET_DONE);
                    changed = true;
                }
                this.syncAggregateRuleState(rule);
            }
            if (changed) this.emitStatus();
        } finally {
            this.enforcingUniversal = false;
        }
        return true;
    }

    async saveRule(rule) {
        if (!this.ruleStore) throw new Error('HA Hold rule store unavailable');
        let enriched = { ...rule, signalSource: 'CONTRACT', chartType: 'candle', timeframe: TICK_INTERVAL };
        if (this.isDualLegRule(enriched)) {
            const pair = await this.resolveBothStrikesForRule(enriched, true);
            const primaryLeg = pair.CE || pair.PE;
            enriched = {
                ...enriched,
                tradingsymbol: primaryLeg?.symbol || enriched.tradingsymbol || '',
                symboltoken: primaryLeg?.token || enriched.symboltoken || '',
                exchange: primaryLeg?.exchange || enriched.exchange || 'NFO',
                resolvedContracts: { CE: pair.CE || null, PE: pair.PE || null },
                strikeSelection: {
                    ...enriched.strikeSelection,
                    expiry: primaryLeg?.expiry || enriched.strikeSelection.expiry || ''
                }
            };
        } else if (enriched.strikeSelection?.enabled) {
            const resolved = await this.resolveStrikeForRule(enriched);
            if (resolved?.ok && resolved.contract) {
                enriched = {
                    ...enriched,
                    tradingsymbol: resolved.contract.symbol,
                    symboltoken: resolved.contract.token,
                    exchange: resolved.contract.exchange,
                    resolvedContracts: { [enriched.strikeSelection.optionType || 'CE']: resolved.contract },
                    strikeSelection: {
                        ...enriched.strikeSelection,
                        expiry: resolved.contract.expiry || enriched.strikeSelection.expiry || ''
                    }
                };
            }
        } else {
            const resolved = this.resolveInstrument(enriched);
            if (resolved) {
                enriched = {
                    ...enriched,
                    tradingsymbol: resolved.symbol,
                    symboltoken: resolved.token,
                    exchange: resolved.exchange
                };
            }
        }
        if (enriched.enabled && !enriched.tradingsymbol && !enriched.symboltoken && !enriched.strikeSelection?.enabled) {
            throw new Error('Trading symbol or option strike selection is required to enable an Algo 2 rule');
        }
        const saved = await this.ruleStore.saveRule(enriched, { requireStartFields: Boolean(enriched.enabled) });
        const warnings = getHaHoldWarnings(saved);
        if (saved.strikeSelection?.enabled && saved.resolvedContracts) {
            this.resolvedLegContracts.set(saved.id, { ...saved.resolvedContracts, at: Date.now() });
        } else {
            this.resolvedLegContracts.delete(saved.id);
        }
        for (const key of this.getLegKeys(saved)) {
            if (!POSITION_STATES.has(this.ruleStates.get(key))) {
                this.ruleStates.set(key, this.initialLegState(saved, key));
            }
        }
        this.syncAggregateRuleState(saved);
        if (this.isRuleActive(saved) && !this.isEntriesPaused()) void this.prepareRuleData(saved);
        this.emitStatus();
        saved._warnings = warnings;
        return saved;
    }

    /** Block rule deletion while any leg of this rule holds an open or in-flight position. */
    async deleteRule(id) {
        const legKeys = [id, `${id}:CE`, `${id}:PE`];
        const openLeg = legKeys.find((k) => this.activeEntries.has(k) || this.inFlightRules.has(k));
        if (openLeg) {
            const entry = this.activeEntries.get(openLeg);
            const err = new Error(`Cannot delete Algo 2 rule "${id}" while position ${entry?.symbol || openLeg} is open. Exit the position first.`);
            err.statusCode = 409;
            throw err;
        }
        if (this.ruleStore) await this.ruleStore.deleteRule(id);
        for (const key of legKeys) {
            this.ruleStates.delete(key);
            this.pendingExitRetries.delete(key);
            this.lastExitedCandleTime.delete(key);
            this.lastExitAt.delete(key);
            this.entriesToday.delete(key);
            this.inFlightRules.delete(key);
        }
        this.resolvedLegContracts.delete(id);
        void this.persistState();
        this.emitStatus();
        return this.getStatus();
    }

    // ---------------------------------------------------------------- fill & global risk hooks

    handleFillConfirmed(event) {
        if (!event || (event.strategyId && event.strategyId !== this.strategyId)) return;
        const symbol = String(event.symbol || '').toUpperCase();
        const avgPrice = Number(event.avgPrice || 0);
        const fillAt = Number(event.fillAt || Date.now());
        if (!symbol || !(avgPrice > 0)) return;

        let updated = false;
        for (const [legKey, entry] of this.activeEntries.entries()) {
            if (String(entry.symbol || '').toUpperCase() !== symbol) continue;
            if (event.orderId && entry.orderId && String(entry.orderId) !== String(event.orderId)) continue;
            entry.initialPoint = avgPrice;
            entry.costPrice = avgPrice;
            entry.entryPrice = avgPrice;
            entry.fillPrice = avgPrice;
            entry.fillAt = fillAt;
            entry.fillConfirmed = true;
            const slippage = Number.isFinite(Number(entry.triggerPrice))
                ? round2(avgPrice - Number(entry.triggerPrice))
                : 0;
            entry.slippage = slippage;

            for (let i = this.tradeLog.length - 1; i >= 0; i -= 1) {
                const row = this.tradeLog[i];
                if (entry.tradeId ? row.tradeId !== entry.tradeId : (row.legKey !== legKey || String(row.symbol || '').toUpperCase() !== symbol)) continue;
                if (row.side === 'BUY') {
                    row.price = avgPrice;
                    row.fillPrice = avgPrice;
                    row.fillAt = fillAt;
                    row.slippage = slippage;
                }
                break;
            }
            updated = true;
            this.logEvaluation({
                level: 'info',
                nowMs: fillAt,
                ltp: this.latestLtp(entry.symbol) || avgPrice,
                entry,
                legKey,
                symbol: entry.symbol,
                decision: 'FILL_CONFIRMED',
                reason: `INITIAL_POINT_${avgPrice}`
            });
        }
        if (updated) {
            if (event.orderId) this.timelineTracker?.confirmFill?.({ orderId: event.orderId, fillPrice: avgPrice, fillAt });
            void this.persistState();
            this.emitStatus();
        }
    }

    handleRiskLocked(event) {
        for (const [key, state] of this.ruleStates.entries()) {
            if (LOCKABLE_STATES.has(state)) this.ruleStates.set(key, 'RISK_LOCKED');
        }
        for (const rule of this.ruleStore?.rules || []) this.syncAggregateRuleState(rule);
        this.emitStatus(null, event?.reason || 'RISK_LOCKED');
    }

    handleRiskUnlocked() {
        const rules = this.ruleStore ? this.ruleStore.rules : [];
        for (const rule of rules) {
            for (const key of this.getLegKeys(rule)) {
                const current = this.ruleStates.get(key);
                if (current === 'RISK_LOCKED' || !current) {
                    this.ruleStates.set(key, this.initialLegState(rule, key));
                }
            }
            this.syncAggregateRuleState(rule);
        }
        this.emitStatus();
    }

    async handleRiskForceExit(event) {
        if (event?.strategyId && event.strategyId !== this.strategyId) return;
        const symbol = String(event?.symbol || '').trim().toUpperCase();
        if (!symbol) return;
        const nowMs = Number(event?.closedAt || Date.now());
        const rules = this.ruleStore ? await this.ruleStore.list() : [];
        for (const rule of rules) {
            let touched = false;
            for (const legKey of this.getLegKeys(rule)) {
                const active = this.activeEntries.get(legKey);
                if (!active || String(active.symbol || '').toUpperCase() !== symbol) continue;
                touched = true;
                const fillPx = Number(event?.exitPrice) > 0 ? Number(event.exitPrice) : null;
                const candleTime = this.candleAggregator?.getActiveCandle?.(symbol, TICK_INTERVAL)?.time ?? minuteBucketSec(nowMs);
                this.closeLegState(rule, legKey, event?.reason || 'RISK_FORCE_EXIT', {
                    triggerPrice: fillPx ?? (this.latestLtp(symbol) || null),
                    triggerAt: nowMs,
                    orderSentAt: nowMs,
                    fillAt: nowMs,
                    fillPrice: fillPx,
                    exitCandleTime: candleTime,
                    nowMs
                });
            }
            if (touched) this.syncAggregateRuleState(rule);
        }
        this.emitStatus({ type: 'RISK_EXIT', symbol, reason: event?.reason || 'RISK_FORCE_EXIT' });
    }

    /** Catch any non-force-exit position removal (manual opposite SELL, broker reconciliation). */
    async handleRiskPositionClosed(event) {
        const symbol = String(event?.symbol || '').trim().toUpperCase();
        if (!symbol) return;
        const nowMs = Number(event?.closedAt || Date.now());
        const rules = this.ruleStore ? await this.ruleStore.list() : [];
        for (const rule of rules) {
            let touched = false;
            for (const legKey of this.getLegKeys(rule)) {
                const active = this.activeEntries.get(legKey);
                if (!active || String(active.symbol || '').toUpperCase() !== symbol) continue;
                touched = true;
                const fillPx = Number(event?.exitPrice) > 0 ? Number(event.exitPrice) : null;
                const candleTime = this.candleAggregator?.getActiveCandle?.(symbol, TICK_INTERVAL)?.time ?? minuteBucketSec(nowMs);
                this.closeLegState(rule, legKey, event?.reason || 'POSITION_CLOSED', {
                    triggerPrice: fillPx ?? (this.latestLtp(symbol) || null),
                    triggerAt: nowMs,
                    orderSentAt: nowMs,
                    fillAt: nowMs,
                    fillPrice: fillPx,
                    exitCandleTime: candleTime,
                    nowMs
                });
            }
            if (touched) this.syncAggregateRuleState(rule);
        }
        this.emitStatus({ type: 'POSITION_CLOSED', symbol, reason: event?.reason || 'POSITION_CLOSED' });
    }

    // ---------------------------------------------------------------- order dispatch

    isPaperTarget(accountId) {
        if (accountId && this.accountManager?.accounts?.get(accountId)) {
            return this.accountManager.accounts.get(accountId).brokerRouter?.isPaperMode?.() ?? true;
        }
        if (this.primaryRouter) return this.primaryRouter.isPaperMode?.() ?? true;
        return true;
    }

    resolveTargetAccountId(rule) {
        if (rule?.accountId && this.accountManager?.accounts?.has(rule.accountId)) return rule.accountId;
        if (this.primaryRouter) return null;
        return this.accountManager?.list?.()?.find((a) => a.enabled)?.id || null;
    }

    computeSizing(rule, instrument) {
        const lots = Math.max(1, Math.floor(Number(rule?.lots) || 1));
        const lotSize = Math.max(1, Math.floor(Number(instrument?.lotSize) || 1));
        return { lots, lotSize, units: lots * lotSize };
    }

    async dispatchEntry(rule, candle, { legKey = rule.id, optionType = null, preResolvedContract = null, nowMs = Date.now(), timing = null } = {}) {
        if (!rule || this.inFlightRules.has(legKey) || this.activeEntries.has(legKey)) {
            return { status: 'SKIPPED', error: 'Already in flight or in position' };
        }
        if (!this.startupSynced) {
            this.ruleStates.set(legKey, 'WAITING_BROKER_SYNC');
            return { status: 'SKIPPED', error: 'Waiting for startup broker reconciliation' };
        }
        if (this.isEntriesPaused()) {
            return { status: 'SKIPPED', error: 'Entries paused' };
        }
        // After a timed-out entry, ALWAYS check the broker before retrying so we never double-buy.
        const uncertain = this.uncertainEntries.get(legKey);
        if (uncertain) {
            const holds = typeof this.riskService?.brokerHoldsPosition === 'function'
                ? await this.riskService.brokerHoldsPosition({ symbol: uncertain.symbol, side: 'BUY', accountId: uncertain.accountId || 'PRIMARY' })
                : null;
            if (holds === true) {
                this.ruleStates.set(legKey, 'IN_POSITION');
                return { status: 'DUPLICATE_BLOCKED', error: 'Broker already holds position from timed-out entry; double-buy prevented' };
            }
            if (holds === null) {
                return { status: 'UNKNOWN', ambiguous: true, error: 'Could not verify timed-out entry with broker; retry blocked' };
            }
            this.uncertainEntries.delete(legKey);
        }
        if (this.universalHit || this.checkUniversalReached(nowMs)) {
            this.ruleStates.set(legKey, PROFIT_TARGET_DONE);
            this.syncAggregateRuleState(rule);
            return { status: 'SKIPPED', error: 'Algo 2 universal profit reached for today' };
        }

        const ruleErrors = validateHaHoldRule(rule, { requireStartFields: true });
        if (ruleErrors.length) {
            return { status: 'SKIPPED', error: ruleErrors.join(' ') };
        }

        let trackedInFlightSymbol = null;
        this.inFlightRules.add(legKey);
        this.ruleStates.set(legKey, 'ENTERING');
        this.syncAggregateRuleState(rule);

        try {
            let instrument = preResolvedContract || null;
            if (!instrument && rule.strikeSelection?.enabled) {
                const resolved = await this.resolveStrikeForRule(
                    optionType ? { ...rule, strikeSelection: { ...rule.strikeSelection, optionType } } : rule
                );
                if (!resolved?.ok || !resolved.contract) {
                    this.ruleStates.set(legKey, 'SCANNING_GREEN_ENTRY');
                    return { status: 'SKIPPED', error: resolved?.error || 'Could not resolve option contract' };
                }
                instrument = resolved.contract;
            }
            if (!instrument) instrument = this.resolveInstrument(rule);
            if (!instrument) {
                this.ruleStates.set(legKey, 'SCANNING_GREEN_ENTRY');
                return { status: 'SKIPPED', error: 'Instrument not found' };
            }

            if (!this.allowSameContractAcrossStrategies()) {
                const conflict = this.riskService?.hasOtherStrategyExposure?.(instrument.symbol, this.strategyId);
                if (conflict?.blocked) {
                    this.ruleStates.set(legKey, 'SCANNING_GREEN_ENTRY');
                    this.logEvaluation({
                        level: 'info',
                        nowMs,
                        ltp: this.latestLtp(instrument.symbol) || Number(candle?.close || 0),
                        rule,
                        legKey,
                        symbol: instrument.symbol,
                        candle,
                        candleColor: this.originalCandleColor(candle),
                        decision: 'ENTRY_BLOCKED',
                        reason: `OTHER_STRATEGY_HOLDS_CONTRACT:${conflict.otherStrategyId}:${conflict.reason}`
                    });
                    return { status: 'BLOCKED', error: `Blocked: ${conflict.otherStrategyId} already holds/ordered ${instrument.symbol}` };
                }
            }

            const targetAccountId = this.resolveTargetAccountId(rule);
            const isPaper = this.isPaperTarget(targetAccountId);
            const triggerPrice = this.latestLtp(instrument.symbol) || Number(candle?.close || 0);
            if (!(triggerPrice > 0)) {
                this.ruleStates.set(legKey, 'SCANNING_GREEN_ENTRY');
                return { status: 'SKIPPED', error: 'No live price available for entry' };
            }

            const sizing = this.computeSizing(rule, instrument);
            trackedInFlightSymbol = instrument.symbol;
            this.riskService?.acquireStrategyInFlight?.(trackedInFlightSymbol, this.strategyId);

            const conditionMatchedAt = Date.now();
            const conditionMatchedPerf = performance.now();
            const tradeId = makeTradeId();
            const orderSentAt = Date.now();
            const orderSentPerf = performance.now();
            const entryIdempotencyKey = `haHold:${legKey}:BUY:${candle?.time ?? minuteBucketSec(nowMs)}:${tradeId}`;
            const marketQuote = this.latestQuote(instrument.symbol, triggerPrice);
            // Unified engine: identical LIMIT order payload for both PaperBroker and LiveBroker.
            const params = {
                variety: 'NORMAL',
                tradingsymbol: instrument.symbol,
                symboltoken: instrument.token,
                transactiontype: 'BUY',
                exchange: instrument.exchange,
                ordertype: 'LIMIT',
                automated: true,
                producttype: 'INTRADAY',
                duration: 'DAY',
                price: String(marketableLimitPrice(triggerPrice, 'BUY', 0.05, this.getSlippageLimits())),
                squareoff: '0',
                stoploss: '0',
                quantity: String(sizing.units)
            };

            let executed;
            try {
                executed = typeof this.accountManager?.executeOrder === 'function'
                    ? await this.accountManager.executeOrder({
                        accountId: targetAccountId,
                        primaryRouter: this.primaryRouter,
                        riskService: this.riskService,
                        entryPrice: triggerPrice,
                        marketQuote,
                        strategyId: this.strategyId,
                        ruleId: rule.id,
                        legId: legKey,
                        tradeId,
                        idempotencyKey: entryIdempotencyKey,
                        manageOwnStops: true,
                        params
                    })
                    : await this.placeViaRouter(params, { marketQuote });
            } catch (error) {
                executed = { status: 'UNKNOWN', ambiguous: true, error: error instanceof Error ? error.message : String(error) };
            }
            const brokerAckAt = executed.brokerAcceptedAt ?? Date.now();
            const brokerAckPerf = executed.brokerAcceptedPerf ?? performance.now();
            const reportedEntryFill = Number(executed.fillPrice || executed.response?.data?.fillPrice || 0);
            this.timelineTracker?.record?.({
                tradeId,
                orderId: executed.orderId || null,
                strategyId: this.strategyId,
                ruleId: rule.id,
                legKey,
                symbol: instrument.symbol,
                side: 'BUY',
                quantity: sizing.units,
                reason: rule.entryTrigger?.mode || 'CANDLE_GREEN_TICK',
                orderType: params.ordertype,
                status: executed.status,
                error: executed.error || null,
                triggerSetAt: timing?.triggerSetAt ?? null,
                tickReceivedAt: timing?.tickReceivedAt ?? nowMs,
                tickReceivedPerf: timing?.tickReceivedPerf ?? null,
                conditionMatchedAt,
                conditionMatchedPerf,
                orderSentAt: executed.orderSentAt ?? orderSentAt,
                orderSentPerf: executed.orderSentPerf ?? orderSentPerf,
                brokerAcceptedAt: brokerAckAt,
                brokerAcceptedPerf: brokerAckPerf,
                fillAt: reportedEntryFill > 0 ? brokerAckAt : null,
                fillPerf: reportedEntryFill > 0 ? brokerAckPerf : null,
                triggerPrice,
                orderPrice: Number(params.price) || null,
                fillPrice: reportedEntryFill > 0 ? reportedEntryFill : null
            });

            if (executed.status === 'SUBMITTED') {
                const hh = rule.haHold || {};
                const initialStopEnabled = hh.initialStopEnabled !== false;
                const stopBufferPts = hh.stopBufferPts == null ? (initialStopEnabled ? 0 : null) : Math.max(0, Number(hh.stopBufferPts));
                const targetPts = Math.max(0, Number(hh.targetPts ?? 0));
                const reportedFill = Number(executed.fillPrice || executed.response?.data?.fillPrice || 0);
                const fillPrice = reportedFill > 0 ? reportedFill : triggerPrice;
                const fillAt = isPaper ? Date.now() : null;
                const slippage = round2(fillPrice - triggerPrice);
                const fillConfirmed = isPaper;

                const entry = {
                    tradeId,
                    strategyId: this.strategyId,
                    ruleId: rule.id,
                    legKey,
                    optionType: optionType || (rule.strikeSelection?.enabled ? rule.strikeSelection.optionType : null),
                    symbol: instrument.symbol,
                    token: String(instrument.token || ''),
                    exchange: instrument.exchange || 'NFO',
                    exchangeType: instrument.exchangeType,
                    lotSize: instrument.lotSize || 1,
                    side: 'BUY',
                    quantity: sizing.units,
                    initialPoint: fillPrice,
                    entryPrice: fillPrice,
                    costPrice: fillPrice,
                    triggerPrice,
                    triggerAt: nowMs,
                    orderSentAt,
                    fillAt: fillAt ?? nowMs,
                    fillPrice,
                    slippage,
                    initialStopEnabled,
                    stopBufferPts,
                    targetPts,
                    ctcArmed: false,
                    fillConfirmed,
                    orderId: executed.orderId || null,
                    enteredAt: nowMs,
                    accountId: targetAccountId
                };

                this.activeEntries.set(legKey, entry);
                this.ruleStates.set(legKey, 'IN_POSITION');
                this.entriesToday.set(legKey, (this.entriesToday.get(legKey) || 0) + 1);
                const buyRow = {
                    tradeId,
                    strategyId: this.strategyId,
                    ruleId: rule.id,
                    legKey,
                    symbol: instrument.symbol,
                    side: 'BUY',
                    quantity: sizing.units,
                    triggerPrice,
                    triggerAt: nowMs,
                    orderSentAt,
                    fillAt: fillAt ?? nowMs,
                    fillPrice,
                    slippage,
                    price: fillPrice,
                    reason: rule.entryTrigger?.mode || 'CANDLE_GREEN_TICK',
                    exitReason: null,
                    candleTime: candle?.time ?? minuteBucketSec(nowMs),
                    time: fillAt ?? nowMs
                };
                this.tradeLog.push(buyRow);
                if (this.tradeLog.length > 500) this.tradeLog.splice(0, this.tradeLog.length - 500);
                this.emit('trade:recorded', buyRow);

                if (typeof this.subscribeSymbol === 'function') {
                    void Promise.resolve(this.subscribeSymbol(instrument)).catch(() => {});
                }
                if (!this.riskService?.getStrategyQuantity?.(instrument.symbol, this.strategyId)) {
                    this.riskService?.registerEntry?.({
                        symbol: instrument.symbol,
                        side: 'BUY',
                        quantity: sizing.units,
                        entryPrice: fillPrice,
                        exchange: instrument.exchange,
                        token: instrument.token,
                        productType: 'INTRADAY',
                        accountId: targetAccountId || 'PRIMARY',
                        strategyId: this.strategyId,
                        ruleId: rule.id,
                        legId: legKey,
                        manageOwnStops: true
                    });
                }

                this.logEvaluation({
                    level: 'info',
                    nowMs,
                    ltp: fillPrice,
                    entry,
                    rule,
                    legKey,
                    symbol: instrument.symbol,
                    candle,
                    candleColor: this.originalCandleColor(candle),
                    decision: 'ENTRY',
                    reason: rule.entryTrigger?.mode || 'CANDLE_GREEN_TICK'
                });
                void this.persistState();
            } else if (executed.status === 'UNKNOWN' || executed.ambiguous) {
                // Timed out with ambiguous broker state: record uncertain entry so next attempt checks broker first!
                this.uncertainEntries.set(legKey, {
                    symbol: instrument.symbol,
                    accountId: targetAccountId || 'PRIMARY',
                    intentId: executed.intentId || null,
                    at: Date.now()
                });
                this.ruleStates.set(legKey, 'SCANNING_GREEN_ENTRY');
                this.emitAlert(
                    'ENTRY_ORDER_UNKNOWN',
                    `Algo 2 entry on ${instrument.symbol} timed out with UNKNOWN broker status; will check broker before any retry.`,
                    { legKey, symbol: instrument.symbol, tradeId, intentId: executed.intentId || null, error: executed.error || null }
                );
            } else {
                this.ruleStates.set(legKey, 'SCANNING_GREEN_ENTRY');
                this.logEvaluation({
                    level: 'info',
                    nowMs,
                    ltp: triggerPrice,
                    rule,
                    legKey,
                    symbol: instrument.symbol,
                    candle,
                    candleColor: this.originalCandleColor(candle),
                    decision: 'ENTRY_REJECTED',
                    reason: executed.error || executed.status
                });
            }
            this.syncAggregateRuleState(rule);
            this.emitStatus({ type: 'ENTRY', symbol: instrument.symbol, price: triggerPrice, result: executed.status });
            return executed;
        } finally {
            if (trackedInFlightSymbol) this.riskService?.releaseStrategyInFlight?.(trackedInFlightSymbol, this.strategyId);
            this.inFlightRules.delete(legKey);
        }
    }

    async placeViaRouter(params, options = {}) {
        if (!this.primaryRouter) return { status: 'REJECTED', error: 'Broker router unavailable' };
        const response = await this.primaryRouter.placeOrder(params, options);
        const ok = Boolean(response?.status === true || response?.status === 'success' || response?.data?.orderid);
        return {
            status: ok ? 'SUBMITTED' : 'REJECTED',
            orderId: response?.data?.orderid || null,
            fillPrice: Number(response?.data?.fillPrice || 0) || null,
            error: ok ? null : (response?.message || 'Broker rejected order'),
            response
        };
    }

    /**
     * One active exit order per leg/symbol.
     * If exit fails: releases lock, schedules retry, and emits an alert.
     */
    async dispatchExit(rule, legKey, reason, { ltp = 0, candle = null, nowMs = Date.now(), timing = null } = {}) {
        const entry = this.activeEntries.get(legKey);
        if (!entry) return { status: 'SKIPPED', error: 'No active position' };
        if (this.inFlightRules.has(legKey)) return { status: 'SKIPPED', error: 'Exit already in flight' };

        const symbolKey = String(entry.symbol || '').toUpperCase();
        const acquired = this.riskService?.tryAcquireExit ? this.riskService.tryAcquireExit(symbolKey) : true;
        if (!acquired) return { status: 'SKIPPED', error: 'Exit already in flight on symbol' };

        this.inFlightRules.add(legKey);
        this.ruleStates.set(legKey, 'EXITING');
        if (rule) this.syncAggregateRuleState(rule);

        try {
            const conditionMatchedAt = Date.now();
            const conditionMatchedPerf = performance.now();
            const targetAccountId = entry.accountId || this.resolveTargetAccountId(rule);
            const triggerPrice = Number(ltp || this.latestLtp(entry.symbol) || 0);
            const marketQuote = this.latestQuote(entry.symbol, triggerPrice);
            const ownedQty = Math.max(1, Number(entry.quantity || this.riskService?.getStrategyQuantity?.(symbolKey, this.strategyId) || 1));
            const orderSentAt = Date.now();
            const orderSentPerf = performance.now();
            const exitSide = entry.side === 'SELL' ? 'BUY' : 'SELL';

            // Unified engine: identical LIMIT order payload for both PaperBroker and LiveBroker.
            const params = {
                variety: 'NORMAL',
                tradingsymbol: entry.symbol,
                symboltoken: entry.token,
                transactiontype: exitSide,
                exchange: entry.exchange || 'NFO',
                ordertype: 'LIMIT',
                automated: true,
                producttype: 'INTRADAY',
                duration: 'DAY',
                price: triggerPrice > 0 ? String(marketableLimitPrice(triggerPrice, exitSide, 0.05, this.getSlippageLimits())) : '0',
                squareoff: '0',
                stoploss: '0',
                quantity: String(ownedQty)
            };

            const prevRetry = this.pendingExitRetries.get(legKey);
            const attemptNum = (prevRetry?.attempts || 0) + 1;
            const exitIdempotencyKey = `haHold:${legKey}:${exitSide}:${entry.tradeId || entry.enteredAt}:a${attemptNum}`;
            let executed;
            try {
                executed = typeof this.accountManager?.executeOrder === 'function'
                    ? await this.accountManager.executeOrder({
                        accountId: targetAccountId,
                        primaryRouter: this.primaryRouter,
                        riskService: this.riskService,
                        bypassRisk: true,
                        isExit: true,
                        marketQuote,
                        strategyId: this.strategyId,
                        ruleId: rule?.id || entry.ruleId,
                        legId: legKey,
                        tradeId: entry.tradeId,
                        idempotencyKey: exitIdempotencyKey,
                        params
                    })
                    : await this.placeViaRouter(params, { isExit: true, marketQuote });
            } catch (error) {
                executed = { status: 'UNKNOWN', ambiguous: true, error: error instanceof Error ? error.message : String(error) };
            }
            const brokerAckAt = executed.brokerAcceptedAt ?? Date.now();
            const brokerAckPerf = executed.brokerAcceptedPerf ?? performance.now();
            const reportedExitFill = Number(executed.fillPrice || executed.response?.data?.fillPrice || 0);
            this.timelineTracker?.record?.({
                tradeId: entry.tradeId || null,
                orderId: executed.orderId || null,
                strategyId: this.strategyId,
                ruleId: rule?.id || entry.ruleId,
                legKey,
                symbol: entry.symbol,
                side: exitSide,
                quantity: ownedQty,
                reason,
                orderType: params.ordertype,
                status: executed.status,
                error: executed.error || null,
                triggerSetAt: timing?.triggerSetAt ?? null,
                tickReceivedAt: timing?.tickReceivedAt ?? nowMs,
                tickReceivedPerf: timing?.tickReceivedPerf ?? null,
                conditionMatchedAt,
                conditionMatchedPerf,
                orderSentAt: executed.orderSentAt ?? orderSentAt,
                orderSentPerf: executed.orderSentPerf ?? orderSentPerf,
                brokerAcceptedAt: brokerAckAt,
                brokerAcceptedPerf: brokerAckPerf,
                fillAt: reportedExitFill > 0 ? brokerAckAt : null,
                fillPerf: reportedExitFill > 0 ? brokerAckPerf : null,
                triggerPrice,
                orderPrice: Number(params.price) || null,
                fillPrice: reportedExitFill > 0 ? reportedExitFill : null
            });

            if (executed.status === 'SUBMITTED') {
                this.pendingExitRetries.delete(legKey);
                const fillAt = Date.now();
                const reportedFill = Number(executed.fillPrice || executed.response?.data?.fillPrice || 0);
                const fillPrice = reportedFill > 0 ? reportedFill : (triggerPrice > 0 ? triggerPrice : null);
                const exitCandleTime = candle?.time
                    ?? this.candleAggregator?.getActiveCandle?.(entry.symbol, TICK_INTERVAL)?.time
                    ?? minuteBucketSec(nowMs);

                this.logEvaluation({
                    level: 'info',
                    nowMs,
                    ltp: fillPrice ?? triggerPrice,
                    entry,
                    rule,
                    legKey,
                    symbol: entry.symbol,
                    candle,
                    candleColor: this.originalCandleColor(candle),
                    decision: 'EXIT',
                    reason
                });

                this.closeLegState(rule, legKey, reason, {
                    triggerPrice: triggerPrice > 0 ? triggerPrice : null,
                    triggerAt: nowMs,
                    orderSentAt,
                    fillAt,
                    fillPrice,
                    exitCandleTime,
                    nowMs
                });

                if (typeof this.riskService?.removeStrategyPosition === 'function') {
                    this.riskService.removeStrategyPosition(entry.symbol, this.strategyId, ownedQty, reason, fillPrice);
                } else {
                    this.riskService?.removePosition?.(entry.symbol, reason, fillPrice);
                }
            } else {
                // Exit failed or timed out: release lock in finally, queue retry, and alert!
                // If outcome is UNKNOWN (timeout), mark uncertain=true so retry MUST check broker before sending another SELL.
                const isUncertain = executed.status === 'UNKNOWN' || executed.ambiguous === true;
                this.ruleStates.set(legKey, 'IN_POSITION');
                const prev = this.pendingExitRetries.get(legKey);
                const attempts = (prev?.attempts || 0) + 1;
                this.pendingExitRetries.set(legKey, {
                    reason,
                    attempts,
                    uncertain: isUncertain,
                    intentId: executed.intentId || null,
                    nextRetryAt: nowMs + (isUncertain ? 2_000 : EXIT_RETRY_MS),
                    lastError: executed.error || executed.status
                });
                this.emitAlert(
                    isUncertain ? 'EXIT_ORDER_UNKNOWN' : 'EXIT_ORDER_FAILED',
                    `Algo 2 exit (${reason}) ${isUncertain ? 'timed out (UNKNOWN)' : 'failed'} for ${entry.symbol} (attempt ${attempts}): ${executed.error || executed.status}. Lock released; ${isUncertain ? 'will check broker before retry.' : 'retry scheduled.'}`,
                    { legKey, symbol: entry.symbol, tradeId: entry.tradeId, reason, attempts, uncertain: isUncertain, error: executed.error || executed.status }
                );
            }
            if (rule) this.syncAggregateRuleState(rule);
            this.emitStatus({ type: 'EXIT', symbol: entry.symbol, reason, price: triggerPrice, result: executed.status });
            return executed;
        } finally {
            this.riskService?.releaseExit?.(symbolKey);
            this.inFlightRules.delete(legKey);
        }
    }

    closeLegState(rule, legKey, reason, {
        triggerPrice = null,
        triggerAt = null,
        orderSentAt = null,
        fillAt = null,
        fillPrice = null,
        exitCandleTime = null,
        nowMs = Date.now()
    } = {}) {
        const entry = this.activeEntries.get(legKey);
        const nowBucket = minuteBucketSec(nowMs);
        const resolvedCandleTime = exitCandleTime != null
            ? Math.max(Number(exitCandleTime), nowBucket)
            : nowBucket;
        if (entry) {
            const hasRealFill = Number.isFinite(Number(fillPrice)) && Number(fillPrice) > 0;
            const actualFill = hasRealFill ? Number(fillPrice) : 'UNKNOWN';
            let grossPnl = null;
            let charges = null;
            let netPnl = null;
            if (!hasRealFill) {
                this.emitAlert(
                    'EXIT_FILL_UNKNOWN',
                    `Algo 2 closed ${entry.symbol} (${reason}) without a confirmed fill price; logged SELL as UNKNOWN.`,
                    { legKey, symbol: entry.symbol, tradeId: entry.tradeId, reason }
                );
            } else {
                const entryPx = Number(entry.initialPoint ?? entry.costPrice ?? entry.entryPrice ?? 0);
                const qty = Number(entry.quantity || 0);
                const rates = this.getChargeRates();
                const rt = entry.side === 'SELL'
                    ? calculateRoundTripPnl({ buyPrice: actualFill, sellPrice: entryPx, quantity: qty, rates })
                    : calculateRoundTripPnl({ buyPrice: entryPx, sellPrice: actualFill, quantity: qty, rates });
                grossPnl = rt.grossPnl;
                charges = rt.charges;
                netPnl = rt.netPnl;
                this.realizedPnlToday = round2(this.realizedPnlToday + grossPnl);
            }
            const slippage = hasRealFill && Number.isFinite(Number(triggerPrice)) && Number(triggerPrice) > 0
                ? round2(Number(triggerPrice) - actualFill) // for SELL: positive means filled lower than trigger (adverse)
                : null;
            const sellRow = {
                tradeId: entry.tradeId || makeTradeId(),
                strategyId: this.strategyId,
                ruleId: entry.ruleId || rule?.id || legKey.split(':')[0],
                legKey,
                symbol: entry.symbol,
                side: entry.side === 'SELL' ? 'BUY' : 'SELL',
                quantity: entry.quantity,
                triggerPrice: Number.isFinite(Number(triggerPrice)) && Number(triggerPrice) > 0 ? Number(triggerPrice) : null,
                triggerAt: triggerAt ?? nowMs,
                orderSentAt: orderSentAt ?? nowMs,
                fillAt: fillAt ?? nowMs,
                fillPrice: actualFill,
                slippage,
                price: hasRealFill ? actualFill : null,
                pnl: netPnl,
                grossPnl,
                charges,
                netPnl,
                reason,
                exitReason: reason,
                candleTime: resolvedCandleTime,
                time: fillAt ?? nowMs
            };
            this.tradeLog.push(sellRow);
            if (this.tradeLog.length > 500) this.tradeLog.splice(0, this.tradeLog.length - 500);
            this.emit('trade:recorded', sellRow);
        }
        this.lastExitedCandleTime.set(legKey, resolvedCandleTime);
        this.lastExitAt.set(legKey, nowMs);
        this.pendingExitRetries.delete(legKey);
        this.activeEntries.delete(legKey);
        if (!this.universalHit && this.checkUniversalReached(nowMs)) void this.enforceUniversalProfit(nowMs);
        if (rule) this.ruleStates.set(legKey, this.postExitState(rule, legKey, reason));
        void this.persistState();
    }

    // ---------------------------------------------------------------- unified original-price exit evaluation

    /**
     * Evaluates all exits on the traded contract's original LTP (never Heikin-Ashi).
     * First hit wins; strictly one exit order per leg.
     */
    async evaluateOpenExits(rule, legKey, entry, price, candle, nowMs, timing = null) {
        if (!entry || !(price > 0) || this.inFlightRules.has(legKey)) return false;
        // Never evaluate exits on the exact same tick that opened the position
        // (e.g. a minute-boundary tick emits candle:close then candle:tick with identical nowMs).
        if (Number(entry.enteredAt) > 0 && nowMs <= Number(entry.enteredAt)) return false;

        // Retry a previously failed exit once retry backoff has elapsed; while cooling down do not double-trigger
        const pendingRetry = this.pendingExitRetries.get(legKey);
        if (pendingRetry) {
            if (nowMs >= pendingRetry.nextRetryAt) {
                if (pendingRetry.uncertain && typeof this.riskService?.brokerHoldsPosition === 'function') {
                    // Timeout occurred earlier: ALWAYS check broker BEFORE retrying so we never double-sell!
                    const holds = await this.riskService.brokerHoldsPosition({
                        symbol: entry.symbol,
                        side: entry.side || 'BUY',
                        accountId: entry.accountId || 'PRIMARY'
                    });
                    if (holds === false) {
                        this.pendingExitRetries.delete(legKey);
                        this.closeLegState(rule, legKey, pendingRetry.reason || 'EXIT_CONFIRMED_AT_BROKER', {
                            triggerPrice: price,
                            triggerAt: nowMs,
                            orderSentAt: nowMs,
                            fillAt: nowMs,
                            fillPrice: null,
                            exitCandleTime: candle?.time ?? minuteBucketSec(nowMs),
                            nowMs
                        });
                        this.riskService?.removeStrategyPosition?.(entry.symbol, this.strategyId, entry.quantity, pendingRetry.reason || 'EXIT_CONFIRMED_AT_BROKER', null);
                        this.emitAlert('EXIT_CONFIRMED_AT_BROKER', `Algo 2 timed-out exit on ${entry.symbol} was already filled at broker; skipped duplicate SELL.`, { legKey, symbol: entry.symbol });
                        return true;
                    }
                    if (holds === null) {
                        // Broker check failed: defer retry, NEVER blind-retry!
                        pendingRetry.nextRetryAt = nowMs + 2_000;
                        return false;
                    }
                }
                await this.dispatchExit(rule, legKey, pendingRetry.reason, { ltp: price, candle, nowMs });
                return true;
            }
            return false;
        }

        const initialPoint = Number(entry.initialPoint ?? entry.costPrice ?? entry.entryPrice ?? 0);
        if (!(initialPoint > 0)) return false;

        const strategyRisk = this.getStrategyRisk();
        const initialStopEnabled = entry.initialStopEnabled !== false
            && rule?.haHold?.initialStopEnabled !== false
            && entry.stopBufferPts != null;
        const stopBufferPts = initialStopEnabled ? Math.max(0, Number(entry.stopBufferPts ?? rule?.haHold?.stopBufferPts ?? 0)) : null;
        const targetPts = Math.max(0, Number(entry.targetPts ?? rule?.haHold?.targetPts ?? 0));
        const ctcEnabled = Boolean(strategyRisk.ctc_enabled);
        const ctcTrigger = Math.max(0, Number(strategyRisk.ctc_trigger_points || 0));
        const ctcLock = Math.max(0, Number(strategyRisk.ctc_lock_points || 0));
        const isLong = entry.side !== 'SELL';

        // 1) Fixed Profit Target check (if set)
        if (targetPts > 0 && (isLong ? price >= initialPoint + targetPts : price <= initialPoint - targetPts)) {
            await this.dispatchExit(rule, legKey, HA_HOLD_EXIT_REASONS.PROFIT_TARGET_HIT, { ltp: price, candle, nowMs, timing });
            return true;
        }

        // 2) C2C (Cost-to-Cost):
        //    - If ctc_trigger_points > 0 (and lock < trigger): arms at entry ± trigger, exits on return to entry ± lock.
        //    - If ctc_trigger_points === 0 && ctc_lock_points === 0: arms as soon as price moves strictly in profit
        //      (price > entry for BUY; price < entry for SELL) and exits if price returns to entry.
        //    Never arm and exit on the same tick!
        const ctcConfigValid = ctcEnabled && entry.fillConfirmed && ((ctcTrigger === 0 && ctcLock === 0) || (ctcTrigger > 0 && ctcLock < ctcTrigger));
        if (ctcConfigValid) {
            const armedNow = ctcTrigger === 0
                ? (isLong ? price > initialPoint : price < initialPoint)
                : (isLong ? price >= initialPoint + ctcTrigger : price <= initialPoint - ctcTrigger);
            if (!entry.ctcArmed && armedNow) {
                entry.ctcArmed = true;
                const lockLevel = round2(isLong ? initialPoint + ctcLock : initialPoint - ctcLock);
                this.logEvaluation({
                    level: 'info', nowMs, ltp: price, entry, rule, legKey, symbol: entry.symbol,
                    candle, candleColor: this.originalCandleColor(candle),
                    decision: 'CTC_ARMED', reason: `STOP_MOVED_TO_${lockLevel}`
                });
                void this.persistState();
                this.emitStatus();
                return false;
            }
            const ctcHit = isLong
                ? price <= round2(initialPoint + ctcLock)
                : price >= round2(initialPoint - ctcLock);
            if (entry.ctcArmed && ctcHit) {
                await this.dispatchExit(rule, legKey, HA_HOLD_EXIT_REASONS.CTC_COST_EXIT, { ltp: price, candle, nowMs, timing });
                return true;
            }
        }

        // 3) Initial Stop (OPTIONAL — ONLY when initialStopEnabled is true and C2C is not armed).
        //    When initialStopEnabled is false and C2C is off, falling below entry changes chart color only, not the trade.
        if (!entry.ctcArmed && initialStopEnabled && stopBufferPts != null) {
            const stopPrice = round2(isLong ? initialPoint - stopBufferPts : initialPoint + stopBufferPts);
            if (isLong ? price <= stopPrice : price >= stopPrice) {
                await this.dispatchExit(rule, legKey, HA_HOLD_EXIT_REASONS.INITIAL_STOP, { ltp: price, candle, nowMs, timing });
                return true;
            }
        }

        this.logEvaluation({
            level: 'debug', nowMs, ltp: price, entry, rule, legKey, symbol: entry.symbol,
            candle, candleColor: this.originalCandleColor(candle),
            decision: 'HOLD', reason: 'INSIDE_BOUNDS'
        });
        return false;
    }

    /**
     * Manual Start for an Algo 2 rule: enters immediately at live LTP (still respecting
     * risk halt, sizing limits, DurableOrderStore, and Paper/Live guards) and sets
     * initialPoint = actual fill price so all exit & chart-color rules apply identically.
     */
    async manualStartEntry(ruleId, { optionType = null, nowMs = Date.now() } = {}) {
        this.resetDayIfNeeded(new Date(nowMs));
        if (!this.ruleStore) throw new Error('Algo 2 rule store unavailable');
        if (this.stopAll) return { status: 'REJECTED', error: 'Trading stopped globally' };
        if (!this.startupSynced) return { status: 'REJECTED', error: 'Waiting for broker sync to complete' };
        if (this.riskService && !this.riskService.canTrade()) return { status: 'REJECTED', error: 'Trading halted by risk management' };
        if (this.universalHit || this.checkUniversalReached(nowMs)) {
            return { status: 'REJECTED', error: 'Algo 2 universal profit target already reached for today' };
        }

        const rules = await this.ruleStore.list();
        const rule = rules.find((r) => r.id === ruleId);
        if (!rule) throw new Error(`Algo 2 rule "${ruleId}" not found. Save the rule first.`);

        let legKey = rule.id;
        let optType = optionType;
        let instrument = null;

        if (this.isDualLegRule(rule)) {
            const pair = await this.resolveBothStrikesForRule(rule, false);
            optType = optionType === 'PE' ? 'PE' : 'CE';
            legKey = `${rule.id}:${optType}`;
            instrument = pair?.[optType] || null;
        } else if (rule.strikeSelection?.enabled) {
            optType = rule.strikeSelection.optionType === 'PE' ? 'PE' : 'CE';
            instrument = await this.resolveSingleStrikeCached(rule);
        } else {
            instrument = this.resolveInstrument(rule);
        }

        if (!instrument?.symbol) {
            return { status: 'REJECTED', error: 'Could not resolve a live contract for this rule' };
        }
        if (this.activeEntries.has(legKey) || this.inFlightRules.has(legKey)) {
            return { status: 'REJECTED', error: `Position or order already active on ${legKey}` };
        }

        const activeCandle = this.candleAggregator?.getActiveCandle?.(instrument.symbol, TICK_INTERVAL) || null;
        return this.dispatchEntry(rule, activeCandle, {
            legKey,
            optionType: optType,
            preResolvedContract: instrument,
            nowMs,
            timing: { tickReceivedAt: nowMs, tickReceivedPerf: performance.now() }
        });
    }

    /** Manually exit one open Algo 2 leg (reuses the single-exit-lock dispatchExit path). */
    async manualExitLeg(legKey, { nowMs = Date.now() } = {}) {
        const entry = this.activeEntries.get(legKey);
        if (!entry) return { status: 'SKIPPED', error: 'No active trade for that leg' };
        const rules = this.ruleStore ? await this.ruleStore.list() : [];
        const rule = rules.find((r) => r.id === entry.ruleId) || null;
        const ltp = this.latestLtp(entry.symbol) || Number(entry.initialPoint || 0);
        const candle = this.candleAggregator?.getActiveCandle?.(entry.symbol, TICK_INTERVAL) || null;
        return this.dispatchExit(rule, legKey, HA_HOLD_EXIT_REASONS.MANUAL_EXIT, { ltp, candle, nowMs });
    }

    /** Called on every incoming tick for fast exit evaluation (even when paused!). */
    async processTick(symbol, ltp, nowMs = Date.now(), timing = null) {
        this.resetDayIfNeeded(new Date(nowMs));
        const symUpper = String(symbol || '').toUpperCase();
        const price = Number(ltp || 0);
        if (!symUpper || !(price > 0) || this.activeEntries.size === 0) return;

        const up = this.universalProfitSettings();
        if (up.mode === 'PERCENT' && up.value > 0 && !this.dayCapital) await this.refreshDayCapital(nowMs);
        if (await this.enforceUniversalProfit(nowMs, { [symUpper]: price })) return;

        const tickTiming = timing || { tickReceivedAt: nowMs, tickReceivedPerf: performance.now() };
        const rules = this.ruleStore ? this.ruleStore.rules : [];
        for (const [legKey, entry] of Array.from(this.activeEntries.entries())) {
            if (String(entry.symbol || '').toUpperCase() !== symUpper) continue;
            if (this.inFlightRules.has(legKey)) continue;
            const rule = rules.find((r) => r.id === entry.ruleId) || null;
            const activeCandle = this.candleAggregator?.getActiveCandle?.(entry.symbol, TICK_INTERVAL) || null;
            await this.evaluateOpenExits(rule, legKey, entry, price, activeCandle, nowMs, tickTiming);
        }
    }

    /** Evaluates 1-minute original traded candles (strictly contract's own candle for both CE and PE). */
    async processCandleEvent({ type, symbol, interval, candle, now = null, receivedAt = null, receivedPerf = null, boundaryMs = null }) {
        if (interval !== TICK_INTERVAL) return;
        const nowMs = now ?? receivedAt ?? Date.now();
        const timing = {
            tickReceivedAt: receivedAt ?? nowMs,
            tickReceivedPerf: receivedPerf ?? performance.now(),
            triggerSetAt: boundaryMs ?? null
        };
        this.resetDayIfNeeded(new Date(nowMs));
        if (!this.ruleStore || this.stopAll) return;

        const rules = this.getRulesSync() || await this.ruleStore.list();
        const isTick = type === 'candle:tick';
        const isClose = type === 'candle:final';
        if (!isTick && !isClose) return;

        const nowMinutes = this.istMinutes(new Date(nowMs));
        const incomingUpper = String(symbol || '').toUpperCase();

        for (const rule of rules) {
            const hasOpenLeg = this.getLegKeys(rule).some((k) => this.activeEntries.has(k));
            if (!this.isRuleActive(rule) && !hasOpenLeg) continue;

            if (this.isDualLegRule(rule)) {
                const pair = await this.resolveBothStrikesForRule(rule, false);
                this.ensureLegSubscriptions(pair);
                for (const optType of ['CE', 'PE']) {
                    const legKey = `${rule.id}:${optType}`;
                    const active = this.activeEntries.get(legKey);
                    const contract = pair?.[optType] || null;
                    const matchSym = active?.symbol || contract?.symbol || '';
                    if (!matchSym || String(matchSym).toUpperCase() !== incomingUpper) continue;
                    await this.evaluateLegOnCandle(rule, legKey, optType, matchSym, contract, candle, isTick, nowMinutes, nowMs, timing);
                }
            } else {
                const legKey = rule.id;
                const active = this.activeEntries.get(legKey);
                let contract = null;
                let matchSym = active?.symbol || '';
                if (!matchSym) {
                    if (rule.strikeSelection?.enabled) {
                        contract = await this.resolveSingleStrikeCached(rule);
                        matchSym = contract?.symbol || '';
                    } else {
                        matchSym = rule.tradingsymbol || '';
                    }
                }
                if (!matchSym || String(matchSym).toUpperCase() !== incomingUpper) continue;
                const optType = rule.strikeSelection?.enabled ? rule.strikeSelection.optionType : null;
                await this.evaluateLegOnCandle(rule, legKey, optType, matchSym, contract, candle, isTick, nowMinutes, nowMs, timing);
            }
        }
    }

    async evaluateLegOnCandle(rule, legKey, optionType, contractSymbol, contract, candle, isTick, nowMinutes, nowMs, timing = null) {
        if (this.inFlightRules.has(legKey)) return;
        const { start, noEntry, squareOff } = this.getScheduleMinutes(rule);
        const entry = this.activeEntries.get(legKey);

        // Square-off time check (runs even if paused!)
        if (nowMinutes >= squareOff) {
            if (entry) {
                await this.dispatchExit(rule, legKey, HA_HOLD_EXIT_REASONS.SQUARE_OFF_TIME, {
                    ltp: this.latestLtp(entry.symbol) || Number(candle?.close || 0),
                    candle,
                    nowMs,
                    timing
                });
            } else {
                this.ruleStates.set(legKey, 'SQUARED_OFF');
                this.syncAggregateRuleState(rule);
            }
            return;
        }

        // Open position: evaluate exits on original traded price (exits KEEP RUNNING even if entries are paused!)
        if (entry) {
            const contractLtp = this.latestLtp(entry.symbol) || Number(candle?.close || 0);
            if (contractLtp > 0) {
                await this.evaluateOpenExits(rule, legKey, entry, contractLtp, candle, nowMs, timing);
            }
            return;
        }

        // Flat leg: check entry gates
        if (!this.isRuleActive(rule)) return;
        if (!this.startupSynced) {
            this.ruleStates.set(legKey, 'WAITING_BROKER_SYNC');
            this.syncAggregateRuleState(rule);
            return;
        }
        if (this.ruleStates.get(legKey) === 'ORDER_UNKNOWN_LOCK') return;
        if (this.isEntriesPaused()) {
            this.ruleStates.set(legKey, 'PAUSED');
            this.syncAggregateRuleState(rule);
            return;
        }
        if (this.universalHit || this.checkUniversalReached(nowMs)) {
            this.ruleStates.set(legKey, PROFIT_TARGET_DONE);
            this.syncAggregateRuleState(rule);
            void this.enforceUniversalProfit(nowMs);
            return;
        }
        if (nowMinutes < start) {
            this.ruleStates.set(legKey, 'WAITING_FOR_START_TIME');
            this.syncAggregateRuleState(rule);
            return;
        }
        if (nowMinutes >= noEntry) {
            this.ruleStates.set(legKey, 'NO_NEW_ENTRIES');
            this.syncAggregateRuleState(rule);
            return;
        }
        if (this.riskService && !this.riskService.canTrade()) {
            this.ruleStates.set(legKey, 'RISK_LOCKED');
            this.syncAggregateRuleState(rule);
            return;
        }
        if (this.maxEntriesReached(rule, legKey)) {
            this.ruleStates.set(legKey, 'MAX_TRADES_DONE');
            this.syncAggregateRuleState(rule);
            return;
        }

        this.ruleStates.set(legKey, 'SCANNING_GREEN_ENTRY');
        this.syncAggregateRuleState(rule);

        // Same-candle re-entry guard
        if (!rule.allowSameCandleReentry && candle?.time != null && this.lastExitedCandleTime.get(legKey) === candle.time) {
            return;
        }
        if (!this.canEnterNow(rule, legKey, nowMs)) return;

        // Approved green signal definition on the contract's own original 1-min OHLC candle:
        //   CANDLE_GREEN_TICK: first tick in forming candle with close > open (+ optional tickBufferPoints)
        //   CANDLE_GREEN_CLOSE: closed candle with close > open
        const entryMode = rule.entryTrigger?.mode || 'CANDLE_GREEN_TICK';
        const rightTiming = (entryMode === 'CANDLE_GREEN_TICK' && isTick) || (entryMode === 'CANDLE_GREEN_CLOSE' && !isTick);
        if (!rightTiming) return;

        // A closed candle that formed BEFORE startTime must not trigger an entry at the startTime boundary.
        if (!isTick && Number.isFinite(Number(candle?.time))) {
            const candleMin = this.istMinutes(new Date(Number(candle.time) * 1000));
            if (candleMin < start) return;
        }

        const buffer = Math.max(0, Number(rule.entryTrigger?.tickBufferPoints || 0));
        const color = this.originalCandleColor(candle, buffer);
        if (color !== 'green') return;

        const filterCheck = this.checkOptionalEntryFilters(rule, contractSymbol, candle, isTick);
        if (!filterCheck.ok) {
            this.logEvaluation({
                level: 'debug', nowMs, ltp: Number(candle?.close || 0), rule, legKey,
                symbol: contract?.symbol || contractSymbol, candle, candleColor: color,
                decision: 'ENTRY_FILTER_BLOCKED', reason: JSON.stringify(filterCheck.values)
            });
            return;
        }

        await this.dispatchEntry(rule, candle, {
            legKey,
            optionType,
            preResolvedContract: contract,
            nowMs,
            timing
        });
    }

    // ---------------------------------------------------------------- schedule clock

    async refreshScheduleStates(now = new Date()) {
        if (this.stopAll || this.clockRunning) return;
        this.clockRunning = true;
        try {
            this.resetDayIfNeeded(now);
            const rules = this.ruleStore ? await this.ruleStore.list() : [];
            const nowMinutes = this.istMinutes(now);
            const nowMs = now.getTime();
            let changed = false;

            const up = this.universalProfitSettings();
            if (up.mode === 'PERCENT' && up.value > 0 && !this.dayCapital) void this.refreshDayCapital(nowMs);
            if (!this.universalHit && this.checkUniversalReached(nowMs)) changed = true;
            if (this.universalHit) await this.enforceUniversalProfit(nowMs);

            // Retry any failed exit orders every 1s
            for (const [legKey, retry] of Array.from(this.pendingExitRetries.entries())) {
                if (nowMs < retry.nextRetryAt) continue;
                const entry = this.activeEntries.get(legKey);
                if (!entry) {
                    this.pendingExitRetries.delete(legKey);
                    continue;
                }
                const rule = rules.find((r) => r.id === entry.ruleId) || null;
                await this.dispatchExit(rule, legKey, retry.reason, {
                    ltp: this.latestLtp(entry.symbol) || entry.initialPoint,
                    nowMs
                });
                changed = true;
            }

            for (const rule of rules) {
                const { start, noEntry, squareOff } = this.getScheduleMinutes(rule);
                for (const legKey of this.getLegKeys(rule)) {
                    const entry = this.activeEntries.get(legKey);
                    if (entry && nowMinutes >= squareOff) {
                        await this.dispatchExit(rule, legKey, HA_HOLD_EXIT_REASONS.SQUARE_OFF_TIME, {
                            ltp: this.latestLtp(entry.symbol) || entry.initialPoint,
                            nowMs
                        });
                        changed = true;
                        continue;
                    }
                    if (!this.isRuleActive(rule) || this.inFlightRules.has(legKey)) continue;
                    if (this.isEntriesPaused()) {
                        if (this.ruleStates.get(legKey) !== 'PAUSED') {
                            this.ruleStates.set(legKey, 'PAUSED');
                            changed = true;
                        }
                        continue;
                    }
                    const current = this.ruleStates.get(legKey) || 'WAITING_FOR_START_TIME';
                    if (SCHEDULE_LOCKED_STATES.has(current)) continue;
                    let next = current;
                    if (nowMinutes >= squareOff) next = 'SQUARED_OFF';
                    else if (nowMinutes < start) next = 'WAITING_FOR_START_TIME';
                    else if (nowMinutes >= noEntry) next = 'NO_NEW_ENTRIES';
                    else if (current === 'WAITING_FOR_START_TIME' || current === 'NO_NEW_ENTRIES') next = 'SCANNING_GREEN_ENTRY';
                    if (next !== current) {
                        this.ruleStates.set(legKey, next);
                        changed = true;
                    }
                }
                this.syncAggregateRuleState(rule);
            }
            if (changed) this.emitStatus();
        } finally {
            this.clockRunning = false;
        }
    }

    startScheduleClock(intervalMs = 1_000) {
        this.stopScheduleClock();
        this.scheduleClock = setInterval(() => {
            void this.refreshScheduleStates(new Date());
        }, intervalMs);
        this.scheduleClock.unref?.();
    }

    stopScheduleClock() {
        if (this.scheduleClock) clearInterval(this.scheduleClock);
        this.scheduleClock = null;
    }

    // ---------------------------------------------------------------- status & WS broadcast

    getStatus() {
        const rules = this.ruleStore ? this.ruleStore.rules : [];
        const legContracts = {};
        const spotInstruments = {};
        const entriesToday = {};
        const warningsByRule = {};
        for (const rule of rules) {
            const w = getHaHoldWarnings(rule);
            if (w.length) warningsByRule[rule.id] = w;
            if (rule.strikeSelection?.enabled) {
                const spot = this.getSpotInstrumentForUnderlying(rule.strikeSelection.underlying);
                if (spot?.symbol) {
                    spotInstruments[rule.id] = { symbol: spot.symbol, token: spot.token ? String(spot.token) : '', exchange: spot.exchange || 'NSE' };
                }
            }
            const mem = this.resolvedLegContracts.get(rule.id);
            if (mem?.CE || mem?.PE) legContracts[rule.id] = { CE: mem.CE || null, PE: mem.PE || null };
            else if (rule.resolvedContracts) legContracts[rule.id] = rule.resolvedContracts;
            for (const key of this.getLegKeys(rule)) {
                const count = this.entriesToday.get(key) || 0;
                if (count > 0) entriesToday[key] = count;
            }
        }
        const masterEnabled = this.isMasterEnabled();
        const entriesPaused = this.isEntriesPaused();
        const activeRuleCount = masterEnabled && !entriesPaused ? rules.filter((r) => r.enabled).length : 0;
        const up = this.universalProfitSettings();
        const pnlStats = this.dayPnlBreakdown();
        return {
            ok: true,
            strategyId: this.strategyId,
            enabled: masterEnabled,
            masterEnabled,
            entriesPaused,
            pauseReason: this.ruleStore?.pauseReason || null,
            activeRuleCount,
            stopAll: this.stopAll,
            ruleStates: Object.fromEntries(this.ruleStates.entries()),
            legContracts,
            spotInstruments,
            entriesToday,
            tradeLog: this.tradeLog.slice(-100),
            alerts: this.alerts.slice(0, 30),
            warningsByRule,
            activeEntries: Object.fromEntries(this.activeEntries.entries()),
            pendingExitRetries: Object.fromEntries(this.pendingExitRetries.entries()),
            universalProfit: {
                mode: up.mode,
                value: up.value,
                targetRupees: this.universalProfitTarget(),
                capital: this.dayCapital?.day === this.dayKey ? this.dayCapital.value : null,
                dayPnl: pnlStats.netDayPnl,
                grossDayPnl: pnlStats.grossDayPnl,
                chargesPaid: pnlStats.totalCharges,
                netDayPnl: pnlStats.netDayPnl,
                realizedPnl: this.realizedPnlToday,
                reached: this.universalHit,
                hit: this.universalHit
            },
            chargeRates: this.getChargeRates(),
            settings: this.getStrategySettings(),
            rules,
            risk: this.riskService?.getStatus?.() || null
        };
    }

    emitStatus(lastEvent = null, riskReason = null) {
        const now = Date.now();
        if (!lastEvent && !riskReason && now - this.lastStatusBroadcast < this.statusThrottleMs) return;
        this.lastStatusBroadcast = now;
        const status = this.getStatus();
        this.emit('haHold:status', {
            ...status,
            ...(lastEvent ? { lastEvent } : {}),
            ...(riskReason ? { riskReason } : {})
        });
    }
}
