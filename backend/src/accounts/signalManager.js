import crypto from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { env } from '../config.js';
import { EventEmitter } from 'node:events';
import { evaluateIndicatorCondition, evaluateIndicatorState } from './indicatorEvaluator.js';
import { priceChartBars } from '../../../shared/indicators/chartTypes.js';
import {
    resolveOptionContract,
    resolveOptionContractByDelta,
    resolveOptionContractByStrike
} from '../services/optionStrikeService.js';

// States the clock-only schedule step must never overwrite.
const SCHEDULE_LOCKED_STATES = new Set(['IN_POSITION', 'ENTERING', 'EXITING', 'RISK_LOCKED', 'DISABLED', 'MAX_TRADES_DONE']);
// States that mean the leg holds (or is changing) a position.
const POSITION_STATES = new Set(['IN_POSITION', 'ENTERING', 'EXITING']);
// States a risk halt replaces: the ones that could still lead to a new entry.
const LOCKABLE_STATES = new Set(['WAITING_FOR_START_TIME', 'SCANNING_GREEN_ENTRY', 'NO_NEW_ENTRIES']);

const CANDLE_ENTRY_MODES = new Set(['CANDLE_GREEN_TICK', 'CANDLE_GREEN_CLOSE', 'NOWICK_GREEN_TICK', 'INDICATOR']);
const CANDLE_EXIT_MODES = new Set(['CANDLE_RED_TICK_START', 'CANDLE_RED_CLOSE', 'NOWICK_RED_TICK', 'INDICATOR']);
// Modes that act only once the candle has closed (a wick can still form while it is live).
const CLOSE_ENTRY_MODES = new Set(['CANDLE_GREEN_CLOSE']);
const CLOSE_EXIT_MODES = new Set(['CANDLE_RED_CLOSE']);

// Live automated orders must be LIMIT. A limit at exactly the last price can sit unfilled
// when price moves (the moment an exit matters most), so it is priced through the market by
// this much: the exchange still fills at the best available price, never worse than this.
export const LIVE_LIMIT_PROTECTION = 0.01;
export function marketableLimitPrice(price, side, tick = 0.05) {
    const p = Number(price);
    if (!(p > 0)) return p;
    const buy = String(side).toUpperCase() === 'BUY';
    const raw = buy ? p * (1 + LIVE_LIMIT_PROTECTION) : p * (1 - LIVE_LIMIT_PROTECTION);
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
        subscribeSymbol = null
    }) {
        super();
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
        this.executions = new Map();
        this.ruleStates = new Map();
        this.inFlightRules = new Set();
        // Candle-close checks that arrived while that leg had an order in flight; run on release.
        this.deferredCloseChecks = new Map();
        this.lastExitedCandleTime = new Map();
        this.lastFilterBlock = new Map();
        // `${symbol}:${timeframe}` -> { at, day, ok, promise }: past-candle loads for signal series.
        this.historyWarmState = new Map();
        this.lastExitAt = new Map();
        this.entriesToday = new Map();
        // Today's automated entries/exits, used to mark trades on the automation chart.
        this.tradeLog = [];
        this.tradeLogWriteQueue = Promise.resolve();
        this.activeEntries = new Map();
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
            || this.hasEntryFilters(rule)
            || ['heikin', 'renko', 'linebreak', 'pnf'].includes(rule?.chartType);
    }

    /**
     * Make sure the signal series for this symbol / timeframe holds the same past candles
     * the chart shows (broker history + live bars). Without it the indicators are computed
     * on only the bars built since the server started, so their values differ from the
     * chart and crossovers the chart shows are never seen. A failed or short load (e.g.
     * before the broker login) is retried every HISTORY_RETRY_MS instead of never again.
     */
    async ensureSignalHistory(instrument, timeframe, { allowBroker = true, waitMs = 5_000 } = {}) {
        if (!instrument?.symbol || !timeframe || !this.historicalCandleService?.getCandles) return;
        const key = `${instrument.symbol}:${timeframe}`;
        const day = istDayKey();
        const state = this.historyWarmState.get(key);
        const existing = this.candleAggregator?.getHistory?.(instrument.symbol, timeframe) || [];
        if (state?.ok && state.day === day && existing.length >= HISTORY_MIN_BARS) return;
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
        if (this.maxEntriesReached(rule, legKey)) return false;
        if (this.isImmediateEntry(rule)) {
            const last = this.lastExitAt.get(legKey);
            const delayMs = Math.max(0, Number(rule?.reentryDelaySec ?? 30)) * 1000;
            if (last && nowMs - last < delayMs) return false;
        }
        return true;
    }

    /** State for a leg that is not holding a position. */
    initialLegState(rule, legKey = rule?.id) {
        if (!this.isRuleActive(rule)) return 'DISABLED';
        if (this.riskService?.canTrade?.() === false) return 'RISK_LOCKED';
        if (this.maxEntriesReached(rule, legKey)) return 'MAX_TRADES_DONE';
        return 'WAITING_FOR_START_TIME';
    }

    /** State for a leg right after its position closed. */
    postExitState(rule, legKey, reason = '') {
        const why = String(reason || '');
        if (why === 'SQUARE_OFF_TIME') return 'SQUARED_OFF';
        if (why.includes('RISK') || this.riskService?.canTrade?.() === false) return 'RISK_LOCKED';
        if (!this.isRuleActive(rule)) return 'DISABLED';
        if (this.maxEntriesReached(rule, legKey)) return 'MAX_TRADES_DONE';
        return 'SCANNING_GREEN_ENTRY';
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
            if (parsed?.dayKey === this.dayKey && Array.isArray(parsed.tradeLog)) {
                this.tradeLog = parsed.tradeLog.slice(-500);
            }
        } catch {
            // No saved trade log for today yet
        }
    }

    persistTradeLog() {
        const filePath = this.tradeLogFilePath();
        if (!filePath) return;
        const snapshot = { dayKey: this.dayKey, tradeLog: this.tradeLog.slice(-500) };
        this.tradeLogWriteQueue = this.tradeLogWriteQueue
            .catch(() => {})
            .then(async () => {
                await mkdir(path.dirname(filePath), { recursive: true });
                await writeFile(filePath, JSON.stringify(snapshot));
            })
            .catch(() => {});
    }

    /** Remember an automated entry or exit so the UI can mark Initial & Final on the chart. */
    recordTrade({ ruleId = null, legKey = null, symbol, side, price, quantity = 0, reason = '', candleTime = null }) {
        if (!symbol) return;
        const normalizedCandleTime = Number.isFinite(Number(candleTime)) && Number(candleTime) > 0
            ? Number(candleTime)
            : null;
        this.tradeLog.push({
            ruleId: ruleId || (legKey ? String(legKey).split(':')[0] : null),
            legKey,
            symbol: String(symbol).toUpperCase(),
            side,
            price: Number(price) || 0,
            quantity: Number(quantity) || 0,
            reason,
            candleTime: normalizedCandleTime,
            time: Date.now()
        });
        if (this.tradeLog.length > 500) this.tradeLog.splice(0, this.tradeLog.length - 500);
        this.persistTradeLog();
    }

    /** Record the exit of an open leg (if it is open), using the best known price. */
    recordLegExit(legKey, reason, price = 0, candleTime = null) {
        const entry = this.activeEntries.get(legKey);
        if (!entry) return;
        const ltp = Number(this.getLatestTicks?.()?.[entry.symbol]?.tick?.ltp || 0);
        this.recordTrade({
            legKey,
            symbol: entry.symbol,
            side: entry.side === 'SELL' ? 'BUY' : 'SELL',
            price: Number(price) > 0 ? price : (ltp || entry.entryPrice),
            quantity: entry.quantity,
            reason: reason || 'EXIT',
            candleTime
        });
    }

    /** The leg's position was closed elsewhere (risk exit, manual square-off). */
    markLegFlat(rule, legKey, reason = '', exitPrice = 0, candleTime = null) {
        this.recordLegExit(legKey, reason || 'POSITION_CLOSED', exitPrice, candleTime);
        this.activeEntries.delete(legKey);
        this.lastExitAt.set(legKey, Date.now());
        this.ruleStates.set(legKey, this.postExitState(rule, legKey, reason));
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
                this.ruleStates.set(key, this.initialLegState(rule, key));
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
                this.ruleStates.set(key, this.initialLegState(rule, key));
            }
            if (this.isDualLegRule(rule)) {
                if (rule.resolvedContracts) {
                    this.resolvedLegContracts.set(rule.id, { ...rule.resolvedContracts, at: Date.now() });
                }
                this.syncAggregateRuleState(rule);
            }
            if (this.isRuleActive(rule)) void this.prepareRuleData(rule);
        }
        if (this.riskService?.on) {
            this.riskService.on('risk:force_exit', (event) => void this.handleRiskForceExit(event));
            this.riskService.on('risk:locked', (event) => this.handleRiskLocked(event));
            this.riskService.on('risk:unlocked', () => this.handleRiskUnlocked());
            this.riskService.on('risk:settings_updated', () => this.emitStatus());
        }
        this.emitStatus();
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
                if (Number(chain?.spotPrice) > 0) {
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
        this.ruleStates.set(rule.id, agg);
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
        if (this.ruleStore) await this.ruleStore.deleteRule(id);
        for (const key of [id, `${id}:CE`, `${id}:PE`, `${id}:SPOT`]) {
            this.deferredCloseChecks.delete(key);
            this.ruleStates.delete(key);
            this.activeEntries.delete(key);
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
        this.lastExitAt.clear();
        this.entriesToday.clear();
        this.tradeLog = [];
        this.persistTradeLog();
        const rules = this.ruleStore ? this.ruleStore.rules : [];
        for (const rule of rules) {
            for (const key of this.getLegKeys(rule)) {
                const state = this.ruleStates.get(key);
                if (state === 'SQUARED_OFF' || state === 'RISK_LOCKED' || state === 'MAX_TRADES_DONE') {
                    this.ruleStates.set(key, this.initialLegState(rule, key));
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
        const activeRules = rules.filter((rule) => this.isRuleActive(rule));
        return {
            stopAll: this.stopAll,
            // `enabled` is the master switch; individual rules carry their own `enabled`.
            enabled: masterEnabled,
            masterEnabled,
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
            if (LOCKABLE_STATES.has(state)) this.ruleStates.set(id, 'RISK_LOCKED');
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
        const map = new Map(history.map((bar) => [bar.time, bar]));
        map.set(candle.time, candle);
        return Array.from(map.values()).sort((a, b) => a.time - b.time);
    }

    toHeikinAshiSeries(candles) {
        const out = [];
        let prevOpen = 0;
        let prevClose = 0;
        candles.forEach((c, index) => {
            const close = (Number(c.open) + Number(c.high) + Number(c.low) + Number(c.close)) / 4;
            const open = index === 0 ? (Number(c.open) + Number(c.close)) / 2 : (prevOpen + prevClose) / 2;
            out.push({
                time: c.time,
                open,
                high: Math.max(Number(c.high ?? close), open, close),
                low: Math.min(Number(c.low ?? close), open, close),
                close,
                volume: c.volume || 0
            });
            prevOpen = open;
            prevClose = close;
        });
        return out;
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

    evaluateIndicator(rule, candle, mode, isClose = true, symbolOverride = null, conditionOverride = undefined) {
        const indicator = this.indicatorStore?.getSettings?.('default', 'default')?.settings || {};
        if (!indicator.useLiveCandle && !isClose) return false;
        const trigger = mode === 'ENTRY' ? rule.entryTrigger : rule.exitTrigger;
        const { series } = this.getChartSeriesAndBar(rule, candle, symbolOverride);
        return evaluateIndicatorCondition({
            condition: conditionOverride ?? trigger?.indicatorCondition,
            candles: series,
            indicatorSettings: indicator,
            mode
        });
    }

    /**
     * Entry filters: every enabled filter on the rule must agree with the trade direction
     * (BULLISH for a normal / CE entry, BEARISH for the PE side of a Spot flip) on the same
     * symbol, timeframe and chart type the rule trades on. Otherwise the entry is skipped
     * and the rule keeps scanning.
     */
    passesEntryFilters(rule, candle, legKey, symbolOverride = null, direction = 'BULLISH') {
        const filters = (Array.isArray(rule?.entryFilters) ? rule.entryFilters : []).filter((f) => f?.indicator && f.enabled !== false);
        if (!filters.length) return true;
        const indicator = this.indicatorStore?.getSettings?.('default', 'default')?.settings || {};
        const { series } = this.getChartSeriesAndBar(rule, candle, symbolOverride);
        const blocked = filters.filter((f) => !evaluateIndicatorState({
            indicator: f.indicator,
            candles: series,
            indicatorSettings: indicator,
            direction
        })).map((f) => f.indicator);
        const reason = blocked.length ? `${blocked.join(', ')} not ${direction.toLowerCase()}` : null;
        // Tell the UI once per change, not on every tick.
        if (this.lastFilterBlock.get(legKey) !== reason) {
            this.lastFilterBlock.set(legKey, reason);
            if (reason) this.emitStatus({ type: 'FILTER_BLOCKED', ruleId: rule.id, legKey, symbol: symbolOverride || rule.tradingsymbol }, `Entry skipped: ${reason}`);
        }
        return blocked.length === 0;
    }

    isBullishBar(chartType, activeBar, prevBar, buffer) {
        // No bar yet (e.g. price has not moved one Renko box): nothing to act on.
        if (!activeBar) return false;
        const close = Number(activeBar.close);
        const isLineCurve = ['line', 'area', 'baseline', 'histogram', 'mountain', 'step'].includes(chartType);
        const ref = isLineCurve && prevBar ? Number(prevBar.close) : Number(activeBar.open);
        return buffer > 0 ? close >= ref + buffer : close > ref;
    }

    isBearishBar(chartType, activeBar, prevBar, buffer) {
        if (!activeBar) return false;
        const close = Number(activeBar.close);
        const isLineCurve = ['line', 'area', 'baseline', 'histogram', 'mountain', 'step'].includes(chartType);
        const ref = isLineCurve && prevBar ? Number(prevBar.close) : Number(activeBar.open);
        return buffer > 0 ? close <= ref - buffer : close < ref;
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
    candleTriggerFires(rule, trigger, closeModes, noWickMode, candle, tickMode, symbolOverride, direction) {
        if (closeModes.has(trigger.mode) !== !tickMode) return false;
        const buffer = Math.max(0, Number(trigger.tickBufferPoints || 0));
        const { chartType, activeBar, prevBar } = this.getChartSeriesAndBar(rule, candle, symbolOverride);
        const bullish = direction !== 'BEARISH';
        if (!(bullish ? this.isBullishBar(chartType, activeBar, prevBar, buffer) : this.isBearishBar(chartType, activeBar, prevBar, buffer))) return false;
        if (trigger.mode === noWickMode) {
            // No-wick (marubozu): no shadow on either side. Green: open = low and close = high;
            // red: open = high and close = low. Live, the price must be at the candle's extreme now.
            return this.hasNoLowerWick(activeBar, trigger.wickTolerancePoints)
                && this.hasNoUpperWick(activeBar, trigger.wickTolerancePoints);
        }
        return true;
    }

    /**
     * Entry signal. direction BULLISH is the rule as written (CE / stock buy on a green bar);
     * BEARISH is its mirror for a PE bought on spot candles (red bar, open = high, cross down...).
     */
    evaluateEntry(rule, candle, tickMode, legKey = rule.id, symbolOverride = null, direction = 'BULLISH') {
        const trigger = rule.entryTrigger || {};
        if (this.isImmediateEntry(rule)) return true;
        if (!this.isValidCandle(candle)) return false;
        if (candle.time != null && this.lastExitedCandleTime.get(legKey ?? rule.id) === candle.time) {
            return false;
        }
        if (trigger.mode === 'INDICATOR') {
            const condition = direction === 'BEARISH'
                ? mirrorIndicatorCondition(trigger.indicatorCondition || 'SMA_CROSS_UP')
                : trigger.indicatorCondition;
            return this.evaluateIndicator(rule, candle, 'ENTRY', !tickMode, symbolOverride, condition);
        }
        return this.candleTriggerFires(rule, trigger, CLOSE_ENTRY_MODES, 'NOWICK_GREEN_TICK', candle, tickMode, symbolOverride, direction);
    }

    /**
     * Exit signal for a position taken in `positionDirection`: a BULLISH position (CE / stock)
     * exits on the rule as written (red bar...), a BEARISH one (PE on spot) on its mirror.
     */
    evaluateExit(rule, candle, tickMode, symbolOverride = null, positionDirection = 'BULLISH') {
        if (!this.usesCandleExit(rule)) return false;
        if (!this.isValidCandle(candle)) return false;
        const trigger = rule.exitTrigger || {};
        if (trigger.mode === 'INDICATOR') {
            const condition = positionDirection === 'BEARISH'
                ? mirrorIndicatorCondition(trigger.indicatorCondition || 'SMA_CROSS_DOWN')
                : trigger.indicatorCondition;
            return this.evaluateIndicator(rule, candle, 'EXIT', !tickMode, symbolOverride, condition);
        }
        const barDirection = positionDirection === 'BEARISH' ? 'BULLISH' : 'BEARISH';
        return this.candleTriggerFires(rule, trigger, CLOSE_EXIT_MODES, 'NOWICK_RED_TICK', candle, tickMode, symbolOverride, barDirection);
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

    async placeViaRouter(params) {
        if (!this.primaryRouter) return { status: 'REJECTED', error: 'Broker router unavailable' };
        const response = await this.primaryRouter.placeOrder(params);
        const ok = Boolean(response?.status === true || response?.status === 'success' || response?.data?.orderid);
        return {
            status: ok ? 'SUBMITTED' : 'REJECTED',
            orderId: response?.data?.orderid || null,
            error: ok ? null : (response?.message || 'Broker rejected order'),
            response
        };
    }

    async dispatchAlgoEntry(rule, candle, { legKey = rule.id, optionTypeOverride = null, preResolvedContract = null } = {}) {
        // Claim the leg before any await so a tick and the clock cannot both enter.
        if (this.inFlightRules.has(legKey)) {
            return { status: 'SKIPPED', error: 'Order already in flight' };
        }
        if (this.stopAll) return { status: 'SKIPPED', error: 'Global trading stop is active' };
        if (!this.canEnterNow(rule, legKey)) {
            return { status: 'SKIPPED', error: 'Re-entry delay or daily trade limit' };
        }
        this.inFlightRules.add(legKey);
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
                this.ruleStates.set(legKey, this.riskService?.canTrade?.() === false ? 'RISK_LOCKED' : 'SCANNING_GREEN_ENTRY');
                this.syncAggregateRuleState(rule);
                this.emitStatus({ type: 'RISK_BLOCKED', symbol: instrument.symbol }, sizing?.reason || 'RISK_BLOCKED');
                return { status: 'RISK_BLOCKED', error: sizing?.reason };
            }

            this.ruleStates.set(legKey, 'ENTERING');
            this.syncAggregateRuleState(rule);
            const isPaper = this.isPaperTarget(targetAccountId);
            const params = {
                variety: 'NORMAL',
                tradingsymbol: instrument.symbol,
                symboltoken: instrument.token,
                transactiontype: 'BUY',
                exchange: instrument.exchange,
                ordertype: isPaper ? 'MARKET' : 'LIMIT',
                automated: true,
                producttype: 'INTRADAY',
                duration: 'DAY',
                price: String(isPaper ? entryPrice : marketableLimitPrice(entryPrice, 'BUY')),
                squareoff: '0',
                stoploss: sizing.stopLoss ? String(sizing.stopLoss) : '0',
                quantity: String(sizing.units),
                ...(isPaper ? this.orderMeta(instrument) : {})
            };

            let executed;
            try {
                executed = typeof this.accountManager?.executeOrder === 'function'
                    ? await this.accountManager.executeOrder({
                        accountId: targetAccountId,
                        primaryRouter: this.primaryRouter,
                        riskService: this.riskService,
                        params
                    })
                    : await this.placeViaRouter(params);
            } catch (error) {
                executed = { status: 'REJECTED', error: error instanceof Error ? error.message : String(error) };
            }

            if (executed.status === 'SUBMITTED') {
                this.ruleStates.set(legKey, 'IN_POSITION');
                this.entriesToday.set(legKey, (this.entriesToday.get(legKey) || 0) + 1);
                this.activeEntries.set(legKey, {
                    symbol: instrument.symbol,
                    token: instrument.token,
                    exchange: instrument.exchange,
                    exchangeType: instrument.exchangeType,
                    lotSize: instrument.lotSize,
                    side: 'BUY',
                    quantity: sizing.units,
                    entryPrice,
                    enteredAt: Date.now(),
                    accountId: targetAccountId
                });
                const entryCandleTime = candle?.time
                    ?? this.candleAggregator?.getActiveCandle?.(instrument.symbol, rule.timeframe)?.time
                    ?? null;
                this.recordTrade({
                    ruleId: rule.id,
                    legKey,
                    symbol: instrument.symbol,
                    side: 'BUY',
                    price: entryPrice,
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
                        accountId: targetAccountId || 'PRIMARY'
                    });
                }
            } else {
                this.ruleStates.set(legKey, 'SCANNING_GREEN_ENTRY');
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

    async dispatchAlgoExit(ruleOrSymbol, reason = 'ALGO_EXIT', accountId = null, candle = null, { legKey = null } = {}) {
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

        const quantity = Math.max(1, Number(position?.quantity || instrument.lotSize || 1));
        if (effectiveLegKey) {
            this.inFlightRules.add(effectiveLegKey);
            this.ruleStates.set(effectiveLegKey, 'EXITING');
            if (rule) this.syncAggregateRuleState(rule);
        }

        try {
            const params = {
                variety: 'NORMAL',
                tradingsymbol: instrument.symbol,
                symboltoken: instrument.token,
                transactiontype: exitSide,
                exchange: instrument.exchange,
                ordertype: isPaper ? 'MARKET' : 'LIMIT',
                automated: true,
                producttype: position?.productType || 'INTRADAY',
                duration: 'DAY',
                price: exitPrice > 0 ? String(isPaper ? exitPrice : marketableLimitPrice(exitPrice, exitSide)) : '0',
                squareoff: '0',
                stoploss: '0',
                quantity: String(quantity),
                ...(isPaper ? this.orderMeta(instrument) : {})
            };

            let executed;
            try {
                executed = typeof this.accountManager?.executeOrder === 'function'
                    ? await this.accountManager.executeOrder({
                        accountId: targetAccountId,
                        primaryRouter: this.primaryRouter,
                        riskService: this.riskService,
                        bypassRisk: true,
                        isExit: true,
                        params
                    })
                    : await this.placeViaRouter(params);
            } catch (error) {
                executed = { status: 'REJECTED', error: error instanceof Error ? error.message : String(error) };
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
                            ?? null;
                        this.markLegFlat(item, k, reason, exitPrice, exitCandleTime);
                    } else {
                        this.ruleStates.set(k, 'IN_POSITION');
                    }
                }
                if (touched) this.syncAggregateRuleState(item);
            }
            if (executed.status === 'SUBMITTED') {
                this.riskService?.removePosition?.(instrument.symbol, reason, exitPrice);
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
        this.ruleStates.set(legKey, next);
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
            await this.dispatchAlgoEntry(rule, null, {
                legKey,
                optionTypeOverride: rule.strikeSelection?.enabled ? optType : null,
                preResolvedContract: contract.token ? contract : null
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
                            this.activeEntries.delete(legKey);
                            this.ruleStates.set(legKey, 'SQUARED_OFF');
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
                            this.ruleStates.set(legKey, 'RISK_LOCKED');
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
            tickMode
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
                await this.dispatchAlgoExit(rule, 'SQUARE_OFF_TIME', null, candle, { legKey });
            } else if (this.evaluateExit(rule, candle, tickMode, signalSymbolOverride, direction)) {
                await this.dispatchAlgoExit(rule, 'ALGO_EXIT_TRIGGER', null, candle, { legKey });
            }
            this.syncAggregateRuleState(rule);
            return;
        }

        if (this.riskService?.canTrade?.() === false) {
            if (LOCKABLE_STATES.has(state)) this.ruleStates.set(legKey, 'RISK_LOCKED');
            this.syncAggregateRuleState(rule);
            return;
        }

        if (nowMinutes >= squareOff) {
            this.ruleStates.set(legKey, 'SQUARED_OFF');
            this.syncAggregateRuleState(rule);
            return;
        }
        if (nowMinutes < start) {
            this.ruleStates.set(legKey, 'WAITING_FOR_START_TIME');
            this.syncAggregateRuleState(rule);
            return;
        }
        if (nowMinutes >= noEntry) {
            if (state !== 'MAX_TRADES_DONE') this.ruleStates.set(legKey, 'NO_NEW_ENTRIES');
            this.syncAggregateRuleState(rule);
            return;
        }
        if (state === 'WAITING_FOR_START_TIME' || state === 'NO_NEW_ENTRIES') {
            state = this.maxEntriesReached(rule, legKey) ? 'MAX_TRADES_DONE' : 'SCANNING_GREEN_ENTRY';
            this.ruleStates.set(legKey, state);
        }

        if (state === 'SCANNING_GREEN_ENTRY' && this.canEnterNow(rule, legKey)) {
            if (this.evaluateEntry(rule, candle, tickMode, legKey, signalSymbolOverride, direction)
                && this.passesEntryFilters(rule, candle, legKey, signalSymbolOverride, direction)) {
                await this.dispatchAlgoEntry(rule, candle, {
                    legKey,
                    optionTypeOverride: optionType,
                    preResolvedContract
                });
            }
        } else if (state === 'SCANNING_GREEN_ENTRY' && this.maxEntriesReached(rule, legKey)) {
            this.ruleStates.set(legKey, 'MAX_TRADES_DONE');
        }
        this.syncAggregateRuleState(rule);
    }

    async processSpotDualLeg(args) {
        const { rule, pair, candle, nowMinutes, tickMode, eventSymbol, eventToken } = args;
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
                if (this.ruleStates.get(k) === 'IN_POSITION') await this.dispatchAlgoExit(rule, 'SQUARE_OFF_TIME', null, candle, { legKey: k });
                else this.ruleStates.set(k, 'SQUARED_OFF');
            }
            this.syncAggregateRuleState(rule);
            return;
        }

        if (this.riskService?.canTrade?.() === false) {
            for (const k of [ceKey, peKey]) {
                if (LOCKABLE_STATES.has(this.ruleStates.get(k) || 'WAITING_FOR_START_TIME')) this.ruleStates.set(k, 'RISK_LOCKED');
            }
            this.syncAggregateRuleState(rule);
            return;
        }

        for (const k of [ceKey, peKey]) {
            const st = this.ruleStates.get(k) || 'WAITING_FOR_START_TIME';
            if (POSITION_STATES.has(st)) continue;
            if (nowMinutes < start) this.ruleStates.set(k, 'WAITING_FOR_START_TIME');
            else if (nowMinutes >= noEntry) this.ruleStates.set(k, 'NO_NEW_ENTRIES');
            else if (st === 'WAITING_FOR_START_TIME' || st === 'NO_NEW_ENTRIES') {
                this.ruleStates.set(k, this.maxEntriesReached(rule, k) ? 'MAX_TRADES_DONE' : 'SCANNING_GREEN_ENTRY');
            }
        }

        const canScan = (k, optType) => this.ruleStates.get(k) === 'SCANNING_GREEN_ENTRY'
            && this.canEnterNow(rule, k)
            && (this.isImmediateEntry(rule) || this.lastExitedCandleTime.get(k) !== candle?.time)
            && Boolean(pair[optType]);

        if (this.isImmediateEntry(rule)) {
            if (canScan(ceKey, 'CE') && this.passesEntryFilters(rule, candle, ceKey, spotInst?.symbol, 'BULLISH')) {
                await this.dispatchAlgoEntry(rule, candle, { legKey: ceKey, optionTypeOverride: 'CE', preResolvedContract: pair.CE });
            }
            if (canScan(peKey, 'PE') && this.passesEntryFilters(rule, candle, peKey, spotInst?.symbol, 'BEARISH')) {
                await this.dispatchAlgoEntry(rule, candle, { legKey: peKey, optionTypeOverride: 'PE', preResolvedContract: pair.PE });
            }
            this.syncAggregateRuleState(rule);
            return;
        }

        // Each leg follows the rule exactly: CE exits on the exit rule and enters on the entry
        // rule; PE uses both rules mirrored (red for green, open = high for open = low,
        // cross down for cross up). Exits are checked first so a flip frees the other side.
        const spotSymbol = spotInst?.symbol;
        if (this.usesCandleExit(rule)) {
            if (this.ruleStates.get(ceKey) === 'IN_POSITION' && this.evaluateExit(rule, candle, tickMode, spotSymbol, 'BULLISH')) {
                await this.dispatchAlgoExit(rule, 'ALGO_EXIT_TRIGGER', null, candle, { legKey: ceKey });
            }
            if (this.ruleStates.get(peKey) === 'IN_POSITION' && this.evaluateExit(rule, candle, tickMode, spotSymbol, 'BEARISH')) {
                await this.dispatchAlgoExit(rule, 'ALGO_EXIT_TRIGGER', null, candle, { legKey: peKey });
            }
        }
        if (canScan(ceKey, 'CE')
            && this.evaluateEntry(rule, candle, tickMode, ceKey, spotSymbol, 'BULLISH')
            && this.passesEntryFilters(rule, candle, ceKey, spotSymbol, 'BULLISH')) {
            await this.dispatchAlgoEntry(rule, candle, { legKey: ceKey, optionTypeOverride: 'CE', preResolvedContract: pair.CE });
        }
        if (canScan(peKey, 'PE')
            && this.evaluateEntry(rule, candle, tickMode, peKey, spotSymbol, 'BEARISH')
            && this.passesEntryFilters(rule, candle, peKey, spotSymbol, 'BEARISH')) {
            await this.dispatchAlgoEntry(rule, candle, { legKey: peKey, optionTypeOverride: 'PE', preResolvedContract: pair.PE });
        }
        this.syncAggregateRuleState(rule);
    }

    async processCandleEvent(event) {
        if (this.stopAll) return;
        const now = event?.now ? new Date(event.now) : new Date();
        this.resetDayIfNeeded(now);

        const rules = this.ruleStore ? await this.ruleStore.list() : [];
        const nowMinutes = this.istMinutes(now);
        const isClose = event?.type === 'candle:final';
        const tickMode = !isClose;
        const eventSymbol = String(event?.symbol || '').trim().toUpperCase();
        const eventToken = String(event?.symboltoken || '').trim();
        const candle = event?.candle;

        // Before a close is judged, make sure the series behind it holds the chart's past
        // candles (a load that failed at startup, e.g. before the broker login, is retried here).
        if (isClose && eventSymbol) {
            const historyRules = rules.filter((r) => this.isRuleActive(r)
                && this.signalInterval(r) === event?.interval
                && this.needsMultiBarHistory(r));
            if (historyRules.length > 0) {
                const inst = this.instrumentForSymbol(event.symbol, historyRules);
                if (inst) await this.ensureSignalHistory(inst, event.interval);
            }
        }

        for (const rule of rules) {
            if (!this.isRuleActive(rule)) {
                for (const k of this.getLegKeys(rule)) {
                    if (!POSITION_STATES.has(this.ruleStates.get(k))) {
                        this.ruleStates.set(k, 'DISABLED');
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
                    await this.processSpotDualLeg({ rule, pair, candle, nowMinutes, tickMode, eventSymbol, eventToken });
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
                        tickMode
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
                tickMode
            });
        }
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
