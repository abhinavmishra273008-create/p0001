import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { env } from '../config.js';
import { EventEmitter } from 'node:events';
import {
    evaluateIndicatorCondition,
    evaluateIndicatorState,
    IndicatorTracker,
    indicatorReading,
    indicatorSpec,
    sameReading,
    VOLUME_INDICATORS
} from './indicatorEvaluator.js';
import { heikinAshiBars, priceChartBars } from '../../../shared/indicators/chartTypes.js';
import { candleDirection, isNoWickBar } from '../../../shared/indicators/candleColor.js';
import { calculateRoundTripPnl, normalizeChargeRates } from '../../../shared/charges.js';
import { isDebugEnabled, logDebug, logInfo, logWarn } from '../logger.js';
import {
    resolveOptionContract,
    resolveOptionContractByDelta,
    resolveOptionContractByStrike
} from '../services/optionStrikeService.js';

// States the clock-only schedule step must never overwrite.
const SCHEDULE_LOCKED_STATES = new Set(['IN_POSITION', 'ENTERING', 'EXITING', 'RISK_LOCKED', 'DISABLED', 'PAUSED', 'MAX_TRADES_DONE']);
// States that mean the leg holds (or is changing) a position.
const POSITION_STATES = new Set(['IN_POSITION', 'ENTERING', 'EXITING']);
// States a risk halt replaces: the ones that could still lead to a new entry.
const LOCKABLE_STATES = new Set(['WAITING_FOR_START_TIME', 'SCANNING_GREEN_ENTRY', 'NO_NEW_ENTRIES']);

// Indicator state + candle colour on the same bar, read live on every tick and on the close.
export const CONFIRM_MODE = 'INDICATOR_CANDLE_CONFIRM';
const CANDLE_ENTRY_MODES = new Set(['CANDLE_GREEN_TICK', 'CANDLE_GREEN_CLOSE', 'NOWICK_GREEN_TICK', 'INDICATOR', CONFIRM_MODE]);
const CANDLE_EXIT_MODES = new Set(['CANDLE_RED_TICK_START', 'CANDLE_RED_CLOSE', 'NOWICK_RED_TICK', 'INDICATOR', CONFIRM_MODE]);
// Per-rule, per-tick evaluation budget for INDICATOR_CANDLE_CONFIRM (logged when exceeded).
const CONFIRM_BUDGET_MS = 5;
// Modes that act only once the candle has closed (a wick can still form while it is live).
const CLOSE_ENTRY_MODES = new Set(['CANDLE_GREEN_CLOSE']);
const CLOSE_EXIT_MODES = new Set(['CANDLE_RED_CLOSE']);

// Live automated orders must be LIMIT. A limit at exactly the last price can sit unfilled
// when price moves (the moment an exit matters most), so it is priced through the market by
// this much: the exchange still fills at the best available price, never worse than this.
export const LIVE_LIMIT_PROTECTION = 0.01;
export function marketableLimitPrice(price, side, tick = 0.05, options = null) {
    const p = Number(price);
    if (!(p > 0)) return p;
    const buy = String(side).toUpperCase() === 'BUY';
    const optPct = Number(options?.maxSlippagePct);
    const pctFraction = Number.isFinite(optPct) && optPct > 0 ? optPct / 100 : LIVE_LIMIT_PROTECTION;
    let delta = p * pctFraction;
    const optPts = Number(options?.maxSlippagePts);
    if (Number.isFinite(optPts) && optPts > 0) {
        delta = Math.min(delta, optPts);
    }
    const raw = buy ? p + delta : p - delta;
    const steps = buy ? Math.ceil(raw / tick - 1e-9) : Math.floor(raw / tick + 1e-9);
    return Number(Math.max(tick, steps * tick).toFixed(2));
}

// Bullish <-> bearish twin of every indicator condition, used to mirror a rule for the PE side.
const CONDITION_PAIRS = [
    ['SMA_CROSS_UP', 'SMA_CROSS_DOWN'], ['EMA_CROSS_UP', 'EMA_CROSS_DOWN'], ['SUPERTREND_BUY', 'SUPERTREND_SELL'],
    ['RSI_OVERSOLD_CROSS_UP', 'RSI_OVERBOUGHT_CROSS_DOWN'], ['MACD_CROSS_UP', 'MACD_CROSS_DOWN'],
    ['HMA_CROSS_UP', 'HMA_CROSS_DOWN'], ['TEMA_CROSS_UP', 'TEMA_CROSS_DOWN'], ['OBV_CROSS_UP', 'OBV_CROSS_DOWN'],
    ['STOCHRSI_K_CROSS_UP', 'STOCHRSI_K_CROSS_DOWN'], ['STOCHRSI_OVERSOLD_CROSS_UP', 'STOCHRSI_OVERBOUGHT_CROSS_DOWN'],
    ['PSAR_BUY', 'PSAR_SELL'], ['BB_LOWER_CROSS_UP', 'BB_UPPER_CROSS_DOWN'], ['BB_MIDDLE_CROSS_UP', 'BB_MIDDLE_CROSS_DOWN'],
    ['BB_UPPER_BREAKOUT', 'BB_LOWER_BREAKDOWN'], ['VWAP_CROSS_UP', 'VWAP_CROSS_DOWN'],
    ['ICHIMOKU_TK_CROSS_UP', 'ICHIMOKU_TK_CROSS_DOWN'], ['ICHIMOKU_CLOUD_BREAKOUT', 'ICHIMOKU_CLOUD_BREAKDOWN'],
    ['STOCH_K_CROSS_UP', 'STOCH_K_CROSS_DOWN'], ['STOCH_OVERSOLD_CROSS_UP', 'STOCH_OVERBOUGHT_CROSS_DOWN']
];
const CONDITION_MIRROR = new Map(CONDITION_PAIRS.flatMap(([up, down]) => [[up, down], [down, up]]));
export function mirrorIndicatorCondition(condition) {
    const key = String(condition || '').toUpperCase();
    return CONDITION_MIRROR.get(key) || key;
}
// Rules that ignore candles still need one event stream to react to price
// changes; the one-minute stream fires on every price change.
const TICK_CARRIER_INTERVAL = 'ONE_MINUTE';

// Past candles the signal series should hold before its indicators match the chart's
// (EMA / RSI / Supertrend need a long run-in), and how often a failed load is retried.
const HISTORY_MIN_BARS = 200;
const HISTORY_RETRY_MS = 30_000;

/** Wait for `promise`, but never longer than `ms` (a slow broker must not hold a candle close). */
function waitAtMost(promise, ms) {
    let timer;
    return Promise.race([
        Promise.resolve(promise).catch(() => {}),
        new Promise((resolve) => { timer = setTimeout(resolve, ms); timer.unref?.(); })
    ]).finally(() => clearTimeout(timer));
}

/** IST wall-clock time with milliseconds, e.g. 10:15:23.456. */
function istClockMs(ms) {
    return new Date(Number(ms) + 19_800_000).toISOString().slice(11, 23);
}

const fmtNum = (v) => (v == null || !Number.isFinite(Number(v)) ? '-' : String(Number(Number(v).toFixed(4))));

/** One log line for an INDICATOR_CANDLE_CONFIRM decision: what it saw and why. */
export function confirmLogLine(event) {
    const t = event.trigger || {};
    const bar = t.bar || event.candle || {};
    const ind = t.indicator || {};
    const reading = ind.trend != null
        ? `trend ${ind.trend > 0 ? 'up' : 'down'}${ind.line != null ? ` line ${fmtNum(ind.line)}` : ''}`
        : ind.cloud !== undefined
            ? (ind.cloud ? `cloud ${fmtNum(ind.cloud.bottom)}-${fmtNum(ind.cloud.top)}` : 'no cloud yet')
            : `value ${fmtNum(ind.value)} vs ${fmtNum(ind.ref)}`;
    return [
        `${istClockMs(event.at)} IST`,
        `${event.action} ${event.legKey} ${event.symbol || ''}`.trim(),
        `price ${fmtNum(bar.close)}`,
        `candle O${fmtNum(bar.open)} H${fmtNum(bar.high)} L${fmtNum(bar.low)} C${fmtNum(bar.close)} ${t.colour || '?'}`,
        `${ind.name || '?'} ${ind.state || '?'} (${reading})`,
        t.side === 'EXIT' ? `exitLogic ${t.exitLogic}` : null,
        `-> ${event.reason}${event.result ? ` ${event.result}` : ''}`
    ].filter(Boolean).join(' | ');
}

/** Real time from the start of handling an event to now (the order call), in ms. */
function processingMs(eventMeta) {
    return eventMeta?.startedPerf != null ? Number((performance.now() - eventMeta.startedPerf).toFixed(2)) : null;
}

function istDayKey(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(date);
    const get = (type) => parts.find((part) => part.type === type)?.value;
    return `${get('year')}-${get('month')}-${get('day')}`;
}

export class CentralSignalManager extends EventEmitter {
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
        strategyId = 'algo1',
        allowSameContractAcrossStrategies = () => false,
        timelineTracker = null
    }) {
        super();
        this.strategyId = String(strategyId || 'algo1');
        this.timelineTracker = timelineTracker || null;
        this.allowSameContractAcrossStrategies = typeof allowSameContractAcrossStrategies === 'function'
            ? allowSameContractAcrossStrategies
            : () => Boolean(allowSameContractAcrossStrategies);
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
        this.stopAll = false;
        this.startupSynced = true;
        this.executions = new Map();
        this.ruleStates = new Map();
        this.inFlightRules = new Set();
        // Candle-close checks that arrived while that leg had an order in flight; run on release.
        this.deferredCloseChecks = new Map();
        this.lastExitedCandleTime = new Map();
        // legKey -> arrival time of the tick its last exit happened on (no entry on that tick).
        this.exitTickAt = new Map();
        this.lastFilterBlock = new Map();
        // `${legKey}:ENTRY|EXIT` -> candle time of the indicator cross already traded, so one
        // cross on one candle is one trade (live-candle crosses stay true on later ticks).
        this.consumedCross = new Map();
        // legKey -> last SKIP decision key, so a skip is reported once per candle, not per tick.
        this.lastSkipDecision = new Map();
        // INDICATOR_CANDLE_CONFIRM: incremental indicator state per series and settings, and
        // how long each evaluation took (target under CONFIRM_BUDGET_MS per rule per tick).
        this.confirmTrackers = new Map();
        this.confirmStats = { evals: 0, totalMs: 0, maxMs: 0, overBudget: 0, rebuilds: 0, mismatches: 0, recent: [] };
        this.confirmWarned = new Set();
        this.pendingConfirmChecks = [];
        // `${symbol}:${timeframe}` -> { at, day, ok, promise }: past-candle loads for signal series.
        this.historyWarmState = new Map();
        this.lastExitAt = new Map();
        this.entriesToday = new Map();
        // Today's automated entries/exits, used to mark trades on the automation chart.
        this.tradeLog = [];
        this.tradeLogWriteQueue = Promise.resolve();
        this.activeEntries = new Map();
        this.uncertainEntries = new Map(); // legKey -> { symbol, intentId, at } (must check broker before retrying!)
        this.resolvedLegContracts = new Map();
        this.subscribedLegContracts = new Set();
        this.spotInstrumentCache = new Map();
        this.spotInstrumentCacheSource = null;
        this.scheduleClock = null;
        this.clockRunning = false;
        this.dayKey = istDayKey();
        this.fingerprintTtlMs = 3000;
        this.lastStatusBroadcast = 0;
        this.statusThrottleMs = 500;
    }

    /** Change a leg's state and report the transition (with why) for logs and replays. */
    setLegState(legKey, state, reason = '') {
        const from = this.ruleStates.get(legKey);
        this.ruleStates.set(legKey, state);
        if (from !== state) {
            this.emit('algo:transition', { at: Date.now(), legKey, from: from ?? null, to: state, reason: reason || 'UNSPECIFIED' });
        }
    }

    /** Report an entry / exit / skip decision with the candle and values it was based on. */
    emitDecision(decision) {
        const event = { at: Date.now(), ...decision };
        this.emit('algo:decision', event);
        if (process.env.NODE_ENV !== 'test') {
            if (event.trigger?.mode === CONFIRM_MODE && (event.action === 'ENTRY' || event.action === 'EXIT')) {
                logInfo(`ALGO ${confirmLogLine(event)}`, { latencyMs: event.latencyMs, processingMs: event.processingMs, evalMs: event.trigger.evalMs });
            } else if (event.action === 'ENTRY' || event.action === 'EXIT') {
                logInfo(`ALGO ${event.action} ${event.legKey} ${event.symbol || ''}`, {
                    reason: event.reason, result: event.result, latencyMs: event.latencyMs, candleTime: event.candle?.time ?? null
                });
            } else if (event.reason === 'HISTORY_NOT_LOADED') {
                logWarn(`ALGO entry skipped: past candles not loaded yet for ${event.symbol || event.legKey}`, { legKey: event.legKey });
            }
        }
        return event;
    }

    /** A SKIP is reported once per leg, reason and candle (ticks would repeat it many times). */
    emitSkipOnce(decision) {
        const key = `${decision.reason}:${decision.candle?.time ?? ''}`;
        if (this.lastSkipDecision.get(decision.legKey) === key) return;
        this.lastSkipDecision.set(decision.legKey, key);
        this.emitDecision({ action: 'SKIP', ...decision });
    }

    setStopAll(value) {
        this.stopAll = Boolean(value);
        this.emitStatus();
        return this.stopAll;
    }

    // ---------------------------------------------------------------- rule mode helpers

    isMasterEnabled() {
        return this.ruleStore ? this.ruleStore.masterEnabled !== false : true;
    }

    /** A rule trades only while the master switch AND its own switch are on. */
    isRuleActive(rule) {
        return Boolean(rule?.enabled) && this.isMasterEnabled();
    }

    isImmediateEntry(rule) {
        return !CANDLE_ENTRY_MODES.has(rule?.entryTrigger?.mode);
    }

    usesCandleEntry(rule) {
        return CANDLE_ENTRY_MODES.has(rule?.entryTrigger?.mode);
    }

    usesCandleExit(rule) {
        return CANDLE_EXIT_MODES.has(rule?.exitTrigger?.mode);
    }

    usesCandles(rule) {
        return this.usesCandleEntry(rule) || this.usesCandleExit(rule);
    }

    hasEntryFilters(rule) {
        return (Array.isArray(rule?.entryFilters) ? rule.entryFilters : []).some((f) => f?.indicator && f.enabled !== false);
    }

    /** Indicators, filters and brick / Heikin charts read many past bars, not just the current one. */
    needsMultiBarHistory(rule) {
        return rule?.entryTrigger?.mode === 'INDICATOR'
            || rule?.exitTrigger?.mode === 'INDICATOR'
            || rule?.entryTrigger?.mode === CONFIRM_MODE
            || rule?.exitTrigger?.mode === CONFIRM_MODE
            || this.hasEntryFilters(rule)
            || ['heikin', 'renko', 'linebreak', 'pnf'].includes(rule?.chartType);
    }

    /**
     * Make sure the signal series for this symbol / timeframe holds the same past candles
     * the chart shows (broker history + live bars). Without it the indicators are computed
     * on only the bars built since the server started, so their values differ from the
     * chart and crossovers the chart shows are never seen. A failed load (e.g. before the
     * broker login) is retried every HISTORY_RETRY_MS instead of never again. A complete load
     * counts for the whole day even when short (a new contract has few bars): it is not
     * refetched on every close. Candle events never wait on this; see historyReady().
     */
    async ensureSignalHistory(instrument, timeframe, { allowBroker = true, waitMs = 5_000 } = {}) {
        if (!instrument?.symbol || !timeframe || !this.historicalCandleService?.getCandles) return;
        const key = `${instrument.symbol}:${timeframe}`;
        const day = istDayKey();
        const state = this.historyWarmState.get(key);
        if (state?.ok && state.day === day) return;
        if (state?.promise) {
            await waitAtMost(state.promise, waitMs);
            return;
        }
        if (state && state.day === day && Date.now() - state.at < HISTORY_RETRY_MS) return;

        const promise = (async () => {
            let ok = false;
            try {
                const res = await this.historicalCandleService.getCandles({
                    exchange: instrument.exchange,
                    symbol: instrument.symbol,
                    symboltoken: instrument.token,
                    interval: timeframe,
                    allowBroker
                });
                const bars = Array.isArray(res) ? res : res?.candles;
                if (Array.isArray(bars) && bars.length > 0) {
                    this.candleAggregator?.seedFromHistory?.(instrument.symbol, timeframe, bars);
                    // Fresh broker / disk history is complete even when short (a new contract).
                    ok = Array.isArray(res) || res?.stale !== true || bars.length >= HISTORY_MIN_BARS;
                }
            } catch {
                // Retried after HISTORY_RETRY_MS; live ticks keep building bars meanwhile.
            }
            this.historyWarmState.set(key, { at: Date.now(), day, ok });
        })();
        this.historyWarmState.set(key, { at: Date.now(), day, ok: false, promise });
        await waitAtMost(promise, waitMs);
    }

    /** Past candles for this symbol / timeframe were loaded today (always true without a history service). */
    historyReady(symbol, timeframe) {
        if (!this.historicalCandleService?.getCandles) return true;
        const state = this.historyWarmState.get(`${symbol}:${timeframe}`);
        return Boolean(state?.ok && state.day === this.dayKey);
    }

    /** Entry decisions that read many past bars (indicator entry, filters, brick / Heikin charts). */
    entryNeedsHistory(rule) {
        return rule?.entryTrigger?.mode === 'INDICATOR'
            || rule?.entryTrigger?.mode === CONFIRM_MODE
            || this.hasEntryFilters(rule)
            || ['heikin', 'renko', 'linebreak', 'pnf'].includes(rule?.chartType);
    }

    /** Symbol whose candles a rule's signal (and filters) are computed on. */
    signalSymbolFor(rule, candle = null, symbolOverride = null) {
        return symbolOverride || this.getSignalSourceInstrument(rule)?.symbol || rule?.tradingsymbol || candle?.symbol || '';
    }

    /** The bar a decision was made on, for logs and replays. */
    decisionCandle(candle) {
        if (!candle) return null;
        const pick = ({ time, open, high, low, close, volume }) => ({ time, open, high, low, close, volume: volume ?? 0 });
        return pick(candle);
    }

    /** Re-entry delay after an exit: the rule's setting, else 0 for candle rules and 30 s for start-time rules. */
    reentryDelayMs(rule) {
        const raw = rule?.reentryDelaySec;
        const explicit = raw === null || raw === undefined || raw === '' ? NaN : Number(raw);
        const sec = Number.isFinite(explicit) ? explicit : (this.isImmediateEntry(rule) ? 30 : 0);
        return Math.max(0, sec) * 1000;
    }

    /**
     * Why this leg may not enter now, or null. MAX_ENTRIES: daily limit; REENTRY_DELAY: the
     * rule's delay since the last exit; SAME_CANDLE: the last exit was on this signal candle and
     * allowSameCandleReentry is off; CROSS_ALREADY_TRADED: this indicator cross on this candle
     * already made a trade (with "use live candle" it stays true on later ticks).
     */
    reentryBlockReason(rule, legKey, candleTime = null, nowMs = Date.now()) {
        if (this.maxEntriesReached(rule, legKey)) return 'MAX_ENTRIES';
        const last = this.lastExitAt.get(legKey);
        const delayMs = this.reentryDelayMs(rule);
        if (last && delayMs > 0 && nowMs - last < delayMs) return 'REENTRY_DELAY';
        if (candleTime != null && this.usesCandleEntry(rule)) {
            if (!rule?.allowSameCandleReentry && this.lastExitedCandleTime.get(legKey) === candleTime) return 'SAME_CANDLE';
            if (rule?.entryTrigger?.mode === 'INDICATOR' && this.consumedCross.get(`${legKey}:ENTRY`) === candleTime) return 'CROSS_ALREADY_TRADED';
        }
        return null;
    }

    /** Symbol reference (exchange + token) for a candle event's symbol. */
    instrumentForSymbol(symbol, rules = []) {
        const wanted = String(symbol || '').trim().toUpperCase();
        if (!wanted) return null;
        for (const rule of rules) {
            const inst = this.getSignalSourceInstrument(rule);
            if (inst?.token && String(inst.symbol || '').trim().toUpperCase() === wanted) return inst;
        }
        const found = this.instrumentService?.getBySymbol?.(symbol);
        return found?.token ? found : null;
    }

    /** Candle intervals any saved rule listens to (events of other intervals change nothing). */
    signalIntervalsInUse() {
        const out = new Set([TICK_CARRIER_INTERVAL]);
        for (const rule of this.ruleStore?.rules || []) out.add(this.signalInterval(rule));
        return out;
    }

    /** The candle stream a rule listens to. Time-independent rules use the tick carrier only. */
    signalInterval(rule) {
        return this.usesCandles(rule) ? rule.timeframe : TICK_CARRIER_INTERVAL;
    }

    getScheduleMinutes(rule) {
        return {
            start: this.parseTime(rule?.schedule?.startTime, 9 * 60 + 20),
            noEntry: this.parseTime(rule?.schedule?.noNewEntryAfter, 14 * 60 + 45),
            squareOff: this.parseTime(rule?.schedule?.squareOffTime, 15 * 60 + 15)
        };
    }

    maxEntriesReached(rule, legKey) {
        const max = Math.max(0, Number(rule?.maxEntriesPerDay) || 0);
        return max > 0 && (this.entriesToday.get(legKey) || 0) >= max;
    }

    canEnterNow(rule, legKey, nowMs = Date.now()) {
        return this.reentryBlockReason(rule, legKey, null, nowMs) === null;
    }

    /** State for a leg that is not holding a position. */
    initialLegState(rule, legKey = rule?.id) {
        if (!this.isRuleActive(rule)) return 'DISABLED';
        if (this.isEntriesPaused()) return 'PAUSED';
        if (this.riskService?.canTrade?.() === false) return 'RISK_LOCKED';
        if (this.maxEntriesReached(rule, legKey)) return 'MAX_TRADES_DONE';
        return 'WAITING_FOR_START_TIME';
    }

    /** State for a leg right after its position closed. */
    postExitState(rule, legKey, reason = '') {
        const why = String(reason || '');
        if (why === 'SQUARE_OFF_TIME') return 'SQUARED_OFF';
        if (this.isEntriesPaused()) return 'PAUSED';
        if (why.includes('RISK') || this.riskService?.canTrade?.() === false) return 'RISK_LOCKED';
        if (!this.isRuleActive(rule)) return 'DISABLED';
        if (this.maxEntriesReached(rule, legKey)) return 'MAX_TRADES_DONE';
        return 'SCANNING_GREEN_ENTRY';
    }

    isEntriesPaused() {
        return Boolean(this.ruleStore?.entriesPaused);
    }

    async pauseEntries(reason = 'MANUAL_EXIT_ALL') {
        if (this.ruleStore?.setEntriesPaused) {
            await this.ruleStore.setEntriesPaused(true, reason);
        }
        for (const rule of this.ruleStore?.rules || []) {
            for (const key of this.getLegKeys(rule)) {
                if (!this.activeEntries.has(key) && !POSITION_STATES.has(this.ruleStates.get(key))) {
                    this.setLegState(key, 'PAUSED', `PAUSED:${reason}`);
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
            this.resetLegStatesForRule(rule);
            if (this.isRuleActive(rule)) void this.prepareRuleData(rule);
        }
        this.emitStatus({ type: 'RESUMED' });
        return this.getStatus();
    }

    tradeLogFilePath() {
        if (!this.ruleStore?.filePath) return null;
        return path.join(path.dirname(this.ruleStore.filePath), 'algo-trades.json');
    }

    async loadPersistedTradeLog() {
        const filePath = this.tradeLogFilePath();
        if (!filePath) return;
        try {
            const raw = await readFile(filePath, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed?.dayKey !== this.dayKey) return;
            if (Array.isArray(parsed.tradeLog)) {
                this.tradeLog = parsed.tradeLog.slice(-500);
            }
            if (parsed.lastExitedCandleTime && typeof parsed.lastExitedCandleTime === 'object') {
                this.lastExitedCandleTime = new Map(Object.entries(parsed.lastExitedCandleTime).map(([k, v]) => [k, Number(v)]));
            }
            if (parsed.lastExitAt && typeof parsed.lastExitAt === 'object') {
                this.lastExitAt = new Map(Object.entries(parsed.lastExitAt).map(([k, v]) => [k, Number(v)]));
            }
            // Restore ONLY trades that match an actual open position; reconcile stale ones with SELL + UNKNOWN + alert.
            let reconciled = false;
            if (parsed.activeEntries && typeof parsed.activeEntries === 'object') {
                for (const [legKey, entry] of Object.entries(parsed.activeEntries)) {
                    if (!entry?.symbol) continue;
                    const symUpper = String(entry.symbol).toUpperCase();
                    const openPos = this.riskService?.positions?.get(symUpper) || null;
                    const matchesOpen = this.riskService
                        ? Boolean(openPos && Number(openPos.quantity || 0) > 0 && this.riskService.getStrategyQuantity(symUpper, this.strategyId) > 0)
                        : true;
                    if (matchesOpen) {
                        this.activeEntries.set(legKey, { ...entry, tradeId: entry.tradeId || `A1-${crypto.randomUUID().slice(0, 12)}` });
                    } else {
                        reconciled = true;
                        const nowMs = Date.now();
                        this.recordTrade({
                            tradeId: entry.tradeId || `A1-${crypto.randomUUID().slice(0, 12)}`,
                            ruleId: entry.ruleId || legKey.split(':')[0],
                            legKey,
                            symbol: symUpper,
                            side: entry.side === 'SELL' ? 'BUY' : 'SELL',
                            price: null,
                            fillPrice: 'UNKNOWN',
                            quantity: entry.quantity,
                            reason: 'CLOSED_DURING_DOWNTIME',
                            exitReason: 'CLOSED_DURING_DOWNTIME',
                            candleTime: Math.floor(nowMs / 60_000) * 60,
                            triggerAt: nowMs,
                            fillAt: nowMs
                        });
                        logInfo(`ALGO1 ALERT [RESTART_STALE_TRADE_RECONCILED]: ${symUpper} had no open position on restart; logged SELL as UNKNOWN`, { legKey, symbol: symUpper, tradeId: entry.tradeId || null });
                        this.riskService?.record?.('RESTART_STALE_TRADE_RECONCILED', `Algo 1 trade ${entry.tradeId || legKey} (${symUpper}) had no open position on restart; logged SELL as UNKNOWN`, { legKey, symbol: symUpper });
                    }
                }
            }
            if (reconciled) this.persistTradeLog();
        } catch {
            // No saved trade log for today yet
        }
    }

    persistTradeLog() {
        const filePath = this.tradeLogFilePath();
        if (!filePath) return;
        const snapshot = {
            dayKey: this.dayKey,
            tradeLog: this.tradeLog.slice(-500),
            activeEntries: Object.fromEntries(this.activeEntries.entries()),
            lastExitedCandleTime: Object.fromEntries(this.lastExitedCandleTime.entries()),
            lastExitAt: Object.fromEntries(this.lastExitAt.entries())
        };
        this.tradeLogWriteQueue = this.tradeLogWriteQueue
            .catch(() => {})
            .then(async () => {
                await mkdir(path.dirname(filePath), { recursive: true });
                await writeFile(filePath, JSON.stringify(snapshot));
            })
            .catch(() => {});
    }

    /** Remember an automated entry or exit so the UI can mark Initial & Final on the chart. */
    recordTrade({
        tradeId = null,
        ruleId = null,
        legKey = null,
        symbol,
        side,
        price,
        fillPrice = undefined,
        triggerPrice = null,
        triggerAt = null,
        orderSentAt = null,
        fillAt = null,
        slippage = null,
        quantity = 0,
        reason = '',
        exitReason = null,
        candleTime = null,
        pnl = null,
        grossPnl = null,
        charges = null,
        netPnl = null
    }) {
        if (!symbol) return;
        const nowMs = Date.now();
        const normalizedCandleTime = Number.isFinite(Number(candleTime)) && Number(candleTime) > 0
            ? Number(candleTime)
            : Math.floor(nowMs / 60_000) * 60;
        const rawFill = fillPrice !== undefined ? fillPrice : price;
        const isUnknown = rawFill === 'UNKNOWN' || !(Number(rawFill) > 0);
        const finalFill = isUnknown ? 'UNKNOWN' : Number(rawFill);
        const finalNumPrice = isUnknown ? null : Number(rawFill);
        const trigPx = Number.isFinite(Number(triggerPrice)) && Number(triggerPrice) > 0 ? Number(triggerPrice) : null;
        const computedSlippage = slippage != null
            ? Number(slippage)
            : (!isUnknown && trigPx != null
                ? Math.round((side === 'BUY' ? (finalNumPrice - trigPx) : (trigPx - finalNumPrice)) * 100) / 100
                : null);

        const row = {
            tradeId: tradeId || `A1-${crypto.randomUUID().slice(0, 12)}`,
            strategyId: this.strategyId,
            ruleId: ruleId || (legKey ? String(legKey).split(':')[0] : null),
            legKey,
            symbol: String(symbol).toUpperCase(),
            side,
            quantity: Number(quantity) || 0,
            triggerPrice: trigPx,
            triggerAt: triggerAt ?? nowMs,
            orderSentAt: orderSentAt ?? nowMs,
            fillAt: fillAt ?? nowMs,
            fillPrice: finalFill,
            slippage: computedSlippage,
            price: finalNumPrice,
            ...(pnl != null ? { pnl } : {}),
            ...(grossPnl != null ? { grossPnl } : {}),
            ...(charges != null ? { charges } : {}),
            ...(netPnl != null ? { netPnl } : {}),
            reason,
            exitReason: side === 'SELL' ? (exitReason || reason || 'EXIT') : null,
            candleTime: normalizedCandleTime,
            time: fillAt ?? nowMs
        };
        this.tradeLog.push(row);
        if (this.tradeLog.length > 500) this.tradeLog.splice(0, this.tradeLog.length - 500);
        this.persistTradeLog();
        this.emit('trade:recorded', row);
    }

    /** Record the exit of an open leg (if it is open), using the real fill price or UNKNOWN + alert. */
    recordLegExit(legKey, reason, price = 0, candleTime = null, meta = {}) {
        const entry = this.activeEntries.get(legKey);
        if (!entry) return;
        const hasRealFill = Number.isFinite(Number(price)) && Number(price) > 0;
        let grossPnl = null;
        let charges = null;
        let netPnl = null;
        if (!hasRealFill) {
            this.riskService?.record?.('EXIT_FILL_UNKNOWN', `Algo 1 closed ${entry.symbol} (${reason}) without a confirmed fill price; logged SELL as UNKNOWN`, {
                legKey, symbol: entry.symbol, tradeId: entry.tradeId || null, reason
            });
        } else if (Number(entry.entryPrice) > 0 && Number(entry.quantity) > 0) {
            const rates = normalizeChargeRates(
                this.indicatorStore?.getSettings?.('default', 'default')?.settings?.charges
                || this.riskService?.getChargeRates?.()
                || null
            );
            const rt = entry.side === 'SELL'
                ? calculateRoundTripPnl({ buyPrice: Number(price), sellPrice: Number(entry.entryPrice), quantity: Number(entry.quantity), rates })
                : calculateRoundTripPnl({ buyPrice: Number(entry.entryPrice), sellPrice: Number(price), quantity: Number(entry.quantity), rates });
            grossPnl = rt.grossPnl;
            charges = rt.charges;
            netPnl = rt.netPnl;
        }
        this.recordTrade({
            tradeId: entry.tradeId || null,
            ruleId: entry.ruleId || (legKey ? String(legKey).split(':')[0] : null),
            legKey,
            symbol: entry.symbol,
            side: entry.side === 'SELL' ? 'BUY' : 'SELL',
            price: hasRealFill ? Number(price) : null,
            fillPrice: hasRealFill ? Number(price) : 'UNKNOWN',
            triggerPrice: meta.triggerPrice ?? (hasRealFill ? Number(price) : null),
            triggerAt: meta.triggerAt ?? Date.now(),
            orderSentAt: meta.orderSentAt ?? Date.now(),
            fillAt: meta.fillAt ?? Date.now(),
            quantity: entry.quantity,
            pnl: netPnl,
            grossPnl,
            charges,
            netPnl,
            reason: reason || 'EXIT',
            exitReason: reason || 'EXIT',
            candleTime
        });
    }

    /** The leg's position was closed elsewhere (risk exit, manual square-off). */
    markLegFlat(rule, legKey, reason = '', exitPrice = 0, candleTime = null, exitTickAt = Date.now(), meta = {}) {
        // Always persist exitCandleTime (fallback to current IST minute bucket) so same-candle re-entry stays blocked.
        const exitCandleTime = candleTime ?? this.activeSignalCandleTime(rule, legKey) ?? Math.floor(Date.now() / 60_000) * 60;
        this.lastExitedCandleTime.set(legKey, exitCandleTime);
        this.recordLegExit(legKey, reason || 'POSITION_CLOSED', exitPrice, exitCandleTime, meta);
        this.activeEntries.delete(legKey);
        this.lastExitAt.set(legKey, Date.now());
        this.exitTickAt.set(legKey, exitTickAt);
        this.setLegState(legKey, this.postExitState(rule, legKey, reason), `POSITION_CLOSED:${reason || 'ELSEWHERE'}`);
        this.persistTradeLog();
    }

    /** Time of the forming signal candle for a leg (the candle a rule is judging right now). */
    activeSignalCandleTime(rule, legKey) {
        if (!rule || !this.candleAggregator?.getActiveCandle) return null;
        const held = this.activeEntries.get(legKey)?.symbol;
        const symbol = rule.signalSource === 'SPOT' && rule.strikeSelection?.enabled
            ? this.getSignalSourceInstrument(rule)?.symbol
            : (held || this.getSignalSourceInstrument(rule)?.symbol || rule.tradingsymbol);
        if (!symbol) return null;
        return this.candleAggregator.getActiveCandle(symbol, rule.timeframe)?.time ?? null;
    }

    legPositionVanished(legKey, fallbackSymbol = '') {
        if (!this.riskService?.positions) return false;
        const sym = String(this.activeEntries.get(legKey)?.symbol || fallbackSymbol || '').trim().toUpperCase();
        return Boolean(sym) && !this.riskService.positions.has(sym);
    }

    resetLegStatesForRule(rule) {
        for (const key of this.getLegKeys(rule)) {
            this.lastExitedCandleTime.delete(key);
            if (!POSITION_STATES.has(this.ruleStates.get(key))) {
                this.setLegState(key, this.initialLegState(rule, key), 'RULE_RESET');
            }
        }
        this.syncAggregateRuleState(rule);
    }

    async init() {
        if (this.ruleStore) await this.ruleStore.load();
        await this.loadPersistedTradeLog();
        const rules = this.ruleStore ? await this.ruleStore.list() : [];
        for (const rule of rules) {
            for (const key of this.getLegKeys(rule)) {
                if (this.activeEntries.has(key)) {
                    this.setLegState(key, 'IN_POSITION', 'RESTORED');
                } else {
                    this.setLegState(key, this.initialLegState(rule, key), 'INIT');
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
            this.riskService.on('risk:partial_fill', (event) => this.handlePartialFill(event));
            this.riskService.on('risk:order_failed', (event) => this.handleOrderFailed(event));
            this.riskService.on('risk:settings_updated', () => this.emitStatus());
        }
        this.emitStatus();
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
            if (event.isFinal) entry.quantity = filledQty;
            entry.filledQty = filledQty;
            if (Number(event.avgPrice) > 0) {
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
        }
        if (updated) {
            this.persistTradeLog();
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
            this.activeEntries.delete(legKey);
            const idx = this.tradeLog.findIndex((r) => r.side === 'BUY' && (entry.tradeId ? r.tradeId === entry.tradeId : r.legKey === legKey));
            if (idx >= 0) this.tradeLog.splice(idx, 1);
            const prevCount = this.entriesToday.get(legKey) || 0;
            if (prevCount > 0) this.entriesToday.set(legKey, prevCount - 1);
            const rule = rules.find((r) => r.id === entry.ruleId) || null;
            if (rule) {
                this.setLegState(legKey, this.initialLegState(rule, legKey), `ENTRY_FAILED:${event.reason || 'REJECTED'}`);
                this.syncAggregateRuleState(rule);
            }
            changed = true;
        }
        if (changed) {
            this.persistTradeLog();
            this.emitStatus();
        }
    }

    // ---------------------------------------------------------------- instruments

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
        // getSpotInstrument scans the whole scrip master; it is called on every
        // candle event, so cache per underlying until the master is replaced.
        const source = this.instrumentService?.symbols || null;
        if (source !== this.spotInstrumentCacheSource) {
            this.spotInstrumentCache.clear();
            this.spotInstrumentCacheSource = source;
        }
        if (this.spotInstrumentCache.has(key)) return this.spotInstrumentCache.get(key);
        let found = this.instrumentService?.getSpotInstrument?.(key) || null;
        if (!found) {
            const spotNameMap = {
                NIFTY: 'Nifty 50',
                BANKNIFTY: 'Nifty Bank',
                FINNIFTY: 'Nifty Fin Service',
                MIDCPNIFTY: 'NIFTY MID SELECT',
                SENSEX: 'SENSEX'
            };
            const candidate = spotNameMap[key] || key;
            found = this.instrumentService?.getBySymbol?.(candidate) || null;
        }
        if (found) this.spotInstrumentCache.set(key, found);
        return found;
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

    getSpotPrice(underlying = 'NIFTY') {
        const spotInst = this.getSpotInstrumentForUnderlying(underlying);
        const ticks = this.getLatestTicks?.() || {};
        if (spotInst?.symbol && Number(ticks[spotInst.symbol]?.tick?.ltp) > 0) {
            return Number(ticks[spotInst.symbol].tick.ltp);
        }
        return 0;
    }

    /** Display fields the paper broker keeps on orders/positions. */
    orderMeta(instrument) {
        const ref = this.instrumentService?.getBySymbol?.(instrument?.symbol) || instrument || {};
        const sym = String(instrument?.symbol || '').toUpperCase();
        const isOption = ref.instrumentType === 'OPTIDX' || ref.instrumentType === 'OPTSTK';
        return {
            name: ref.name || instrument?.symbol,
            instrumentType: ref.instrumentType || '',
            strikePrice: isOption ? (ref.strike ?? null) : null,
            expiryDate: ref.expiry || null,
            optionType: isOption ? (sym.endsWith('CE') ? 'CE' : sym.endsWith('PE') ? 'PE' : '-') : '-'
        };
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
        if (!expiry) {
            return { ok: false, error: `No option expiries found for ${underlying}` };
        }
        let spotPrice = this.getSpotPrice(underlying);
        if (!(spotPrice > 0) && this.optionChainService?.getOptionChain && sel.mode !== 'EXACT_STRIKE') {
            try {
                const chain = await this.optionChainService.getOptionChain(underlying, expiry, 12);
                // Never trade on estimated option chain spot values!
                if (Number(chain?.spotPrice) > 0 && chain?.spotSource !== 'estimated') {
                    spotPrice = Number(chain.spotPrice);
                }
            } catch {
                // Fall back to existing tick or resolver message
            }
        }

        if (sel.mode === 'DELTA') {
            return resolveOptionContractByDelta({
                instrumentService: this.instrumentService,
                optionChainService: this.optionChainService,
                underlying,
                expiry,
                optionType,
                targetDelta: sel.targetDelta ?? 0.5,
                spotPrice
            });
        }
        if (sel.mode === 'EXACT_STRIKE') {
            return resolveOptionContractByStrike({
                instrumentService: this.instrumentService,
                underlying,
                expiry,
                optionType,
                strikePrice: sel.strikePrice,
                spotPrice
            });
        }
        return resolveOptionContract({
            instrumentService: this.instrumentService,
            underlying,
            expiry,
            optionType,
            selection: sel.moneyness || 'ATM',
            spotPrice
        });
    }

    isDualLegRule(rule) {
        return Boolean(rule?.strikeSelection?.enabled && String(rule.strikeSelection.optionType || '').toUpperCase() === 'BOTH');
    }

    getLegKeys(rule) {
        return this.isDualLegRule(rule) ? [`${rule.id}:CE`, `${rule.id}:PE`] : [rule.id];
    }

    syncAggregateRuleState(rule) {
        if (!this.isDualLegRule(rule)) return;
        const fallback = this.isRuleActive(rule) ? 'WAITING_FOR_START_TIME' : 'DISABLED';
        const ceState = this.ruleStates.get(`${rule.id}:CE`) || fallback;
        const peState = this.ruleStates.get(`${rule.id}:PE`) || fallback;
        const states = [ceState, peState];
        let agg = fallback;
        if (states.includes('IN_POSITION')) agg = 'IN_POSITION';
        else if (states.includes('ENTERING') || states.includes('EXITING')) agg = 'ENTERING';
        else if (states.includes('RISK_LOCKED')) agg = 'RISK_LOCKED';
        else if (states.includes('SCANNING_GREEN_ENTRY')) agg = 'SCANNING_GREEN_ENTRY';
        else if (states.includes('SQUARED_OFF')) agg = 'SQUARED_OFF';
        else if (states.includes('NO_NEW_ENTRIES')) agg = 'NO_NEW_ENTRIES';
        else if (states.every((s) => s === 'MAX_TRADES_DONE')) agg = 'MAX_TRADES_DONE';
        else if (states.every((s) => s === 'DISABLED')) agg = 'DISABLED';
        this.setLegState(rule.id, agg, 'AGGREGATE');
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

    /** Live contract for a single CE or PE strike rule, re-resolved at most every 5s. */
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

    getSignalSourceInstrument(rule) {
        if (rule?.strikeSelection?.enabled && rule?.signalSource === 'SPOT') {
            return this.getSpotInstrumentForUnderlying(rule.strikeSelection.underlying);
        }
        return this.resolveInstrument(rule);
    }

    /**
     * Every instrument automation needs live ticks for: signal and trade
     * instruments of active rules, the underlying spot of strike rules (ATM
     * tracking) and every open automated position. The server keeps these
     * subscribed even when no chart or watchlist row shows them.
     */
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
            push(this.getSignalSourceInstrument(rule));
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
        const signalInst = this.getSignalSourceInstrument(rule);
        if (signalInst) instruments.push(signalInst);

        if (rule?.strikeSelection?.enabled) {
            // ATM tracking needs the underlying's live price for every underlying,
            // not only the indices that happen to sit in the watchlist.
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
            if (tradeInst && tradeInst.symbol !== signalInst?.symbol) instruments.push(tradeInst);
        }

        // Entry filters and brick charts (Renko / Line Break / P&F) need past candles even when
        // the rule itself enters at the start time, or the first checks would have no values.
        const needsHistory = this.usesCandles(rule) || this.hasEntryFilters(rule);
        const needsMultiBarHistory = this.needsMultiBarHistory(rule);
        const seen = new Set();
        for (const instrument of instruments) {
            if (!instrument?.symbol || seen.has(instrument.symbol)) continue;
            seen.add(instrument.symbol);
            try {
                if (typeof this.subscribeSymbol === 'function') {
                    await this.subscribeSymbol(instrument);
                }
            } catch {
                // Best-effort subscription warm-up
            }
            if (!needsHistory) continue;
            // Live ticks still aggregate candles if this fails; candle closes retry it.
            await this.ensureSignalHistory(instrument, rule.timeframe, { allowBroker: needsMultiBarHistory, waitMs: 60_000 });
        }
    }

    // ---------------------------------------------------------------- switches & rules

    async setMasterEnabled(enabled) {
        if (!this.ruleStore) throw new Error('Algo rule store unavailable');
        const nextEnabled = Boolean(enabled);
        if (nextEnabled) {
            const configured = (await this.ruleStore.list())
                .filter((r) => r.tradingsymbol || r.symboltoken || r.strikeSelection?.enabled);
            if (configured.length === 0) {
                throw new Error('Set a trading symbol or option strike selection and save the rule before enabling automation');
            }
            // Turning the master on with every rule switched off would do
            // nothing, so switch the configured rules on as well.
            if (!configured.some((r) => r.enabled)) {
                for (const rule of configured) {
                    await this.ruleStore.saveRule({ ...rule, enabled: true });
                }
            }
        }
        await this.ruleStore.setMasterEnabled(nextEnabled);
        for (const rule of await this.ruleStore.list()) {
            this.resetLegStatesForRule(rule);
            if (this.isRuleActive(rule)) void this.prepareRuleData(rule);
        }
        this.emitStatus();
        return this.getStatus();
    }

    async saveRule(rule) {
        if (!this.ruleStore) throw new Error('Algo rule store unavailable');
        let enriched = { ...rule };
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
            const resolvedStrike = await this.resolveStrikeForRule(enriched);
            if (resolvedStrike?.ok && resolvedStrike.contract) {
                enriched = {
                    ...enriched,
                    tradingsymbol: resolvedStrike.contract.symbol,
                    symboltoken: resolvedStrike.contract.token,
                    exchange: resolvedStrike.contract.exchange,
                    resolvedContracts: { [enriched.strikeSelection.optionType || 'CE']: resolvedStrike.contract },
                    strikeSelection: {
                        ...enriched.strikeSelection,
                        expiry: resolvedStrike.contract.expiry || enriched.strikeSelection.expiry || ''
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
            throw new Error('Trading symbol or option strike selection is required to enable an automation rule');
        }
        const saved = await this.ruleStore.saveRule(enriched);
        if (saved.strikeSelection?.enabled && saved.resolvedContracts) {
            this.resolvedLegContracts.set(saved.id, { ...saved.resolvedContracts, at: Date.now() });
        } else {
            this.resolvedLegContracts.delete(saved.id);
        }
        // The rule may have switched between single and dual leg: drop stale keys.
        const liveKeys = new Set(this.getLegKeys(saved));
        for (const key of [saved.id, `${saved.id}:CE`, `${saved.id}:PE`]) {
            if (!liveKeys.has(key) && !POSITION_STATES.has(this.ruleStates.get(key))) this.ruleStates.delete(key);
        }
        this.resetLegStatesForRule(saved);
        if (this.isRuleActive(saved)) void this.prepareRuleData(saved);
        this.emitStatus();
        return saved;
    }

    async deleteRule(id) {
        const legKeys = [id, `${id}:CE`, `${id}:PE`, `${id}:SPOT`];
        const openLeg = legKeys.find((key) => this.activeEntries.has(key) || this.inFlightRules.has(key));
        if (openLeg) {
            const entry = this.activeEntries.get(openLeg);
            const err = new Error(`Cannot delete Algo 1 rule "${id}" while position ${entry?.symbol || openLeg} is open. Exit the position first.`);
            err.statusCode = 409;
            throw err;
        }
        if (this.ruleStore) await this.ruleStore.deleteRule(id);
        for (const key of legKeys) {
            this.deferredCloseChecks.delete(key);
            this.ruleStates.delete(key);
            this.lastExitedCandleTime.delete(key);
            this.lastExitAt.delete(key);
            this.entriesToday.delete(key);
            this.inFlightRules.delete(key);
        }
        this.resolvedLegContracts.delete(id);
        this.emitStatus();
        return this.getStatus();
    }

    istMinutes(date = new Date()) {
        const parts = new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Asia/Kolkata', hourCycle: 'h23', hour: '2-digit', minute: '2-digit'
        }).formatToParts(date);
        const get = (type) => parts.find((part) => part.type === type)?.value;
        return Number(get('hour')) * 60 + Number(get('minute'));
    }

    parseTime(value, fallback) {
        const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value || ''));
        if (!match) return fallback;
        return Number(match[1]) * 60 + Number(match[2]);
    }

    resetDayIfNeeded(now = new Date()) {
        const currentDay = istDayKey(now);
        if (currentDay === this.dayKey) return;
        this.dayKey = currentDay;
        this.lastExitedCandleTime.clear();
        this.consumedCross.clear();
        this.lastSkipDecision.clear();
        this.confirmTrackers.clear();
        this.confirmWarned.clear();
        this.exitTickAt.clear();
        this.lastExitAt.clear();
        this.entriesToday.clear();
        this.tradeLog = [];
        this.persistTradeLog();
        const rules = this.ruleStore ? this.ruleStore.rules : [];
        for (const rule of rules) {
            for (const key of this.getLegKeys(rule)) {
                const state = this.ruleStates.get(key);
                if (state === 'SQUARED_OFF' || state === 'RISK_LOCKED' || state === 'MAX_TRADES_DONE') {
                    this.setLegState(key, this.initialLegState(rule, key), 'NEW_DAY');
                }
            }
            this.syncAggregateRuleState(rule);
        }
    }

    getStatus() {
        const rules = this.ruleStore ? this.ruleStore.rules : [];
        const legContracts = {};
        const entriesToday = {};
        const spotInstruments = {};
        for (const rule of rules) {
            if (rule.strikeSelection?.enabled) {
                const spot = this.getSpotInstrumentForUnderlying(rule.strikeSelection.underlying);
                if (spot?.symbol) {
                    spotInstruments[rule.id] = { symbol: spot.symbol, token: spot.token ? String(spot.token) : '', exchange: spot.exchange || 'NSE' };
                }
            }
            const mem = this.resolvedLegContracts.get(rule.id);
            if (mem?.CE || mem?.PE) {
                legContracts[rule.id] = { CE: mem.CE || null, PE: mem.PE || null };
            } else if (rule.resolvedContracts) {
                legContracts[rule.id] = rule.resolvedContracts;
            }
            for (const key of this.getLegKeys(rule)) {
                const count = this.entriesToday.get(key) || 0;
                if (count > 0) entriesToday[key] = count;
            }
        }
        const masterEnabled = this.isMasterEnabled();
        const entriesPaused = this.isEntriesPaused();
        const activeRules = entriesPaused ? [] : rules.filter((rule) => this.isRuleActive(rule));
        return {
            stopAll: this.stopAll,
            // `enabled` is the master switch; individual rules carry their own `enabled`.
            enabled: masterEnabled,
            masterEnabled,
            entriesPaused,
            pauseReason: this.ruleStore?.pauseReason || null,
            activeRuleCount: activeRules.length,
            activeRule: activeRules[0]?.id || null,
            ruleStates: Object.fromEntries(this.ruleStates.entries()),
            legContracts,
            spotInstruments,
            entriesToday,
            tradeLog: this.tradeLog.slice(-200),
            activeEntries: Object.fromEntries(Array.from(this.activeEntries.entries()).map(([key, entry]) => [key, {
                symbol: entry.symbol,
                token: entry.token ? String(entry.token) : '',
                exchange: entry.exchange || '',
                quantity: entry.quantity,
                entryPrice: entry.entryPrice,
                enteredAt: entry.enteredAt || null
            }])),
            recentExecutions: Array.from(this.executions.values()).slice(-100).reverse(),
            rules,
            risk: this.riskService?.getStatus?.() || null
        };
    }

    emitStatus(lastSignal = null, riskBlockReason = null) {
        this.lastStatusBroadcast = Date.now();
        const status = this.getStatus();
        this.emit('algo:status', {
            type: 'algo:status',
            state: status.activeRule ? (status.ruleStates[status.activeRule] || 'DISABLED') : 'DISABLED',
            activeRule: status.activeRule,
            activeRuleCount: status.activeRuleCount,
            enabled: status.enabled,
            masterEnabled: status.masterEnabled,
            entriesPaused: status.entriesPaused,
            pauseReason: status.pauseReason,
            stopAll: status.stopAll,
            ruleStates: status.ruleStates,
            legContracts: status.legContracts,
            spotInstruments: status.spotInstruments,
            entriesToday: status.entriesToday,
            tradeLog: status.tradeLog,
            activeEntries: status.activeEntries,
            lastSignal,
            riskBlockReason,
            nextActionTime: null,
            risk: status.risk,
            recentExecutions: status.recentExecutions
        });
    }

    /** Tick-driven status pushes are rate limited; order events always go out. */
    emitStatusThrottled() {
        if (Date.now() - this.lastStatusBroadcast < this.statusThrottleMs) return;
        this.emitStatus();
    }

    handleRiskLocked(event) {
        // Open legs stay IN_POSITION: they are still protected by stop loss and
        // still need the square-off time. Only new entries are locked.
        for (const [id, state] of this.ruleStates.entries()) {
            if (LOCKABLE_STATES.has(state)) this.setLegState(id, 'RISK_LOCKED', `RISK_HALT:${event?.reason || 'RISK_LOCKED'}`);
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
                    this.setLegState(key, this.initialLegState(rule, key), 'RISK_UNLOCKED');
                }
            }
            this.syncAggregateRuleState(rule);
        }
        this.emitStatus();
    }

    handleFillConfirmed(event) {
        if (!event || (event.strategyId && event.strategyId !== this.strategyId)) return;
        const symbol = String(event.symbol || '').toUpperCase();
        const avgPrice = Number(event.avgPrice || 0);
        const fillAt = Number(event.fillAt || Date.now());
        if (!symbol || !(avgPrice > 0)) return;
        let updated = false;
        for (const [legKey, entry] of this.activeEntries.entries()) {
            if (String(entry.symbol || '').toUpperCase() !== symbol) continue;
            entry.entryPrice = avgPrice;
            entry.fillPrice = avgPrice;
            entry.fillAt = fillAt;
            const slippage = Number.isFinite(Number(entry.triggerPrice))
                ? Math.round((avgPrice - Number(entry.triggerPrice)) * 100) / 100
                : 0;
            for (let i = this.tradeLog.length - 1; i >= 0; i -= 1) {
                const row = this.tradeLog[i];
                if (entry.tradeId ? row.tradeId !== entry.tradeId : (row.legKey !== legKey || row.symbol !== symbol)) continue;
                if (row.side === 'BUY') {
                    row.price = avgPrice;
                    row.fillPrice = avgPrice;
                    row.fillAt = fillAt;
                    row.slippage = slippage;
                }
                break;
            }
            updated = true;
        }
        if (updated) {
            if (event.orderId) this.timelineTracker?.confirmFill?.({ orderId: event.orderId, fillPrice: avgPrice, fillAt });
            this.persistTradeLog();
        }
    }

    async handleRiskPositionClosed(event) {
        const symbol = String(event?.symbol || '').trim().toUpperCase();
        if (!symbol) return;
        const rules = this.ruleStore ? await this.ruleStore.list() : [];
        let changed = false;
        for (const rule of rules) {
            let touched = false;
            for (const legKey of this.getLegKeys(rule)) {
                const active = this.activeEntries.get(legKey);
                if (!active || String(active.symbol || '').toUpperCase() !== symbol) continue;
                touched = true;
                changed = true;
                const activeCandleTime = this.activeSignalCandleTime(rule, legKey);
                this.markLegFlat(rule, legKey, event?.reason || 'POSITION_CLOSED', Number(event?.exitPrice) || 0, activeCandleTime);
            }
            if (touched) this.syncAggregateRuleState(rule);
        }
        if (changed) this.emitStatus();
    }

    async handleRiskForceExit(event) {
        // RiskManagementService already placed the broker exit order and removed the position.
        // Do not place a duplicate exit order here; synchronize rule/leg states & prevent same-candle re-entry.
        const symbol = String(event?.symbol || '').trim().toUpperCase();
        if (!symbol) return;
        const rules = this.ruleStore ? await this.ruleStore.list() : [];
        for (const rule of rules) {
            let touched = false;
            for (const legKey of this.getLegKeys(rule)) {
                const activeSym = String(this.activeEntries.get(legKey)?.symbol || '').toUpperCase();
                const resolvedLegType = legKey.endsWith(':PE') ? 'PE' : 'CE';
                const cachedLegSym = this.isDualLegRule(rule)
                    ? String(this.resolvedLegContracts.get(rule.id)?.[resolvedLegType]?.symbol || rule.resolvedContracts?.[resolvedLegType]?.symbol || '').toUpperCase()
                    : String(rule.tradingsymbol || '').toUpperCase();
                const holdsSymbol = activeSym === symbol
                    || (cachedLegSym === symbol && POSITION_STATES.has(this.ruleStates.get(legKey)));
                if (!holdsSymbol) continue;
                touched = true;
                const signalInst = this.getSignalSourceInstrument(rule);
                const signalSym = (rule.signalSource === 'SPOT' ? signalInst?.symbol : (activeSym || cachedLegSym)) || symbol;
                const activeCandleTime = this.candleAggregator?.getActiveCandle?.(signalSym, rule.timeframe)?.time;
                if (activeCandleTime != null) {
                    this.lastExitedCandleTime.set(legKey, activeCandleTime);
                }
                // SL / CTC / profit-lock exits keep the rule scanning (it runs
                // until a risk halt or the time limit); a manual "exit all"
                // (MANUAL_RISK_EXIT) and halts lock it.
                this.markLegFlat(rule, legKey, event?.reason || 'RISK_FORCE_EXIT', Number(event?.exitPrice) || 0, activeCandleTime ?? null);
            }
            if (touched) this.syncAggregateRuleState(rule);
        }
        const halted = this.riskService?.canTrade?.() === false;
        this.emitStatus(
            { type: 'RISK_EXIT', symbol, reason: event?.reason || 'RISK_FORCE_EXIT', result: 'SUBMITTED' },
            halted ? (event?.reason || 'RISK_LOCKED') : null
        );
    }

    // ---------------------------------------------------------------- signal evaluation

    buildIndicatorSeries(symbol, timeframe, candle) {
        const history = this.candleAggregator?.getHistory?.(symbol, timeframe) || [];
        if (!candle || candle.time == null) return history;
        if (!history.length) return [candle];
        // History is kept sorted with one bar per time, so the usual cases (a new forming bar,
        // or the bar that just closed) need no map and sort: same result, a tick costs less.
        const last = history[history.length - 1];
        if (candle.time > last.time) return history.concat([candle]);
        if (candle.time === last.time) {
            const out = history.slice(0, -1);
            out.push(candle);
            return out;
        }
        const map = new Map(history.map((bar) => [bar.time, bar]));
        map.set(candle.time, candle);
        return Array.from(map.values()).sort((a, b) => a.time - b.time);
    }

    /** Heikin Ashi bars: the shared implementation the chart draws, so both see the same colours. */
    toHeikinAshiSeries(candles) {
        return heikinAshiBars(candles);
    }

    getChartSeriesAndBar(rule, candle, symbolOverride = null) {
        const signalInst = this.getSignalSourceInstrument(rule);
        const symbol = symbolOverride || signalInst?.symbol || rule.tradingsymbol || candle?.symbol;
        const rawSeries = this.buildIndicatorSeries(symbol, rule.timeframe, candle);
        const chartType = String(rule.chartType || 'candle').toLowerCase();
        // Renko / Line Break / Point & Figure: the rule reads bricks, lines or columns
        // (green = up, red = down) built from the same candles the chart uses.
        const priceBars = rawSeries.length > 0 ? priceChartBars(rawSeries, chartType, rule.chartParams) : null;
        if (priceBars) {
            return {
                chartType,
                series: priceBars,
                activeBar: priceBars[priceBars.length - 1] || null,
                prevBar: priceBars.length >= 2 ? priceBars[priceBars.length - 2] : null
            };
        }
        if (chartType === 'heikin' && rawSeries.length > 0) {
            const haSeries = this.toHeikinAshiSeries(rawSeries);
            return {
                chartType,
                series: haSeries,
                activeBar: haSeries[haSeries.length - 1],
                prevBar: haSeries.length >= 2 ? haSeries[haSeries.length - 2] : null
            };
        }
        return {
            chartType,
            series: rawSeries,
            activeBar: candle,
            prevBar: rawSeries.length >= 2 ? rawSeries[rawSeries.length - 2] : null
        };
    }

    evaluateIndicator(rule, candle, mode, isClose = true, symbolOverride = null, conditionOverride = undefined, trace = null) {
        const indicator = this.indicatorStore?.getSettings?.('default', 'default')?.settings || {};
        if (!indicator.useLiveCandle && !isClose) return false;
        const trigger = mode === 'ENTRY' ? rule.entryTrigger : rule.exitTrigger;
        const { series } = this.getChartSeriesAndBar(rule, candle, symbolOverride);
        return evaluateIndicatorCondition({
            condition: conditionOverride ?? trigger?.indicatorCondition,
            candles: series,
            indicatorSettings: indicator,
            mode,
            trace
        });
    }

    /**
     * Entry filters: every enabled filter on the rule must agree with the trade direction
     * (BULLISH for a normal / CE entry, BEARISH for the PE side of a Spot flip) on the same
     * symbol, timeframe and chart type the rule trades on. Otherwise the entry is skipped
     * and the rule keeps scanning.
     *
     * rule.filterBar picks the bar the filters judge:
     *   auto    - the bar the signal uses (the forming candle on ticks, the closed one on a close)
     *   forming - the forming candle (on a close event that is the candle that just closed)
     *   closed  - only completed candles, also on tick events
     */
    entryFilterResult(rule, candle, legKey, symbolOverride = null, direction = 'BULLISH', { tickMode = true } = {}) {
        const filters = (Array.isArray(rule?.entryFilters) ? rule.entryFilters : []).filter((f) => f?.indicator && f.enabled !== false);
        if (!filters.length) return { ok: true, blocked: [], values: {}, bar: null };
        const indicator = this.indicatorStore?.getSettings?.('default', 'default')?.settings || {};
        const filterBar = ['forming', 'closed'].includes(rule?.filterBar) ? rule.filterBar : 'auto';
        const closedOnly = tickMode && filterBar === 'closed';
        const { series } = this.getChartSeriesAndBar(rule, closedOnly ? null : candle, symbolOverride);
        // The series ends with the forming candle only on a tick event that reads it.
        const formingBar = tickMode && !closedOnly && candle != null;
        const values = {};
        const blocked = filters.filter((f) => {
            const trace = {};
            const ok = evaluateIndicatorState({
                indicator: f.indicator,
                candles: series,
                indicatorSettings: indicator,
                direction,
                formingBar,
                trace
            });
            values[f.indicator] = { ok, ...trace };
            return !ok;
        }).map((f) => f.indicator);
        const reason = blocked.length ? `${blocked.join(', ')} not ${direction.toLowerCase()}` : null;
        // Tell the UI once per change, not on every tick.
        if (this.lastFilterBlock.get(legKey) !== reason) {
            this.lastFilterBlock.set(legKey, reason);
            if (reason) this.emitStatus({ type: 'FILTER_BLOCKED', ruleId: rule.id, legKey, symbol: symbolOverride || rule.tradingsymbol }, `Entry skipped: ${reason}`);
        }
        const last = series[series.length - 1];
        return { ok: blocked.length === 0, blocked, values, bar: filterBar, barTime: last?.time ?? null };
    }

    passesEntryFilters(rule, candle, legKey, symbolOverride = null, direction = 'BULLISH', options = {}) {
        return this.entryFilterResult(rule, candle, legKey, symbolOverride, direction, options).ok;
    }

    /**
     * Green / red come from shared/indicators/candleColor.js, the function the chart colours
     * bars with: green = close > open + buffer, red = close < open - buffer, anything in
     * between is neutral and fires neither side. Line charts compare with the previous close.
     * No bar yet (e.g. price has not moved one Renko box): nothing to act on.
     */
    isBullishBar(chartType, activeBar, prevBar, buffer) {
        return candleDirection(activeBar, { prevBar, chartType, buffer }) === 'green';
    }

    isBearishBar(chartType, activeBar, prevBar, buffer) {
        return candleDirection(activeBar, { prevBar, chartType, buffer }) === 'red';
    }

    /** Lower wick (body bottom - low) is within the tolerance: e.g. a green candle with open = low. */
    hasNoLowerWick(bar, tolerance = 0) {
        if (!bar) return false;
        const bodyLow = Math.min(Number(bar.open), Number(bar.close));
        const low = Number.isFinite(Number(bar.low)) ? Number(bar.low) : bodyLow;
        return bodyLow - low <= Math.max(0, Number(tolerance) || 0) + 1e-9;
    }

    /** Upper wick (high - body top) is within the tolerance: e.g. a red candle with open = high. */
    hasNoUpperWick(bar, tolerance = 0) {
        if (!bar) return false;
        const bodyHigh = Math.max(Number(bar.open), Number(bar.close));
        const high = Number.isFinite(Number(bar.high)) ? Number(bar.high) : bodyHigh;
        return high - bodyHigh <= Math.max(0, Number(tolerance) || 0) + 1e-9;
    }

    isValidCandle(candle) {
        return Boolean(candle) && Number.isFinite(Number(candle.open)) && Number.isFinite(Number(candle.close));
    }

    /**
     * A candle trigger fires on a bar of the given direction: BULLISH = green (no-wick: open = low),
     * BEARISH = red (no-wick: open = high). Close modes act only on the closed bar, the rest on ticks.
     */
    candleTriggerFires(rule, trigger, closeModes, noWickMode, candle, tickMode, symbolOverride, direction, trace = null) {
        if (closeModes.has(trigger.mode) !== !tickMode) return false;
        const buffer = Math.max(0, Number(trigger.tickBufferPoints || 0));
        const { chartType, activeBar, prevBar } = this.getChartSeriesAndBar(rule, candle, symbolOverride);
        const want = direction !== 'BEARISH' ? 'green' : 'red';
        const colour = candleDirection(activeBar, { prevBar, chartType, buffer });
        if (trace) {
            Object.assign(trace, {
                mode: trigger.mode, chartType, buffer, colour, want,
                bar: activeBar ? { time: activeBar.time, open: activeBar.open, high: activeBar.high, low: activeBar.low, close: activeBar.close } : null
            });
        }
        if (colour !== want) return false;
        if (trigger.mode === noWickMode) {
            // No-wick (marubozu): no shadow on either side. Green: open = low and close = high;
            // red: open = high and close = low. Live, the price must be at the candle's extreme now.
            const noWick = isNoWickBar(activeBar, want, trigger.wickTolerancePoints);
            if (trace) trace.noWick = noWick;
            return noWick;
        }
        return true;
    }

    /**
     * Entry signal. direction BULLISH is the rule as written (CE / stock buy on a green bar);
     * BEARISH is its mirror for a PE bought on spot candles (red bar, open = high, cross down...).
     */
    evaluateEntry(rule, candle, tickMode, legKey = rule.id, symbolOverride = null, direction = 'BULLISH', trace = null) {
        if (this.isImmediateEntry(rule)) return true;
        if (!this.isValidCandle(candle)) return false;
        const block = this.reentryBlockReason(rule, legKey ?? rule.id, candle.time);
        if (block === 'SAME_CANDLE' || block === 'CROSS_ALREADY_TRADED') return false;
        return this.entrySignal(rule, candle, tickMode, symbolOverride, direction, trace);
    }

    /** Does the entry rule fire on this candle? (No re-entry checks: see reentryBlockReason.) */
    entrySignal(rule, candle, tickMode, symbolOverride = null, direction = 'BULLISH', trace = null) {
        const trigger = rule.entryTrigger || {};
        if (this.isImmediateEntry(rule)) {
            if (trace) trace.mode = trigger.mode || 'IMMEDIATE';
            return true;
        }
        if (!this.isValidCandle(candle)) return false;
        if (trigger.mode === CONFIRM_MODE) {
            return this.confirmSignal(rule, candle, tickMode, symbolOverride, 'ENTRY', direction, trace);
        }
        if (trigger.mode === 'INDICATOR') {
            const condition = direction === 'BEARISH'
                ? mirrorIndicatorCondition(trigger.indicatorCondition || 'SMA_CROSS_UP')
                : trigger.indicatorCondition;
            if (trace) trace.mode = 'INDICATOR';
            return this.evaluateIndicator(rule, candle, 'ENTRY', !tickMode, symbolOverride, condition, trace);
        }
        return this.candleTriggerFires(rule, trigger, CLOSE_ENTRY_MODES, 'NOWICK_GREEN_TICK', candle, tickMode, symbolOverride, direction, trace);
    }

    /**
     * Exit signal for a position taken in `positionDirection`: a BULLISH position (CE / stock)
     * exits on the rule as written (red bar...), a BEARISH one (PE on spot) on its mirror.
     */
    evaluateExit(rule, candle, tickMode, symbolOverride = null, positionDirection = 'BULLISH', trace = null) {
        if (!this.usesCandleExit(rule)) return false;
        if (!this.isValidCandle(candle)) return false;
        const trigger = rule.exitTrigger || {};
        if (trigger.mode === CONFIRM_MODE) {
            return this.confirmSignal(rule, candle, tickMode, symbolOverride, 'EXIT', positionDirection, trace);
        }
        if (trigger.mode === 'INDICATOR') {
            const condition = positionDirection === 'BEARISH'
                ? mirrorIndicatorCondition(trigger.indicatorCondition || 'SMA_CROSS_DOWN')
                : trigger.indicatorCondition;
            if (trace) trace.mode = 'INDICATOR';
            return this.evaluateIndicator(rule, candle, 'EXIT', !tickMode, symbolOverride, condition, trace);
        }
        const barDirection = positionDirection === 'BEARISH' ? 'BULLISH' : 'BEARISH';
        return this.candleTriggerFires(rule, trigger, CLOSE_EXIT_MODES, 'NOWICK_RED_TICK', candle, tickMode, symbolOverride, barDirection, trace);
    }

    /** Incremental tracker for one indicator (with its settings) on one signal series. */
    confirmTracker(symbol, rule, indicator, settings) {
        const spec = indicatorSpec(indicator, settings);
        const key = JSON.stringify([
            symbol, rule.timeframe, String(rule.chartType || 'candle'), rule.chartParams || null, indicator, spec ? Object.values(spec.studies) : null
        ]);
        let tracker = this.confirmTrackers.get(key);
        if (!tracker) {
            if (this.confirmTrackers.size >= 200) this.confirmTrackers.clear();
            tracker = new IndicatorTracker(indicator, settings);
            this.confirmTrackers.set(key, tracker);
        }
        return { key, tracker };
    }

    /**
     * INDICATOR_CANDLE_CONFIRM on this event, read on the bar it carries (the forming candle on
     * a tick, the closed one on a close) of the rule's chart type, with the indicator computed
     * including that bar. State based: no waiting for a cross or for the candle to close.
     *   ENTRY, direction BULLISH (CE / buy): indicator bullish AND candle green.
     *   ENTRY, direction BEARISH (a PE read from spot candles): indicator bearish AND candle red.
     *   EXIT of a BULLISH position: indicator bearish / candle red, combined by rule.exitLogic;
     *   EXIT of a BEARISH position: indicator bullish / candle green (the mirror).
     * Neutral (equal values, no value yet, doji candle) satisfies neither side. `trace` gets
     * everything it read, for the decision log and replays.
     */
    confirmSignal(rule, candle, tickMode, symbolOverride, side, direction, trace = null) {
        const started = performance.now();
        const out = trace || {};
        const settings = this.indicatorStore?.getSettings?.('default', 'default')?.settings || {};
        const indicator = rule.confirmIndicator || 'supertrend';
        const symbol = this.signalSymbolFor(rule, candle, symbolOverride);
        Object.assign(out, { mode: CONFIRM_MODE, side });
        if (VOLUME_INDICATORS.includes(indicator) && rule?.strikeSelection?.enabled && rule?.signalSource === 'SPOT') {
            // Refused when saving; a rule file edited by hand still says why it never trades.
            const warnKey = `${rule.id}:VOLUME_ON_SPOT`;
            if (!this.confirmWarned.has(warnKey)) {
                this.confirmWarned.add(warnKey);
                const text = `${indicator.toUpperCase()} needs volume and index candles have none: rule ${rule.id} cannot trade. Pick another confirm indicator or read the option contract candles.`;
                logWarn(text);
                this.emitStatus({ type: 'RULE_INVALID', ruleId: rule.id }, text);
            }
            Object.assign(out, { indicator: { name: indicator, state: 'neutral', reason: 'NO_VOLUME_ON_SPOT' }, indicatorOk: false, candleOk: false, fires: false });
            return false;
        }

        const { chartType, series, activeBar, prevBar } = this.getChartSeriesAndBar(rule, candle, symbolOverride);
        const { key, tracker } = this.confirmTracker(symbol, rule, indicator, settings);
        const revision = this.candleAggregator?.historyRevision?.(symbol, rule.timeframe) ?? null;
        const { state, reading, rebuilt } = tracker.evaluate(series, revision);
        if (rebuilt) this.confirmStats.rebuilds += 1;
        if (!tickMode && series.length >= 2) {
            // Once per candle, on its close, the incremental state is checked against a full
            // recompute. The check runs after this event's orders (runConfirmChecks), so it never
            // delays a decision; a difference is logged loudly and the tracker rebuilt.
            this.pendingConfirmChecks.push({ ruleId: rule.id, symbol, indicator, settings, series, key, state, reading });
        }

        const trigger = side === 'EXIT' ? rule.exitTrigger : rule.entryTrigger;
        const buffer = Math.max(0, Number(trigger?.tickBufferPoints || 0));
        const colour = candleDirection(activeBar, { prevBar, chartType, buffer });
        // The bullish pair is wanted to enter a bullish trade or to leave a bearish one.
        const bullishPair = side === 'ENTRY' ? direction !== 'BEARISH' : direction === 'BEARISH';
        const wantState = bullishPair ? 'bullish' : 'bearish';
        const wantColour = bullishPair ? 'green' : 'red';
        const indicatorOk = state === wantState;
        const candleOk = colour === wantColour;
        const exitLogic = rule.exitLogic || 'AND';
        let fires = indicatorOk && candleOk;
        if (side === 'EXIT') {
            if (exitLogic === 'OR') fires = indicatorOk || candleOk;
            else if (exitLogic === 'INDICATOR_ONLY') fires = indicatorOk;
            else if (exitLogic === 'CANDLE_ONLY') fires = candleOk;
        }
        const indicatorInfo = { name: indicator, state };
        if (reading?.kind === 'trend') Object.assign(indicatorInfo, { trend: reading.trend, line: reading.line });
        else if (reading?.kind === 'cloud') indicatorInfo.cloud = reading.cloud;
        else if (reading) Object.assign(indicatorInfo, { value: reading.value, ref: reading.ref });
        else indicatorInfo.reason = 'TOO_FEW_BARS';
        const evalMs = Number((performance.now() - started).toFixed(3));
        Object.assign(out, {
            chartType,
            buffer,
            colour,
            want: wantColour,
            wantState,
            bar: activeBar ? { time: activeBar.time, open: activeBar.open, high: activeBar.high, low: activeBar.low, close: activeBar.close } : null,
            indicator: indicatorInfo,
            indicatorOk,
            candleOk,
            ...(side === 'EXIT' ? { exitLogic } : {}),
            incremental: !rebuilt,
            evalMs,
            fires
        });
        this.recordConfirmEval(evalMs, rule, symbol);
        return fires;
    }

    /** The close-time checks queued by confirmSignal: incremental state vs a full recompute. */
    runConfirmChecks() {
        const checks = this.pendingConfirmChecks.splice(0);
        for (const check of checks) {
            const full = indicatorReading({ indicator: check.indicator, candles: check.series, indicatorSettings: check.settings });
            if (full.state === check.state && sameReading(full.reading, check.reading)) continue;
            this.confirmStats.mismatches += 1;
            logWarn(`ALGO CONFIRM MISMATCH ${check.ruleId} ${check.symbol} ${check.indicator}: incremental ${check.state} vs full recompute ${full.state}; tracker rebuilt`, {
                incremental: check.reading, full: full.reading, barTime: check.series[check.series.length - 1]?.time ?? null
            });
            this.emit('confirm:mismatch', { ruleId: check.ruleId, symbol: check.symbol, indicator: check.indicator, incremental: { state: check.state, reading: check.reading }, full });
            this.confirmTrackers.delete(check.key);
        }
    }

    recordConfirmEval(evalMs, rule, symbol) {
        const stats = this.confirmStats;
        stats.evals += 1;
        stats.totalMs += evalMs;
        if (evalMs > stats.maxMs) stats.maxMs = evalMs;
        stats.recent.push(evalMs);
        if (stats.recent.length > 2000) stats.recent.splice(0, stats.recent.length - 2000);
        if (evalMs > CONFIRM_BUDGET_MS) {
            stats.overBudget += 1;
            const warnKey = `budget:${Math.floor(Date.now() / 60_000)}`; // at most one warning a minute
            if (!this.confirmWarned.has(warnKey)) {
                this.confirmWarned.add(warnKey);
                logWarn(`ALGO confirm check took ${evalMs} ms (budget ${CONFIRM_BUDGET_MS} ms) for rule ${rule.id} on ${symbol}`);
            }
        }
    }

    resetConfirmStats() {
        this.confirmStats = { evals: 0, totalMs: 0, maxMs: 0, overBudget: 0, rebuilds: 0, mismatches: 0, recent: [] };
    }

    /** INDICATOR_CANDLE_CONFIRM evaluation times (ms): count, mean, p50, p99, max, over budget. */
    getConfirmStats() {
        const s = this.confirmStats;
        const sorted = s.recent.slice().sort((a, b) => a - b);
        const at = (q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null);
        return {
            evals: s.evals,
            meanMs: s.evals ? Number((s.totalMs / s.evals).toFixed(4)) : null,
            p50Ms: at(0.5),
            p99Ms: at(0.99),
            maxMs: s.maxMs,
            budgetMs: CONFIRM_BUDGET_MS,
            overBudget: s.overBudget,
            rebuilds: s.rebuilds,
            mismatches: s.mismatches
        };
    }

    /**
     * An INDICATOR_CANDLE_CONFIRM entry / AND-exit not taken while one of its two conditions
     * holds: log why at debug level on every such tick, and report a SKIP once per candle.
     */
    reportConfirmWait({ rule, legKey, candle, tickMode, symbolOverride = null, eventMeta = null, trigger }) {
        if (trigger?.mode !== CONFIRM_MODE || trigger.fires || trigger.indicatorOk === undefined) return;
        const logic = trigger.side === 'EXIT' ? trigger.exitLogic : 'AND';
        if (logic !== 'AND' || trigger.indicatorOk === trigger.candleOk) return;
        const decision = {
            ruleId: rule.id,
            legKey,
            symbol: this.signalSymbolFor(rule, candle, symbolOverride),
            eventKind: eventMeta?.kind || (tickMode ? 'tick' : 'close'),
            candle: this.decisionCandle(candle),
            side: trigger.side,
            reason: trigger.indicatorOk ? 'WAITING_FOR_CANDLE' : 'WAITING_FOR_INDICATOR',
            trigger
        };
        if (isDebugEnabled()) logDebug(`ALGO ${confirmLogLine({ ...decision, at: Date.now(), action: `NO_${trigger.side}` })}`);
        this.emitSkipOnce(decision);
    }

    /** PE entry signal on spot candles: the entry rule mirrored. */
    evaluateBearishSignal(rule, candle, tickMode, symbolOverride = null) {
        return this.evaluateEntry(rule, candle, tickMode, rule.id, symbolOverride, 'BEARISH');
    }

    /** Direction a leg trades the signal candles in: a PE read from spot candles is bearish. */
    legDirection(rule, optionType) {
        const spotSource = rule?.strikeSelection?.enabled && rule?.signalSource === 'SPOT';
        return spotSource && String(optionType || '').toUpperCase() === 'PE' ? 'BEARISH' : 'BULLISH';
    }

    // ---------------------------------------------------------------- order dispatch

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

    isPaperTarget(accountId) {
        if (accountId && this.accountManager?.accounts?.get(accountId)) {
            return this.accountManager.accounts.get(accountId).brokerRouter?.isPaperMode?.() ?? true;
        }
        if (this.primaryRouter) {
            return this.primaryRouter.isPaperMode?.() ?? true;
        }
        return true;
    }

    resolveTargetAccountId(rule) {
        if (rule?.accountId && this.accountManager?.accounts?.has(rule.accountId)) {
            return rule.accountId;
        }
        if (this.primaryRouter) return null;
        for (const [id, account] of this.accountManager?.accounts?.entries?.() || []) {
            if (account?.enabled) return id;
        }
        return null;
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

    async dispatchAlgoEntry(rule, candle, { legKey = rule.id, optionTypeOverride = null, preResolvedContract = null, eventMeta = null, trace = null } = {}) {
        // Claim the leg before any await so a tick and the clock cannot both enter.
        if (this.inFlightRules.has(legKey)) {
            return { status: 'SKIPPED', error: 'Order already in flight' };
        }
        if (!this.startupSynced) {
            this.setLegState(legKey, 'WAITING_BROKER_SYNC', 'STARTUP_SYNC_PENDING');
            return { status: 'SKIPPED', error: 'Waiting for startup broker reconciliation' };
        }
        if (this.stopAll) return { status: 'SKIPPED', error: 'Global trading stop is active' };
        if (!this.canEnterNow(rule, legKey)) {
            return { status: 'SKIPPED', error: 'Re-entry delay or daily trade limit' };
        }
        // After a timed-out entry, ALWAYS check the broker before retrying so we never double-buy.
        const uncertain = this.uncertainEntries.get(legKey);
        if (uncertain) {
            const holds = typeof this.riskService?.brokerHoldsPosition === 'function'
                ? await this.riskService.brokerHoldsPosition({ symbol: uncertain.symbol, side: 'BUY', accountId: uncertain.accountId || 'PRIMARY' })
                : null;
            if (holds === true) {
                this.setLegState(legKey, 'IN_POSITION', 'BROKER_CONFIRMED_AFTER_TIMEOUT');
                return { status: 'DUPLICATE_BLOCKED', error: 'Broker already holds position from previous timed-out entry; double-buy prevented' };
            }
            if (holds === null) {
                return { status: 'UNKNOWN', ambiguous: true, error: 'Could not verify previous timed-out entry with broker; retry blocked' };
            }
            this.uncertainEntries.delete(legKey);
        }
        this.inFlightRules.add(legKey);
        let trackedInFlightSymbol = null;
        try {
            let instrument = null;
            if (preResolvedContract?.symbol && preResolvedContract?.token) {
                instrument = {
                    symbol: preResolvedContract.symbol,
                    token: preResolvedContract.token,
                    exchange: preResolvedContract.exchange || 'NFO',
                    exchangeType: preResolvedContract.exchangeType,
                    lotSize: preResolvedContract.lotSize || 1
                };
            } else if (rule?.strikeSelection?.enabled) {
                const targetOptType = optionTypeOverride
                    || (rule.strikeSelection.optionType === 'PE' ? 'PE' : 'CE');
                const strikeRes = await this.resolveStrikeForRule({
                    ...rule,
                    strikeSelection: { ...rule.strikeSelection, optionType: targetOptType }
                });
                if (strikeRes?.ok && strikeRes.contract) {
                    instrument = {
                        symbol: strikeRes.contract.symbol,
                        token: strikeRes.contract.token,
                        exchange: strikeRes.contract.exchange,
                        exchangeType: strikeRes.contract.exchangeType,
                        lotSize: strikeRes.contract.lotSize
                    };
                }
            }
            if (!instrument) {
                instrument = this.resolveInstrument(rule);
            }
            if (!instrument) {
                this.emitStatus({ type: 'ERROR', symbol: rule.tradingsymbol || rule.strikeSelection?.underlying }, `Instrument not found: ${rule.tradingsymbol || rule.strikeSelection?.underlying}`);
                return { status: 'REJECTED', error: 'Instrument not found' };
            }

            // Cross-strategy ownership guard: block if another strategy holds or has an in-flight order on this contract.
            if (!this.allowSameContractAcrossStrategies()) {
                const conflict = this.riskService?.hasOtherStrategyExposure?.(instrument.symbol, this.strategyId);
                if (conflict?.blocked) {
                    logInfo(`ALGO ${this.strategyId} ENTRY BLOCKED on ${instrument.symbol}: ${conflict.reason} (owner: ${conflict.otherStrategyId})`, {
                        strategyId: this.strategyId,
                        otherStrategyId: conflict.otherStrategyId,
                        ruleId: rule.id,
                        legId: legKey,
                        symbol: instrument.symbol,
                        reason: conflict.reason
                    });
                    this.emitSkipOnce({
                        ruleId: rule.id,
                        legKey,
                        symbol: instrument.symbol,
                        action: 'BLOCKED',
                        reason: 'OTHER_STRATEGY_HOLDS_CONTRACT',
                        otherStrategyId: conflict.otherStrategyId
                    });
                    return { status: 'BLOCKED', error: `OTHER_STRATEGY_HOLDS_CONTRACT:${conflict.otherStrategyId}` };
                }
            }
            this.riskService?.acquireStrategyInFlight?.(instrument.symbol, this.strategyId);
            trackedInFlightSymbol = instrument.symbol;

            const latestTick = this.getLatestTicks?.()?.[instrument.symbol]?.tick;
            const isSpotCandle = rule?.strikeSelection?.enabled && rule?.signalSource === 'SPOT';
            const entryPrice = Number(
                (isSpotCandle ? (latestTick?.ltp || candle?.close) : (candle?.close || candle?.ltp || latestTick?.ltp))
                || 0
            );
            const targetAccountId = this.resolveTargetAccountId(rule);

            const requestedLots = Math.max(1, Math.floor(Number(rule.lots) || 1));
            const sizing = this.riskService?.validateAndSizeEntry
                ? this.riskService.validateAndSizeEntry({
                    accountId: targetAccountId || 'PRIMARY',
                    symboltoken: instrument.token,
                    exchange: instrument.exchange,
                    side: 'BUY',
                    entryPrice,
                    candle,
                    lots: requestedLots
                })
                : { allowed: entryPrice > 0, units: requestedLots * Math.max(1, Number(instrument.lotSize || 1)), stopLoss: null };

            if (!sizing?.allowed) {
                this.setLegState(legKey, this.riskService?.canTrade?.() === false ? 'RISK_LOCKED' : 'SCANNING_GREEN_ENTRY', `ENTRY_BLOCKED:${sizing?.reason || 'RISK'}`);
                this.syncAggregateRuleState(rule);
                this.emitStatus({ type: 'RISK_BLOCKED', symbol: instrument.symbol }, sizing?.reason || 'RISK_BLOCKED');
                return { status: 'RISK_BLOCKED', error: sizing?.reason };
            }

            this.setLegState(legKey, 'ENTERING', 'ENTRY_ORDER_SENT');
            this.syncAggregateRuleState(rule);
            const conditionMatchedAt = Date.now();
            const conditionMatchedPerf = performance.now();
            const isPaper = this.isPaperTarget(targetAccountId);
            const marketQuote = this.latestQuote(instrument.symbol, entryPrice);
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
                price: String(marketableLimitPrice(entryPrice, 'BUY', 0.05, this.getSlippageLimits())),
                squareoff: '0',
                stoploss: sizing.stopLoss ? String(sizing.stopLoss) : '0',
                quantity: String(sizing.units),
                ...(isPaper ? this.orderMeta(instrument) : {})
            };

            // Tick arrival -> order call, for every entry (logged with the decision below).
            const tradeId = `A1-${crypto.randomUUID().slice(0, 12)}`;
            const triggerAt = eventMeta?.receivedAt ?? conditionMatchedAt;
            const orderSentAt = Date.now();
            const orderSentPerf = performance.now();
            const entryIdempotencyKey = `${this.strategyId}:${legKey}:BUY:${candle?.time ?? Math.floor(orderSentAt / 60_000) * 60}:${tradeId}`;
            const latencyMs = eventMeta?.receivedAt != null ? Math.max(0, orderSentAt - Number(eventMeta.receivedAt)) : null;
            let executed;
            try {
                executed = typeof this.accountManager?.executeOrder === 'function'
                    ? await this.accountManager.executeOrder({
                        accountId: targetAccountId,
                        primaryRouter: this.primaryRouter,
                        riskService: this.riskService,
                        // The price the signal saw (LTP / candle close). Live LIMIT orders carry a
                        // protected price above it; risk must not take that as the entry price.
                        entryPrice,
                        marketQuote,
                        strategyId: this.strategyId,
                        ruleId: rule.id,
                        legId: legKey,
                        tradeId,
                        idempotencyKey: entryIdempotencyKey,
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
                reason: rule.entryTrigger?.mode || 'IMMEDIATE',
                orderType: params.ordertype,
                status: executed.status,
                error: executed.error || null,
                triggerSetAt: eventMeta?.boundaryMs ?? null,
                tickReceivedAt: triggerAt,
                tickReceivedPerf: eventMeta?.receivedPerf ?? eventMeta?.startedPerf ?? null,
                conditionMatchedAt,
                conditionMatchedPerf,
                orderSentAt: executed.orderSentAt ?? orderSentAt,
                orderSentPerf: executed.orderSentPerf ?? orderSentPerf,
                brokerAcceptedAt: brokerAckAt,
                brokerAcceptedPerf: brokerAckPerf,
                fillAt: reportedEntryFill > 0 ? brokerAckAt : null,
                fillPerf: reportedEntryFill > 0 ? brokerAckPerf : null,
                triggerPrice: entryPrice,
                orderPrice: Number(params.price) || null,
                fillPrice: reportedEntryFill > 0 ? reportedEntryFill : null
            });
            this.emitDecision({
                action: 'ENTRY',
                ruleId: rule.id,
                legKey,
                symbol: instrument.symbol,
                reason: rule.entryTrigger?.mode || 'IMMEDIATE',
                eventKind: eventMeta?.kind || (candle ? 'tick' : 'clock'),
                candle: this.decisionCandle(candle),
                trigger: trace?.trigger || null,
                filters: trace?.filters || null,
                price: entryPrice,
                quantity: sizing.units,
                result: executed.status,
                error: executed.error || null,
                latencyMs,
                // Candle closes: how long after the minute ended the order went out.
                afterBoundaryMs: eventMeta?.boundaryMs != null ? Date.now() - Number(eventMeta.boundaryMs) : null,
                processingMs: processingMs(eventMeta)
            });

            if (executed.status === 'SUBMITTED') {
                const fillAt = Date.now();
                const reportedFill = Number(executed.fillPrice || executed.response?.data?.fillPrice || 0);
                const actualFill = reportedFill > 0 ? reportedFill : entryPrice;
                if (rule.entryTrigger?.mode === 'INDICATOR' && candle?.time != null) {
                    this.consumedCross.set(`${legKey}:ENTRY`, candle.time);
                }
                this.setLegState(legKey, 'IN_POSITION', 'ENTRY_SUBMITTED');
                this.entriesToday.set(legKey, (this.entriesToday.get(legKey) || 0) + 1);
                this.activeEntries.set(legKey, {
                    tradeId,
                    ruleId: rule.id,
                    symbol: instrument.symbol,
                    token: instrument.token,
                    exchange: instrument.exchange,
                    exchangeType: instrument.exchangeType,
                    lotSize: instrument.lotSize,
                    side: 'BUY',
                    quantity: sizing.units,
                    entryPrice: actualFill,
                    triggerPrice: entryPrice,
                    fillPrice: actualFill,
                    fillAt,
                    enteredAt: fillAt,
                    accountId: targetAccountId
                });
                const entryCandleTime = candle?.time
                    ?? this.candleAggregator?.getActiveCandle?.(instrument.symbol, rule.timeframe)?.time
                    ?? Math.floor(fillAt / 60_000) * 60;
                this.recordTrade({
                    tradeId,
                    ruleId: rule.id,
                    legKey,
                    symbol: instrument.symbol,
                    side: 'BUY',
                    price: actualFill,
                    fillPrice: actualFill,
                    triggerPrice: entryPrice,
                    triggerAt,
                    orderSentAt,
                    fillAt,
                    quantity: sizing.units,
                    reason: 'ENTRY',
                    candleTime: entryCandleTime
                });
                if (typeof this.subscribeSymbol === 'function') {
                    void Promise.resolve(this.subscribeSymbol(instrument)).catch(() => {});
                }
                if (!this.riskService?.positions?.has(instrument.symbol.toUpperCase())) {
                    this.riskService?.registerEntry?.({
                        symbol: instrument.symbol,
                        side: 'BUY',
                        quantity: sizing.units,
                        entryPrice,
                        exchange: instrument.exchange,
                        token: instrument.token,
                        productType: 'INTRADAY',
                        accountId: targetAccountId || 'PRIMARY',
                        strategyId: this.strategyId,
                        ruleId: rule.id,
                        legId: legKey
                    });
                }
            } else if (executed.status === 'UNKNOWN' || executed.ambiguous) {
                this.uncertainEntries.set(legKey, {
                    symbol: instrument.symbol,
                    accountId: targetAccountId || 'PRIMARY',
                    intentId: executed.intentId || null,
                    at: Date.now()
                });
                this.setLegState(legKey, 'SCANNING_GREEN_ENTRY', `ENTRY_UNKNOWN:${executed.error || 'TIMEOUT'}`);
                this.riskService?.record?.('ENTRY_ORDER_UNKNOWN', `Algo 1 entry on ${instrument.symbol} timed out; will verify with broker before any retry`, {
                    legKey, symbol: instrument.symbol, tradeId, intentId: executed.intentId || null
                });
            } else {
                this.setLegState(legKey, 'SCANNING_GREEN_ENTRY', `ENTRY_REJECTED:${executed.error || executed.status}`);
            }
            this.syncAggregateRuleState(rule);
            this.emitStatus({
                type: 'ENTRY',
                symbol: instrument.symbol,
                units: sizing.units,
                price: entryPrice,
                result: executed.status,
                error: executed.error || null
            });
            return executed;
        } finally {
            if (trackedInFlightSymbol) this.riskService?.releaseStrategyInFlight?.(trackedInFlightSymbol, this.strategyId);
            this.releaseLeg(legKey);
        }
    }

    /** Free a leg after its order and run any candle-close check that waited for it. */
    releaseLeg(legKey) {
        if (!legKey) return;
        this.inFlightRules.delete(legKey);
        const spotKey = `${String(legKey).split(':')[0]}:SPOT`;
        for (const key of [legKey, spotKey]) {
            const run = this.deferredCloseChecks.get(key);
            if (!run) continue;
            this.deferredCloseChecks.delete(key);
            setImmediate(() => {
                void Promise.resolve().then(run).catch(() => {});
            });
        }
    }

    async dispatchAlgoExit(ruleOrSymbol, reason = 'ALGO_EXIT', accountId = null, candle = null, { legKey = null, eventMeta = null, trace = null } = {}) {
        const rule = typeof ruleOrSymbol === 'object' && ruleOrSymbol !== null ? ruleOrSymbol : null;
        const effectiveLegKey = legKey || rule?.id || null;
        const activeEntry = effectiveLegKey ? this.activeEntries.get(effectiveLegKey) : null;
        const symbol = activeEntry?.symbol || (rule ? rule.tradingsymbol : ruleOrSymbol);
        if (effectiveLegKey && this.inFlightRules.has(effectiveLegKey)) {
            return { status: 'SKIPPED', error: 'Exit order already in flight' };
        }

        const instrument = (activeEntry?.symbol && activeEntry?.token
            ? { symbol: activeEntry.symbol, token: activeEntry.token, exchange: activeEntry.exchange || 'NFO', lotSize: activeEntry.lotSize || 1 }
            : null)
            || (activeEntry?.symbol ? this.resolveInstrument({ tradingsymbol: activeEntry.symbol }) : null)
            || (rule ? this.resolveInstrument(rule) : this.resolveInstrument({ tradingsymbol: symbol }));
        if (!instrument) return { status: 'REJECTED', error: 'Instrument not found' };

        const symbolKey = instrument.symbol.toUpperCase();
        if (this.riskService?.isExiting?.(symbolKey)) {
            return { status: 'SKIPPED', error: 'Risk exit already in flight' };
        }
        const riskPosition = this.riskService?.positions?.get(symbolKey);
        if (this.riskService?.positions && !riskPosition && !activeEntry) {
            return { status: 'SKIPPED', error: 'Position already closed' };
        }
        const position = riskPosition || activeEntry;
        const exitSide = position?.side === 'SELL' ? 'BUY' : 'SELL';
        const rawAccountId = accountId || position?.accountId || this.resolveTargetAccountId(rule);
        const targetAccountId = rawAccountId && rawAccountId !== 'PRIMARY' ? rawAccountId : null;
        const isPaper = this.isPaperTarget(targetAccountId);
        const latestTick = this.getLatestTicks?.()?.[instrument.symbol]?.tick;
        const isSpotCandle = rule?.strikeSelection?.enabled && rule?.signalSource === 'SPOT';
        const exitPrice = Number(
            (isSpotCandle
                ? (latestTick?.ltp || position?.lastLtp || position?.entryPrice || candle?.close)
                : (candle?.close || latestTick?.ltp || position?.lastLtp || position?.entryPrice))
            || 0
        );

        if (!isPaper && !(exitPrice > 0)) {
            this.emitStatus({ type: 'EXIT', symbol: instrument.symbol, reason, result: 'REJECTED', error: 'Valid positive price unavailable for automated LIMIT exit' });
            return { status: 'REJECTED', error: 'Valid positive price unavailable for automated LIMIT exit' };
        }

        const acquiredRiskExit = this.riskService?.tryAcquireExit
            ? this.riskService.tryAcquireExit(symbolKey)
            : true;
        if (!acquiredRiskExit) {
            return { status: 'SKIPPED', error: 'Risk exit already in flight' };
        }

        const strategyOwnedQty = this.riskService?.getStrategyQuantity?.(symbolKey, this.strategyId) || 0;
        const quantity = Math.max(1, Number(activeEntry?.quantity || strategyOwnedQty || position?.quantity || instrument.lotSize || 1));
        if (effectiveLegKey) {
            this.inFlightRules.add(effectiveLegKey);
            this.setLegState(effectiveLegKey, 'EXITING', `EXIT_ORDER_SENT:${reason}`);
            if (rule) this.syncAggregateRuleState(rule);
        }

        try {
            const conditionMatchedAt = Date.now();
            const conditionMatchedPerf = performance.now();
            const marketQuote = this.latestQuote(instrument.symbol, exitPrice);
            // Unified engine: identical LIMIT order payload for both PaperBroker and LiveBroker.
            const params = {
                variety: 'NORMAL',
                tradingsymbol: instrument.symbol,
                symboltoken: instrument.token,
                transactiontype: exitSide,
                exchange: instrument.exchange,
                ordertype: 'LIMIT',
                automated: true,
                producttype: position?.productType || 'INTRADAY',
                duration: 'DAY',
                price: exitPrice > 0 ? String(marketableLimitPrice(exitPrice, exitSide, 0.05, this.getSlippageLimits())) : '0',
                squareoff: '0',
                stoploss: '0',
                quantity: String(quantity),
                ...(isPaper ? this.orderMeta(instrument) : {})
            };

            const triggerAt = eventMeta?.receivedAt ?? conditionMatchedAt;
            const orderSentAt = Date.now();
            const orderSentPerf = performance.now();
            const exitIdempotencyKey = `${this.strategyId}:${effectiveLegKey || symbolKey}:${exitSide}:${activeEntry?.tradeId || Math.floor(orderSentAt / 2000)}`;
            const latencyMs = eventMeta?.receivedAt != null ? Math.max(0, orderSentAt - Number(eventMeta.receivedAt)) : null;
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
                        ruleId: rule?.id || null,
                        legId: effectiveLegKey,
                        tradeId: activeEntry?.tradeId || null,
                        idempotencyKey: exitIdempotencyKey,
                        params
                    })
                    : await this.placeViaRouter(params, { isExit: true, marketQuote });
            } catch (error) {
                executed = { status: 'UNKNOWN', ambiguous: true, error: error instanceof Error ? error.message : String(error) };
            }
            const exitFillAt = executed.brokerAcceptedAt ?? Date.now();
            const exitFillPerf = executed.brokerAcceptedPerf ?? performance.now();
            const reportedExitFill = Number(executed.fillPrice || executed.response?.data?.fillPrice || 0);
            const actualExitFill = reportedExitFill > 0 ? reportedExitFill : exitPrice;
            this.timelineTracker?.record?.({
                tradeId: activeEntry?.tradeId || null,
                orderId: executed.orderId || null,
                strategyId: this.strategyId,
                ruleId: rule?.id || null,
                legKey: effectiveLegKey,
                symbol: instrument.symbol,
                side: exitSide,
                quantity,
                reason,
                orderType: params.ordertype,
                status: executed.status,
                error: executed.error || null,
                triggerSetAt: eventMeta?.boundaryMs ?? null,
                tickReceivedAt: triggerAt,
                tickReceivedPerf: eventMeta?.receivedPerf ?? eventMeta?.startedPerf ?? null,
                conditionMatchedAt,
                conditionMatchedPerf,
                orderSentAt: executed.orderSentAt ?? orderSentAt,
                orderSentPerf: executed.orderSentPerf ?? orderSentPerf,
                brokerAcceptedAt: exitFillAt,
                brokerAcceptedPerf: exitFillPerf,
                fillAt: reportedExitFill > 0 ? exitFillAt : null,
                fillPerf: reportedExitFill > 0 ? exitFillPerf : null,
                triggerPrice: exitPrice,
                orderPrice: Number(params.price) || null,
                fillPrice: reportedExitFill > 0 ? reportedExitFill : null
            });
            this.emitDecision({
                action: 'EXIT',
                ruleId: rule?.id ?? null,
                legKey: effectiveLegKey,
                symbol: instrument.symbol,
                reason,
                eventKind: eventMeta?.kind || (candle ? 'tick' : 'clock'),
                candle: this.decisionCandle(candle),
                trigger: trace?.trigger || null,
                price: exitPrice,
                quantity,
                result: executed.status,
                error: executed.error || null,
                latencyMs,
                afterBoundaryMs: eventMeta?.boundaryMs != null ? Date.now() - Number(eventMeta.boundaryMs) : null,
                processingMs: processingMs(eventMeta)
            });
            if (executed.status === 'SUBMITTED' && effectiveLegKey && reason === 'ALGO_EXIT_TRIGGER'
                && rule?.exitTrigger?.mode === 'INDICATOR' && candle?.time != null) {
                this.consumedCross.set(`${effectiveLegKey}:EXIT`, candle.time);
            }

            const rules = this.ruleStore ? await this.ruleStore.list() : (rule ? [rule] : []);
            for (const item of rules) {
                let touched = false;
                for (const k of this.getLegKeys(item)) {
                    const itemActiveSym = String(this.activeEntries.get(k)?.symbol || '').toUpperCase();
                    const matchSingle = !this.isDualLegRule(item)
                        && String(item.tradingsymbol || '').toUpperCase() === symbolKey
                        && POSITION_STATES.has(this.ruleStates.get(k));
                    if (!(itemActiveSym === symbolKey || matchSingle || (effectiveLegKey && k === effectiveLegKey))) continue;
                    touched = true;
                    if (executed.status === 'SUBMITTED') {
                        if (candle?.time != null) this.lastExitedCandleTime.set(k, candle.time);
                        const exitCandleTime = candle?.time
                            ?? this.candleAggregator?.getActiveCandle?.(instrument.symbol, item.timeframe)?.time
                            ?? Math.floor(exitFillAt / 60_000) * 60;
                        this.markLegFlat(item, k, reason, actualExitFill, exitCandleTime, eventMeta?.receivedAt ?? exitFillAt, {
                            triggerPrice: exitPrice,
                            triggerAt,
                            orderSentAt,
                            fillAt: exitFillAt
                        });
                    } else {
                        this.setLegState(k, 'IN_POSITION', `EXIT_REJECTED:${executed.error || executed.status}`);
                    }
                }
                if (touched) this.syncAggregateRuleState(item);
            }
            if (executed.status === 'SUBMITTED') {
                if (typeof this.riskService?.removeStrategyPosition === 'function') {
                    this.riskService.removeStrategyPosition(instrument.symbol, this.strategyId, quantity, reason, exitPrice);
                } else {
                    this.riskService?.removePosition?.(instrument.symbol, reason, exitPrice);
                }
            }
            this.emitStatus(
                { type: 'EXIT', symbol: instrument.symbol, reason, price: exitPrice, result: executed.status, error: executed.error || null },
                reason.includes('RISK') ? reason : null
            );
            return executed;
        } finally {
            this.riskService?.releaseExit?.(symbolKey);
            if (effectiveLegKey) this.releaseLeg(effectiveLegKey);
        }
    }

    // ---------------------------------------------------------------- schedule clock

    /**
     * Clock-only schedule transition for one leg. Start / no-new-entry /
     * square-off times depend on the time of day, not on whether this leg's
     * contract happened to print a candle, so both legs of a simultaneous
     * CE+PE rule move to SCANNING together. Legs that are trading, locked or
     * disabled are left alone; signal handling owns those states.
     */
    applyScheduleState(rule, legKey, nowMinutes) {
        if (!this.isRuleActive(rule) || this.inFlightRules.has(legKey)) return false;
        const state = this.ruleStates.get(legKey) || 'WAITING_FOR_START_TIME';
        if (SCHEDULE_LOCKED_STATES.has(state)) return false;
        const { start, noEntry, squareOff } = this.getScheduleMinutes(rule);
        let next = state;
        if (nowMinutes >= squareOff) next = 'SQUARED_OFF';
        else if (nowMinutes < start) next = 'WAITING_FOR_START_TIME';
        else if (nowMinutes >= noEntry) next = 'NO_NEW_ENTRIES';
        else if (state === 'WAITING_FOR_START_TIME' || state === 'NO_NEW_ENTRIES') next = 'SCANNING_GREEN_ENTRY';
        if (next === state) return false;
        this.setLegState(legKey, next, 'SCHEDULE_CLOCK');
        return true;
    }

    /** Subscribe re-resolved CE/PE contracts (the ATM strike moves with spot). */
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

    /** Contract a leg of `rule` would buy right now (no broker order). */
    async contractForLeg(rule, legKey) {
        if (this.isDualLegRule(rule)) {
            const pair = await this.resolveBothStrikesForRule(rule, false);
            this.ensureLegSubscriptions(pair);
            return legKey.endsWith(':PE') ? pair.PE : pair.CE;
        }
        if (rule.strikeSelection?.enabled) return this.resolveSingleStrikeCached(rule);
        return this.resolveInstrument(rule);
    }

    /**
     * Time-independent entry: once inside the trading window, a scanning leg
     * buys as soon as its contract has a live price, then holds until risk
     * management or the square-off time closes it.
     */
    async tryImmediateEntries(rule) {
        if (!this.isImmediateEntry(rule) || !this.isRuleActive(rule) || this.stopAll) return false;
        let placed = false;
        for (const legKey of this.getLegKeys(rule)) {
            if (this.ruleStates.get(legKey) !== 'SCANNING_GREEN_ENTRY') continue;
            if (this.inFlightRules.has(legKey) || !this.canEnterNow(rule, legKey)) continue;
            const contract = await this.contractForLeg(rule, legKey);
            if (!contract?.symbol) continue;
            if (!(this.latestLtp(contract.symbol) > 0)) {
                if (typeof this.subscribeSymbol === 'function') {
                    void Promise.resolve(this.subscribeSymbol(contract)).catch(() => {});
                }
                continue;
            }
            const optType = legKey.endsWith(':PE') ? 'PE' : legKey.endsWith(':CE') ? 'CE' : (rule.strikeSelection?.optionType || null);
            // Filters judge the rule's own signal candles: spot for a Spot-signal rule, the leg's
            // contract for a CE+PE rule, otherwise the rule's instrument. The bar is the forming
            // candle if one exists (filterBar decides), else the last closed ones.
            const filterSymbol = rule.signalSource === 'SPOT' && rule.strikeSelection?.enabled
                ? this.getSignalSourceInstrument(rule)?.symbol
                : (this.isDualLegRule(rule) ? contract.symbol : this.signalSymbolFor(rule));
            const direction = this.legDirection(rule, optType);
            const forming = this.candleAggregator?.getActiveCandle?.(filterSymbol, rule.timeframe) || null;
            const base = { ruleId: rule.id, legKey, symbol: contract.symbol, eventKind: 'clock', candle: this.decisionCandle(forming) };
            if (this.entryNeedsHistory(rule) && !this.historyReady(filterSymbol, rule.timeframe)) {
                this.emitSkipOnce({ ...base, reason: 'HISTORY_NOT_LOADED' });
                continue;
            }
            const filters = this.entryFilterResult(rule, forming, legKey, filterSymbol, direction, { tickMode: true });
            if (!filters.ok) {
                this.emitSkipOnce({ ...base, action: 'BLOCKED', reason: 'FILTER_BLOCKED', filters: filters.values });
                continue;
            }
            await this.dispatchAlgoEntry(rule, null, {
                legKey,
                optionTypeOverride: rule.strikeSelection?.enabled ? optType : null,
                preResolvedContract: contract.token ? contract : null,
                eventMeta: { kind: 'clock', receivedAt: Date.now(), boundaryMs: null, startedPerf: performance.now() },
                trace: { trigger: { mode: rule.entryTrigger?.mode || 'IMMEDIATE' }, filters: filters.values }
            });
            placed = true;
        }
        if (placed) this.syncAggregateRuleState(rule);
        return placed;
    }

    /** Apply clock-based schedule states, time-limit square-off and time-independent entries. */
    async refreshScheduleStates(now = new Date()) {
        if (this.stopAll || this.clockRunning) return;
        this.clockRunning = true;
        try {
            this.resetDayIfNeeded(now);
            const nowMinutes = this.istMinutes(now);
            const rules = this.ruleStore ? await this.ruleStore.list() : [];
            const halted = this.riskService?.canTrade?.() === false;
            let changed = false;
            for (const rule of rules) {
                const active = this.isRuleActive(rule);
                const { squareOff } = this.getScheduleMinutes(rule);
                // Open legs: close at the time limit even if the contract stopped
                // ticking, risk is halted or the rule was switched off meanwhile.
                for (const legKey of this.getLegKeys(rule)) {
                    if (this.ruleStates.get(legKey) !== 'IN_POSITION' || this.inFlightRules.has(legKey)) continue;
                    if (this.legPositionVanished(legKey)) {
                        this.markLegFlat(rule, legKey);
                        changed = true;
                    } else if (nowMinutes >= squareOff && (this.activeEntries.has(legKey) || active)) {
                        const result = await this.dispatchAlgoExit(rule, 'SQUARE_OFF_TIME', null, null, { legKey });
                        if (result?.status === 'SKIPPED' && result.error === 'Position already closed') {
                            this.markLegFlat(rule, legKey, 'SQUARE_OFF_TIME', 0, null);
                            this.setLegState(legKey, 'SQUARED_OFF', 'SQUARE_OFF_TIME');
                        }
                        changed = true;
                    }
                }
                if (!active) {
                    if (this.isDualLegRule(rule)) this.syncAggregateRuleState(rule);
                    continue;
                }
                if (halted) {
                    for (const legKey of this.getLegKeys(rule)) {
                        if (LOCKABLE_STATES.has(this.ruleStates.get(legKey) || 'WAITING_FOR_START_TIME')) {
                            this.setLegState(legKey, 'RISK_LOCKED', 'RISK_HALTED');
                            changed = true;
                        }
                    }
                    this.syncAggregateRuleState(rule);
                    continue;
                }
                for (const legKey of this.getLegKeys(rule)) {
                    if (this.applyScheduleState(rule, legKey, nowMinutes)) changed = true;
                }
                if (this.isDualLegRule(rule)) this.syncAggregateRuleState(rule);
                if (await this.tryImmediateEntries(rule)) changed = true;
            }
            if (changed) this.emitStatus();
        } finally {
            this.clockRunning = false;
        }
    }

    startScheduleClock(intervalMs = 1_000) {
        if (this.scheduleClock) return;
        this.scheduleClock = setInterval(() => {
            void this.refreshScheduleStates().catch(() => {});
        }, intervalMs);
        this.scheduleClock.unref?.();
        void this.refreshScheduleStates().catch(() => {});
    }

    stopScheduleClock() {
        if (this.scheduleClock) clearInterval(this.scheduleClock);
        this.scheduleClock = null;
    }

    // ---------------------------------------------------------------- candle / tick events

    async processSingleLegScheduleAndSignal(args) {
        const {
            rule,
            legKey,
            optionType = null,
            preResolvedContract = null,
            signalSymbolOverride = null,
            candle,
            nowMinutes,
            tickMode,
            eventMeta = null
        } = args;
        if (this.inFlightRules.has(legKey)) {
            // A closed candle happens once: check it as soon as the order finishes, never skip it.
            if (!tickMode) this.deferredCloseChecks.set(legKey, () => this.processSingleLegScheduleAndSignal(args));
            return;
        }
        let state = this.ruleStates.get(legKey) || 'WAITING_FOR_START_TIME';
        const { start, noEntry, squareOff } = this.getScheduleMinutes(rule);

        const fallbackSym = preResolvedContract?.symbol || (!this.isDualLegRule(rule) ? rule.tradingsymbol : '');
        if (state === 'IN_POSITION' && this.legPositionVanished(legKey, fallbackSym)) {
            this.markLegFlat(rule, legKey);
            state = this.ruleStates.get(legKey);
        }

        // An open position is managed even while risk is halted: it still
        // exits at the time limit (and on a configured candle exit).
        const direction = this.legDirection(rule, optionType);
        if (state === 'IN_POSITION') {
            if (nowMinutes >= squareOff) {
                await this.dispatchAlgoExit(rule, 'SQUARE_OFF_TIME', null, candle, { legKey, eventMeta });
                this.syncAggregateRuleState(rule);
                return;
            }
            await this.tryLegExit({ rule, legKey, candle, tickMode, symbolOverride: signalSymbolOverride, direction, eventMeta });
            this.syncAggregateRuleState(rule);
            // Never exit and enter on the same tick. After an exit the leg is already back to
            // scanning; the next event (tick, candle close or the 1 s schedule clock) may enter,
            // subject to the re-entry settings.
            return;
        }

        if (this.riskService?.canTrade?.() === false) {
            if (LOCKABLE_STATES.has(state)) this.setLegState(legKey, 'RISK_LOCKED', 'RISK_HALTED');
            this.syncAggregateRuleState(rule);
            return;
        }

        if (nowMinutes >= squareOff) {
            this.setLegState(legKey, 'SQUARED_OFF', 'SQUARE_OFF_TIME');
            this.syncAggregateRuleState(rule);
            return;
        }
        if (nowMinutes < start) {
            this.setLegState(legKey, 'WAITING_FOR_START_TIME', 'BEFORE_START_TIME');
            this.syncAggregateRuleState(rule);
            return;
        }
        if (nowMinutes >= noEntry) {
            if (state !== 'MAX_TRADES_DONE') this.setLegState(legKey, 'NO_NEW_ENTRIES', 'NO_NEW_ENTRY_TIME');
            this.syncAggregateRuleState(rule);
            return;
        }
        if (state === 'WAITING_FOR_START_TIME' || state === 'NO_NEW_ENTRIES') {
            state = this.maxEntriesReached(rule, legKey) ? 'MAX_TRADES_DONE' : 'SCANNING_GREEN_ENTRY';
            this.setLegState(legKey, state, 'START_TIME');
        }

        await this.tryLegEntry({
            rule, legKey, candle, tickMode, symbolOverride: signalSymbolOverride, direction,
            optionType, preResolvedContract, eventMeta
        });
        this.syncAggregateRuleState(rule);
    }

    /**
     * Check one scanning leg for an entry on this event and place it. Order of checks:
     * history loaded -> entry rule fires -> re-entry settings -> entry filters -> order.
     * Every skip after the rule fired is reported once per candle as an algo:decision.
     */
    async tryLegEntry({ rule, legKey, candle, tickMode, symbolOverride = null, direction = 'BULLISH', optionType = null, preResolvedContract = null, eventMeta = null }) {
        if (!this.startupSynced) {
            if (!this.activeEntries.has(legKey) && !POSITION_STATES.has(this.ruleStates.get(legKey))) {
                this.setLegState(legKey, 'WAITING_BROKER_SYNC', 'STARTUP_SYNC_PENDING');
            }
            return null;
        }
        if (this.isEntriesPaused()) {
            if (!this.activeEntries.has(legKey) && !POSITION_STATES.has(this.ruleStates.get(legKey))) {
                this.setLegState(legKey, 'PAUSED', 'ENTRIES_PAUSED');
            }
            return null;
        }
        if (this.ruleStates.get(legKey) !== 'SCANNING_GREEN_ENTRY' || this.inFlightRules.has(legKey)) return null;
        if (this.maxEntriesReached(rule, legKey)) {
            this.setLegState(legKey, 'MAX_TRADES_DONE', 'MAX_ENTRIES_REACHED');
            return null;
        }
        const signalSymbol = this.signalSymbolFor(rule, candle, symbolOverride);
        const base = {
            ruleId: rule.id, legKey, symbol: preResolvedContract?.symbol || signalSymbol,
            eventKind: eventMeta?.kind || (tickMode ? 'tick' : 'close'), candle: this.decisionCandle(candle)
        };
        if (this.entryNeedsHistory(rule) && !this.historyReady(signalSymbol, rule.timeframe)) {
            this.emitSkipOnce({ ...base, reason: 'HISTORY_NOT_LOADED' });
            return null;
        }
        const trigger = {};
        if (!this.entrySignal(rule, candle, tickMode, symbolOverride, direction, trigger)) {
            this.reportConfirmWait({ rule, legKey, candle, tickMode, symbolOverride, eventMeta, trigger });
            return null;
        }
        // Never exit and enter on the same tick: an exit done while this tick was being handled
        // (e.g. a stop loss on it) means the entry waits for a tick that arrives after the exit.
        const exitTick = this.exitTickAt.get(legKey);
        if (exitTick != null && eventMeta?.receivedAt != null && exitTick >= Number(eventMeta.receivedAt)) {
            this.emitSkipOnce({ ...base, action: 'BLOCKED', reason: 'EXITED_THIS_TICK', trigger });
            return null;
        }
        const block = this.reentryBlockReason(rule, legKey, this.isImmediateEntry(rule) ? null : candle?.time);
        if (block) {
            this.emitSkipOnce({ ...base, action: 'BLOCKED', reason: block, trigger });
            return null;
        }
        const filters = this.entryFilterResult(rule, candle, legKey, symbolOverride, direction, { tickMode });
        if (!filters.ok) {
            this.emitSkipOnce({ ...base, action: 'BLOCKED', reason: 'FILTER_BLOCKED', trigger, filters: filters.values });
            return null;
        }
        return this.dispatchAlgoEntry(rule, candle, {
            legKey,
            optionTypeOverride: optionType,
            preResolvedContract,
            eventMeta,
            trace: { trigger, filters: filters.values }
        });
    }

    /** Check one open leg for a rule exit on this event and place it. */
    async tryLegExit({ rule, legKey, candle, tickMode, symbolOverride = null, direction = 'BULLISH', eventMeta = null }) {
        if (this.ruleStates.get(legKey) !== 'IN_POSITION' || this.inFlightRules.has(legKey)) return null;
        const trigger = {};
        if (!this.evaluateExit(rule, candle, tickMode, symbolOverride, direction, trigger)) {
            this.reportConfirmWait({ rule, legKey, candle, tickMode, symbolOverride, eventMeta, trigger });
            return null;
        }
        if (rule.exitTrigger?.mode === 'INDICATOR' && candle?.time != null
            && this.consumedCross.get(`${legKey}:EXIT`) === candle.time) {
            this.emitSkipOnce({
                ruleId: rule.id, legKey, symbol: this.signalSymbolFor(rule, candle, symbolOverride),
                eventKind: eventMeta?.kind || (tickMode ? 'tick' : 'close'), candle: this.decisionCandle(candle),
                action: 'BLOCKED', reason: 'CROSS_ALREADY_TRADED', trigger
            });
            return null;
        }
        if (this.needsMultiBarHistory(rule) && !this.historyReady(this.signalSymbolFor(rule, candle, symbolOverride), rule.timeframe)) {
            // Exits still act (a missed exit is worse than one judged on fewer bars); say so.
            trigger.historyLoaded = false;
        }
        return this.dispatchAlgoExit(rule, 'ALGO_EXIT_TRIGGER', null, candle, { legKey, eventMeta, trace: { trigger } });
    }

    async processSpotDualLeg(args) {
        const { rule, pair, candle, nowMinutes, tickMode, eventSymbol, eventToken, eventMeta = null } = args;
        const spotInst = this.getSpotInstrumentForUnderlying(rule.strikeSelection.underlying);
        const spotSym = String(spotInst?.symbol || '').trim().toUpperCase();
        const spotTok = String(spotInst?.token || '').trim();
        const matchesSpot = (spotSym && eventSymbol === spotSym) || (spotTok && eventToken && eventToken === spotTok);
        if (!matchesSpot) return;

        const ceKey = `${rule.id}:CE`;
        const peKey = `${rule.id}:PE`;
        if (!tickMode && (this.inFlightRules.has(ceKey) || this.inFlightRules.has(peKey))) {
            // Same as single legs: a candle close is checked once the order in flight is done.
            this.deferredCloseChecks.set(`${rule.id}:SPOT`, () => this.processSpotDualLeg(args));
            return;
        }
        const { start, noEntry, squareOff } = this.getScheduleMinutes(rule);

        for (const k of [ceKey, peKey]) {
            if (this.ruleStates.get(k) === 'IN_POSITION' && this.legPositionVanished(k)) this.markLegFlat(rule, k);
        }

        if (nowMinutes >= squareOff) {
            for (const k of [ceKey, peKey]) {
                if (this.ruleStates.get(k) === 'IN_POSITION') await this.dispatchAlgoExit(rule, 'SQUARE_OFF_TIME', null, candle, { legKey: k, eventMeta });
                else this.setLegState(k, 'SQUARED_OFF', 'SQUARE_OFF_TIME');
            }
            this.syncAggregateRuleState(rule);
            return;
        }

        if (this.riskService?.canTrade?.() === false) {
            for (const k of [ceKey, peKey]) {
                if (LOCKABLE_STATES.has(this.ruleStates.get(k) || 'WAITING_FOR_START_TIME')) this.setLegState(k, 'RISK_LOCKED', 'RISK_HALTED');
            }
            this.syncAggregateRuleState(rule);
            return;
        }

        for (const k of [ceKey, peKey]) {
            const st = this.ruleStates.get(k) || 'WAITING_FOR_START_TIME';
            if (POSITION_STATES.has(st)) continue;
            if (nowMinutes < start) this.setLegState(k, 'WAITING_FOR_START_TIME', 'BEFORE_START_TIME');
            else if (nowMinutes >= noEntry) this.setLegState(k, 'NO_NEW_ENTRIES', 'NO_NEW_ENTRY_TIME');
            else if (st === 'WAITING_FOR_START_TIME' || st === 'NO_NEW_ENTRIES') {
                this.setLegState(k, this.maxEntriesReached(rule, k) ? 'MAX_TRADES_DONE' : 'SCANNING_GREEN_ENTRY', 'START_TIME');
            }
        }

        // Each leg follows the rule exactly: CE exits on the exit rule and enters on the entry
        // rule; PE uses both rules mirrored (red for green, open = high for open = low,
        // cross down for cross up). Exits are checked first so a flip frees the other side
        // and the freed leg is checked for a new entry on this same event.
        const spotSymbol = spotInst?.symbol;
        // A leg never exits and enters on the same tick; the other leg may (a CE -> PE flip).
        const exitedNow = new Set();
        if (this.usesCandleExit(rule)) {
            for (const [k, direction] of [[ceKey, 'BULLISH'], [peKey, 'BEARISH']]) {
                const res = await this.tryLegExit({ rule, legKey: k, candle, tickMode, symbolOverride: spotSymbol, direction, eventMeta });
                if (res?.status === 'SUBMITTED') exitedNow.add(k);
            }
        }
        for (const [k, optType, direction] of [[ceKey, 'CE', 'BULLISH'], [peKey, 'PE', 'BEARISH']]) {
            if (!pair[optType] || exitedNow.has(k)) continue;
            await this.tryLegEntry({
                rule, legKey: k, candle, tickMode, symbolOverride: spotSymbol, direction,
                optionType: optType, preResolvedContract: pair[optType], eventMeta
            });
        }
        this.syncAggregateRuleState(rule);
    }

    async processCandleEvent(event) {
        if (this.stopAll) return;
        const now = event?.now ? new Date(event.now) : new Date();
        this.resetDayIfNeeded(now);

        const rules = this.getRulesSync() || (this.ruleStore ? await this.ruleStore.list() : []);
        const nowMinutes = this.istMinutes(now);
        const isClose = event?.type === 'candle:final';
        const tickMode = !isClose;
        const eventSymbol = String(event?.symbol || '').trim().toUpperCase();
        const eventToken = String(event?.symboltoken || '').trim();
        const candle = event?.candle;
        // When the tick behind this event arrived (for tick -> order latency) and, for a close,
        // the boundary it closed at.
        const eventMeta = {
            kind: isClose ? 'close' : 'tick',
            receivedAt: event?.receivedAt ?? candle?.lastUpdated ?? Date.now(),
            receivedPerf: event?.receivedPerf ?? null,
            boundaryMs: event?.boundaryMs ?? null,
            // Real (not simulated) clock, so a replay also measures processing time.
            startedPerf: performance.now()
        };

        // Past candles behind multi-bar rules: a missing load (e.g. it failed before the broker
        // login) is restarted in the background. The decision never waits for it: an entry that
        // needs history is skipped (and reported) until it is loaded; see tryLegEntry.
        if (eventSymbol && this.historicalCandleService?.getCandles) {
            const historyRules = rules.filter((r) => this.isRuleActive(r)
                && this.signalInterval(r) === event?.interval
                && this.needsMultiBarHistory(r));
            if (historyRules.length > 0) {
                const inst = this.instrumentForSymbol(event.symbol, historyRules);
                for (const tf of new Set(historyRules.map((r) => r.timeframe || event.interval))) {
                    if (inst && !this.historyReady(inst.symbol, tf)) {
                        void this.ensureSignalHistory(inst, tf).catch(() => {});
                    }
                }
            }
        }

        for (const rule of rules) {
            if (!this.isRuleActive(rule)) {
                for (const k of this.getLegKeys(rule)) {
                    if (!POSITION_STATES.has(this.ruleStates.get(k))) {
                        this.setLegState(k, 'DISABLED', 'RULE_DISABLED');
                    }
                }
                this.syncAggregateRuleState(rule);
                continue;
            }
            if (this.signalInterval(rule) !== event?.interval) continue;

            // Simultaneous BOTH (Call CE + Put PE) execution
            if (this.isDualLegRule(rule)) {
                const pair = await this.resolveBothStrikesForRule(rule, false);

                if (rule.signalSource === 'SPOT') {
                    await this.processSpotDualLeg({ rule, pair, candle, nowMinutes, tickMode, eventSymbol, eventToken, eventMeta });
                    continue;
                }

                // Default CONTRACT mode: evaluate Call (CE) candle and Put (PE) candle independently & simultaneously
                this.ensureLegSubscriptions(pair);
                // A candle on either leg advances the schedule of BOTH legs, so a
                // quiet (or just re-resolved) PE never lags behind CE.
                const legMatches = ['CE', 'PE'].some((optType) => {
                    const c = this.activeEntries.get(`${rule.id}:${optType}`) || pair[optType] || rule.resolvedContracts?.[optType];
                    const sym = String(c?.symbol || '').trim().toUpperCase();
                    const tok = String(c?.token || '').trim();
                    return (sym && eventSymbol === sym) || (tok && eventToken && eventToken === tok);
                });
                if (legMatches && this.riskService?.canTrade?.() !== false) {
                    for (const k of this.getLegKeys(rule)) this.applyScheduleState(rule, k, nowMinutes);
                    this.syncAggregateRuleState(rule);
                }
                for (const optType of ['CE', 'PE']) {
                    const legKey = `${rule.id}:${optType}`;
                    const legContract = this.activeEntries.get(legKey) || pair[optType] || rule.resolvedContracts?.[optType];
                    if (!legContract?.symbol && !legContract?.token) continue;
                    const legSym = String(legContract.symbol || '').trim().toUpperCase();
                    const legTok = String(legContract.token || '').trim();
                    const matchesLeg = (legSym && eventSymbol === legSym) || (legTok && eventToken && eventToken === legTok);
                    if (!matchesLeg) continue;

                    await this.processSingleLegScheduleAndSignal({
                        rule,
                        legKey,
                        optionType: optType,
                        preResolvedContract: pair[optType] || legContract,
                        signalSymbolOverride: legContract.symbol,
                        candle,
                        nowMinutes,
                        tickMode,
                        eventMeta
                    });
                }
                continue;
            }

            // Single-leg rule (Direct Stock/IPO or single CE / single PE)
            const signalInst = this.getSignalSourceInstrument(rule);
            const ruleSym = String(signalInst?.symbol || rule.tradingsymbol || '').trim().toUpperCase();
            const ruleTok = String(signalInst?.token || rule.symboltoken || '').trim();
            const activeSym = String(this.activeEntries.get(rule.id)?.symbol || '').trim().toUpperCase();
            if (!ruleSym && !ruleTok && !activeSym) continue;
            const matchesSym = Boolean(ruleSym && eventSymbol === ruleSym);
            const matchesTok = Boolean(ruleTok && eventToken && eventToken === ruleTok);
            // A re-resolved strike may trade a different contract than the saved
            // one; its own ticks still drive the open position.
            const matchesHeld = Boolean(activeSym && eventSymbol === activeSym && rule.signalSource !== 'SPOT');
            if (!matchesSym && !matchesTok && !matchesHeld) continue;

            await this.processSingleLegScheduleAndSignal({
                rule,
                legKey: rule.id,
                optionType: rule.strikeSelection?.enabled ? rule.strikeSelection.optionType : null,
                candle,
                nowMinutes,
                tickMode,
                eventMeta
            });
        }
        if (isClose && this.pendingConfirmChecks.length) this.runConfirmChecks();
        this.emitStatusThrottled();
    }

    // ---------------------------------------------------------------- multi-account signals

    async executeSignal(signal) {
        if (this.stopAll) throw new Error('Global trading stop is active');

        const side = String(signal.side || '').toUpperCase();
        if (!['BUY', 'SELL', 'EXIT'].includes(side)) throw new Error('Signal side must be BUY, SELL or EXIT');

        const symbol = String(signal.symbol || '').trim().toUpperCase();
        const symbolRef = this.instrumentService.getBySymbol(symbol);
        if (!symbolRef) throw new Error(`Symbol not found: ${symbol}`);

        const signalId = String(signal.signalId || crypto.createHash('sha256').update(JSON.stringify({
            symbol,
            side,
            quantity: signal.quantity || null,
            price: signal.price || null,
            timestampBucket: Math.floor(Date.now() / this.fingerprintTtlMs)
        })).digest('hex'));

        if (this.executions.has(signalId)) {
            return { ok: true, duplicate: true, signalId, results: [] };
        }

        const accounts = signal.accountIds && Array.isArray(signal.accountIds)
            ? signal.accountIds
            : Array.from(this.accountManager.accounts.keys());

        const results = [];
        for (const accountId of accounts) {
            const account = this.accountManager.accounts.get(accountId);
            if (!account || !account.enabled) continue;

            const requestedUnits = Number(signal.quantity || account.quantity);
            const brokerLotSize = Math.max(1, Number(symbolRef.lotSize || account.lotSize || 1));
            const quantity = brokerLotSize * requestedUnits;
            const latestTick = this.getLatestTicks?.()[symbolRef.symbol]?.tick;
            const price = Number(signal.price || latestTick?.ltp || 0);
            const isPaper = account.brokerRouter.isPaperMode();
            const resultRecord = {
                accountId,
                label: account.label,
                status: 'PENDING',
                quantity,
                orderId: null,
                error: null,
                at: Date.now()
            };

            if (!isPaper && !env.ENABLE_TRADING) {
                resultRecord.status = 'BLOCKED';
                resultRecord.error = 'Live trading is disabled on this server';
                results.push(resultRecord);
                continue;
            }
            if (env.MAX_ORDER_QTY > 0 && quantity > env.MAX_ORDER_QTY) {
                resultRecord.status = 'REJECTED';
                resultRecord.error = `Order quantity ${quantity} exceeds safety limit ${env.MAX_ORDER_QTY}`;
                results.push(resultRecord);
                continue;
            }
            if (env.MAX_ORDER_VALUE > 0 && price > 0 && quantity * price > env.MAX_ORDER_VALUE) {
                resultRecord.status = 'REJECTED';
                resultRecord.error = `Estimated order value exceeds safety limit ₹${env.MAX_ORDER_VALUE}`;
                results.push(resultRecord);
                continue;
            }
            if (!isPaper && !(price > 0)) {
                resultRecord.status = 'REJECTED';
                resultRecord.error = 'Automated live orders require a positive LIMIT price';
                results.push(resultRecord);
                continue;
            }

            try {
                await account.sessionManager.getValidSession().catch((error) => {
                    if (isPaper) return null;
                    throw error;
                });

                const orderParams = {
                    variety: signal.variety || 'NORMAL',
                    tradingsymbol: symbolRef.symbol,
                    symboltoken: symbolRef.token,
                    transactiontype: side === 'EXIT' ? (signal.exitSide || 'SELL') : side,
                    exchange: symbolRef.exchange,
                    ordertype: isPaper ? 'MARKET' : 'LIMIT',
                    automated: true,
                    producttype: signal.productType || 'INTRADAY',
                    duration: 'DAY',
                    price: price > 0 ? String(price) : '0',
                    squareoff: '0',
                    stoploss: '0',
                    quantity: String(quantity)
                };

                const executed = typeof this.accountManager.executeOrder === 'function' ? await this.accountManager.executeOrder({
                    accountId,
                    riskService: this.riskService,
                    bypassRisk: side === 'EXIT',
                    isExit: side === 'EXIT',
                    params: orderParams
                }) : await (async () => {
                    const response = await account.brokerRouter.placeOrder(orderParams, { isExit: side === 'EXIT' });
                    const success = Boolean(response?.status === true || response?.status === 'success' || response?.data?.orderid);
                    return { status: success ? 'SUBMITTED' : 'REJECTED', orderId: response?.data?.orderid || null, error: success ? null : (response?.message || 'Broker rejected order') };
                })();

                if (side === 'EXIT' && executed.status === 'SUBMITTED') {
                    this.riskService?.removePosition?.(symbolRef.symbol, 'SIGNAL_EXIT');
                }

                resultRecord.status = executed.status;
                resultRecord.orderId = executed.orderId;
                resultRecord.error = executed.error;
            } catch (error) {
                resultRecord.status = 'FAILED';
                resultRecord.error = error instanceof Error ? error.message : String(error);
                account.lastError = resultRecord.error;
            }
            results.push(resultRecord);
        }

        const execution = { signalId, symbol, side, at: Date.now(), results };
        this.executions.set(signalId, execution);
        setTimeout(() => this.executions.delete(signalId), this.fingerprintTtlMs * 20);
        return { ok: true, duplicate: false, signalId, results };
    }
}
