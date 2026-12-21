import { EventEmitter } from 'node:events';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { env } from '../config.js';
import { isDebugEnabled, logDebug, logInfo, logWarn } from '../logger.js';
import { heikinAshiBars } from '../../../shared/indicators/chartTypes.js';
import { candleDirection } from '../../../shared/indicators/candleColor.js';
import { evaluateIndicatorState } from './indicatorEvaluator.js';
import { marketableLimitPrice } from './signalManager.js';
import {
    resolveOptionContract,
    resolveOptionContractByDelta,
    resolveOptionContractByStrike
} from '../services/optionStrikeService.js';
import { HA_HOLD_STRATEGY_ID } from './haHoldRuleStore.js';

export const HA_HOLD_PHASES = {
    PRE_ARM: 'PRE_ARM',
    HOLD: 'HOLD',
    NORMAL: 'NORMAL'
};

export const HA_HOLD_EXIT_REASONS = {
    PREARM_RED: 'HA_PREARM_RED',
    SL_HIT: 'SL_HIT',
    HOLD_COST_RED: 'HA_HOLD_COST_RED',
    RED_AFTER_COST: 'HA_HOLD_RED_AFTER_COST',
    POSTCOST_SL: 'HA_POSTCOST_SL',
    PROFIT_LOCK_EXIT: 'PROFIT_LOCK_EXIT',
    SQUARE_OFF_TIME: 'SQUARE_OFF_TIME',
    UNIVERSAL_PROFIT: 'HA_UNIVERSAL_PROFIT'
};

// Flat legs after Algo 2's universal profit was reached: no new entry until the next day.
export const PROFIT_TARGET_DONE = 'PROFIT_TARGET_DONE';
const CAPITAL_RETRY_MS = 30_000;

const POSITION_STATES = new Set(['IN_POSITION', 'ENTERING', 'EXITING']);
const SCHEDULE_LOCKED_STATES = new Set(['IN_POSITION', 'ENTERING', 'EXITING', 'RISK_LOCKED', 'DISABLED', 'MAX_TRADES_DONE', PROFIT_TARGET_DONE]);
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

const round2 = (n) => Math.round(Number(n) * 100) / 100;

/** Realized P&L of a trade log: each BUY paired with the next SELL of the same leg. */
export function realizedPnlFromTradeLog(tradeLog) {
    const open = new Map();
    let pnl = 0;
    for (const row of Array.isArray(tradeLog) ? tradeLog : []) {
        const key = String(row?.legKey || row?.ruleId || '');
        if (row?.side === 'BUY') open.set(key, row);
        else if (row?.side === 'SELL' && open.has(key)) {
            const buy = open.get(key);
            open.delete(key);
            pnl += (Number(row.price) - Number(buy.price)) * Number(buy.quantity || row.quantity || 0);
        }
    }
    return round2(pnl);
}

/**
 * Purely visual display colour for logging/UI.
 * NEVER read by any entry, phase, or exit decision!
 */
export function computeHaHoldDisplayColor(trueColor, phase, holdDisplayMode = 'REAL_WITH_SHADING') {
    if (phase === HA_HOLD_PHASES.HOLD && holdDisplayMode === 'PAINT_GREEN') {
        return 'green';
    }
    return trueColor || 'neutral';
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
        stateFile = null
    } = {}) {
        super();
        this.strategyId = HA_HOLD_STRATEGY_ID;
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
        this.dayKey = istDayKey();
        this.ruleStates = new Map();
        this.inFlightRules = new Set();
        this.activeEntries = new Map(); // legKey -> position with phase state
        this.lastExitedCandleTime = new Map();
        this.lastExitAt = new Map();
        this.entriesToday = new Map();
        this.tradeLog = [];
        this.holdRanges = []; // { ruleId, legKey, symbol, startTime, endTime }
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
        // Algo 2 universal profit (strategy-wide, per IST day)
        this.realizedPnlToday = 0;
        this.universalHit = null; // { at, pnl, target, mode, value } once reached today
        this.dayCapital = null; // { day, value } trading capital for a % target
        this.capitalLoading = null;
        this.lastCapitalAttempt = 0;
        this.capitalWarned = false;
        this.enforcingUniversal = false;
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
            if (this.isRuleActive(rule)) void this.prepareRuleData(rule);
        }
        if (this.riskService?.on) {
            this.riskService.on('risk:force_exit', (event) => void this.handleRiskForceExit(event));
            this.riskService.on('risk:locked', (event) => this.handleRiskLocked(event));
            this.riskService.on('risk:unlocked', () => this.handleRiskUnlocked());
            this.riskService.on('risk:fill_confirmed', (event) => this.handleFillConfirmed(event));
        }
        this.emitStatus();
    }

    async loadPersistedState() {
        if (!this.stateFile) return;
        try {
            const parsed = JSON.parse(await readFile(this.stateFile, 'utf8'));
            if (parsed?.dayKey !== this.dayKey) return;
            if (Array.isArray(parsed.tradeLog)) this.tradeLog = parsed.tradeLog.slice(-500);
            if (Array.isArray(parsed.holdRanges)) this.holdRanges = parsed.holdRanges.slice(-200);
            if (parsed.entriesToday && typeof parsed.entriesToday === 'object') {
                this.entriesToday = new Map(Object.entries(parsed.entriesToday).map(([k, v]) => [k, Number(v) || 0]));
            }
            this.realizedPnlToday = Number.isFinite(Number(parsed.realizedPnlToday))
                ? Number(parsed.realizedPnlToday)
                : realizedPnlFromTradeLog(this.tradeLog);
            this.universalHit = parsed.universalHit && typeof parsed.universalHit === 'object' ? parsed.universalHit : null;
            if (parsed.activeEntries && typeof parsed.activeEntries === 'object') {
                for (const [legKey, entry] of Object.entries(parsed.activeEntries)) {
                    if (!entry?.symbol) continue;
                    this.activeEntries.set(legKey, { ...entry });
                    // Re-register with riskService if not already present so global exits cover restored positions
                    if (this.riskService && !this.riskService.positions?.has(String(entry.symbol).toUpperCase())) {
                        this.riskService.registerEntry?.({
                            symbol: entry.symbol,
                            side: entry.side || 'BUY',
                            quantity: entry.quantity,
                            entryPrice: entry.costPrice || entry.entryPrice,
                            exchange: entry.exchange || 'NFO',
                            token: entry.token || '',
                            productType: 'INTRADAY',
                            accountId: entry.accountId || 'PRIMARY',
                            strategyId: this.strategyId,
                            ruleId: entry.ruleId || legKey.split(':')[0],
                            legId: legKey,
                            manageOwnStops: true
                        });
                    }
                }
            }
        } catch {
            // No saved state for today yet
        }
    }

    persistState() {
        if (!this.stateFile) return Promise.resolve();
        const payload = {
            version: 1,
            strategyId: this.strategyId,
            dayKey: this.dayKey,
            updatedAt: new Date().toISOString(),
            activeEntries: Object.fromEntries(this.activeEntries.entries()),
            entriesToday: Object.fromEntries(this.entriesToday.entries()),
            tradeLog: this.tradeLog.slice(-500),
            holdRanges: this.holdRanges.slice(-200),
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
        return {
            start: this.parseTime(rule?.schedule?.startTime, 9 * 60 + 20),
            noEntry: this.parseTime(rule?.schedule?.noNewEntryAfter, 14 * 60 + 45),
            squareOff: this.parseTime(rule?.schedule?.squareOffTime, 15 * 60 + 15)
        };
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
        if (this.universalHit) return PROFIT_TARGET_DONE;
        if (this.riskService?.canTrade?.() === false) return 'RISK_LOCKED';
        if (this.maxEntriesReached(rule, legKey)) return 'MAX_TRADES_DONE';
        return 'WAITING_FOR_START_TIME';
    }

    postExitState(rule, legKey, reason = '') {
        const why = String(reason || '');
        if (why === 'SQUARE_OFF_TIME') return 'SQUARED_OFF';
        if (why.includes('RISK') || why === 'UNIVERSAL_EXIT' || this.riskService?.canTrade?.() === false) return 'RISK_LOCKED';
        if (!this.isRuleActive(rule)) return 'DISABLED';
        if (this.universalHit) return PROFIT_TARGET_DONE;
        if (this.maxEntriesReached(rule, legKey)) return 'MAX_TRADES_DONE';
        return 'SCANNING_GREEN_ENTRY';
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
        this.holdRanges = [];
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

    // ---------------------------------------------------------------- instrument & strike helpers (shared services)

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
                if (Number(chain?.spotPrice) > 0) spotPrice = Number(chain.spotPrice);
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
        if (rule?.strikeSelection?.enabled && rule?.signalSource === 'SPOT') {
            return this.getSpotInstrumentForUnderlying(rule.strikeSelection.underlying);
        }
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

    // ---------------------------------------------------------------- Heikin-Ashi true computation (NEVER display color!)

    buildSeries(symbol, candle = null) {
        const history = this.candleAggregator?.getHistory?.(symbol, TICK_INTERVAL) || [];
        const active = candle || this.candleAggregator?.getActiveCandle?.(symbol, TICK_INTERVAL) || null;
        if (!active || active.time == null) return history;
        if (!history.length) return [active];
        const map = new Map(history.map((bar) => [bar.time, bar]));
        map.set(active.time, active);
        return Array.from(map.values()).sort((a, b) => a.time - b.time);
    }

    /**
     * Computes the TRUE Heikin-Ashi series and bar color using the exact shared
     * `heikinAshiBars` and `candleDirection` functions used by the chart.
     */
    computeTrueHa(symbol, candle = null, buffer = 0) {
        const rawSeries = this.buildSeries(symbol, candle);
        if (!rawSeries.length) return { haSeries: [], bar: null, color: null };
        const haSeries = heikinAshiBars(rawSeries);
        const bar = haSeries[haSeries.length - 1] || null;
        const color = bar ? (candleDirection(bar, { chartType: 'heikin', buffer }) || 'neutral') : null;
        return { haSeries, bar, color };
    }

    /** Direction a leg reads signal candles: PE on SPOT source is mirrored (bearish index = bullish PE). */
    isMirroredPe(rule, optionType) {
        return Boolean(
            rule?.strikeSelection?.enabled
            && rule?.signalSource === 'SPOT'
            && String(optionType || '').toUpperCase() === 'PE'
        );
    }

    /** True if the HA bar is an entry-direction candle (green normally, red on index for mirrored PE). */
    isHaEntryColor(trueColor, mirroredPe) {
        return mirroredPe ? trueColor === 'red' : trueColor === 'green';
    }

    /** True if the HA bar is an exit-direction candle (red normally, green on index for mirrored PE). */
    isHaExitColor(trueColor, mirroredPe) {
        return mirroredPe ? trueColor === 'green' : trueColor === 'red';
    }

    checkOptionalEntryFilters(rule, signalSymbol, candle, mirroredPe, tickMode) {
        const filters = (rule?.entryFilters || []).filter((f) => f?.enabled !== false);
        if (filters.length === 0) return { ok: true, values: null };
        const { haSeries } = this.computeTrueHa(signalSymbol, candle, 0);
        const series = rule.filterBar === 'closed' && tickMode && haSeries.length > 1
            ? haSeries.slice(0, -1)
            : haSeries;
        const indicatorSettings = this.indicatorStore?.getSettings?.('default', 'default')?.settings || {};
        const want = mirroredPe ? 'BEARISH' : 'BULLISH';
        const values = {};
        for (const f of filters) {
            const res = evaluateIndicatorState({
                indicator: f.indicator,
                candles: series,
                indicatorSettings,
                direction: want
            });
            values[f.indicator] = res?.state || 'NEUTRAL';
            if (!res?.ok) return { ok: false, values };
        }
        return { ok: true, values };
    }

    // ---------------------------------------------------------------- structured logging (Requirement 6)

    logEvaluation({
        level = 'debug',
        nowMs = Date.now(),
        ltp = 0,
        entry = null,
        rule = null,
        legKey = null,
        symbol = '',
        haBar = null,
        trueColor = null,
        decision = 'HOLD',
        reason = ''
    }) {
        if (level === 'debug' && !isDebugEnabled()) return null;
        const phase = entry?.phase || 'FLAT';
        const holdDisplayMode = rule?.haHold?.holdDisplayMode || entry?.holdDisplayMode || 'REAL_WITH_SHADING';
        const displayColor = computeHaHoldDisplayColor(trueColor, phase, holdDisplayMode);
        const record = {
            istTime: istClockMs(nowMs),
            ts: nowMs,
            ltp: Number(ltp || 0),
            phase,
            costPrice: entry?.costPrice ?? null,
            costLevel: entry?.costLevel ?? null,
            armLevel: entry?.armLevel ?? null,
            ha: haBar ? {
                time: haBar.time,
                open: Number(haBar.open.toFixed(4)),
                high: Number(haBar.high.toFixed(4)),
                low: Number(haBar.low.toFixed(4)),
                close: Number(haBar.close.toFixed(4)),
                color: trueColor || 'neutral'
            } : null,
            displayColor,
            decision,
            reason,
            strategyId: this.strategyId,
            ruleId: rule?.id || entry?.ruleId || null,
            legId: legKey,
            symbol
        };
        if (level === 'info') {
            logInfo(`HA_HOLD ${decision} ${legKey || ''} ${symbol} [${phase}] ltp=${record.ltp} reason=${reason}`, record);
            this.emit('haHold:decision', record);
        } else {
            logDebug(`HA_HOLD TICK ${legKey || ''} ${symbol} [${phase}] ltp=${record.ltp}`, record);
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
                throw new Error('Configure and save at least one HA Hold rule before turning automation ON.');
            }
            if (!configured.some((r) => r.enabled)) {
                for (const rule of configured) {
                    await this.ruleStore.saveRule({ ...rule, enabled: true }, { liveTradingEnabled: env.ENABLE_TRADING });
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
            if (this.isRuleActive(rule)) void this.prepareRuleData(rule);
        }
        this.emitStatus();
        return this.getStatus();
    }

    async saveSettings(patch = {}) {
        if (!this.ruleStore) throw new Error('HA Hold rule store unavailable');
        const before = JSON.stringify(this.universalProfitSettings());
        await this.ruleStore.saveSettings(patch);
        // A changed universal profit (raised, switched to %, or off) lets Algo 2 trade again
        // today; it is checked again against the new target on the next tick.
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

    /** Today's target in rupees, or null when it is off (or a % target's capital is not known yet). */
    universalProfitTarget() {
        const { mode, value } = this.universalProfitSettings();
        if (!(value > 0)) return null;
        if (mode === 'AMOUNT') return value;
        const capital = this.dayCapital?.day === this.dayKey ? Number(this.dayCapital.value) : 0;
        return capital > 0 ? round2((capital * value) / 100) : null;
    }

    /** Trading capital for a % target (read once a day; a failed read is retried every 30 s). */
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
                logWarn('HA_HOLD universal profit %: trading capital is not known yet, so the % target is not checked until it is');
            }
            return value;
        })().finally(() => {
            this.capitalLoading = null;
        });
        return this.capitalLoading;
    }

    /** Today's Algo 2 P&L: closed trades plus open positions at their latest price. */
    dayPnl(priceFor = {}) {
        let pnl = this.realizedPnlToday;
        for (const entry of this.activeEntries.values()) {
            const sym = String(entry.symbol || '').toUpperCase();
            const ltp = Number(priceFor[sym]) || this.latestLtp(entry.symbol) || 0;
            if (!(ltp > 0)) continue;
            const dir = entry.side === 'SELL' ? -1 : 1;
            pnl += dir * (ltp - Number(entry.costPrice || 0)) * Number(entry.quantity || 0);
        }
        return round2(pnl);
    }

    /** True once today's Algo 2 P&L has reached the universal profit (remembered for the day). */
    checkUniversalReached(nowMs = Date.now(), priceFor = {}) {
        if (this.universalHit) return true;
        const target = this.universalProfitTarget();
        if (target == null) return false;
        const pnl = this.dayPnl(priceFor);
        if (pnl < target) return false;
        const { mode, value } = this.universalProfitSettings();
        this.universalHit = { at: nowMs, pnl, target, mode, value };
        this.logEvaluation({
            level: 'info',
            nowMs,
            decision: 'UNIVERSAL_PROFIT_HIT',
            reason: `DAY_PNL_${pnl.toFixed(2)}>=TARGET_${target.toFixed(2)}${mode === 'PERCENT' ? `(${value}%)` : ''}`
        });
        void this.persistState();
        return true;
    }

    /**
     * Once the universal profit is reached: close every open Algo 2 position (retried on later
     * ticks if an exit fails) and stop new Algo 2 entries for the rest of the day.
     */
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
                    ltp: Number(priceFor[sym]) || this.latestLtp(entry.symbol) || entry.costPrice,
                    nowMs
                });
            }
            let changed = false;
            for (const rule of rules) {
                for (const key of this.getLegKeys(rule)) {
                    const state = this.ruleStates.get(key);
                    if (this.activeEntries.has(key) || POSITION_STATES.has(state)) continue;
                    if (state === PROFIT_TARGET_DONE || state === 'DISABLED' || state === 'SQUARED_OFF') continue;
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
        let enriched = { ...rule, chartType: 'heikin', timeframe: TICK_INTERVAL };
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
            throw new Error('Trading symbol or option strike selection is required to enable an HA Hold rule');
        }
        const saved = await this.ruleStore.saveRule(enriched, { liveTradingEnabled: env.ENABLE_TRADING });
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
        if (this.isRuleActive(saved)) void this.prepareRuleData(saved);
        this.emitStatus();
        return saved;
    }

    async deleteRule(id) {
        if (this.ruleStore) await this.ruleStore.deleteRule(id);
        for (const key of [id, `${id}:CE`, `${id}:PE`]) {
            this.ruleStates.delete(key);
            this.activeEntries.delete(key);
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
        if (!symbol || !(avgPrice > 0)) return;

        let updated = false;
        for (const [legKey, entry] of this.activeEntries.entries()) {
            if (String(entry.symbol || '').toUpperCase() !== symbol) continue;
            if (event.orderId && entry.orderId && String(entry.orderId) !== String(event.orderId)) continue;
            entry.costPrice = avgPrice;
            entry.entryPrice = avgPrice;
            entry.costLevel = Number((avgPrice + Number(entry.costBufferPts ?? 1.0)).toFixed(4));
            entry.armLevel = Number((avgPrice + Number(entry.armPts ?? 5.0)).toFixed(4));
            entry.fillConfirmed = true;
            // The trade log (chart buy marker / HA Hold chart buy level) shows the filled price too.
            for (let i = this.tradeLog.length - 1; i >= 0; i -= 1) {
                const row = this.tradeLog[i];
                if (row.legKey !== legKey || String(row.symbol || '').toUpperCase() !== symbol) continue;
                if (row.side === 'BUY') row.price = avgPrice;
                break;
            }
            updated = true;
            this.logEvaluation({
                level: 'info',
                ltp: this.latestLtp(entry.symbol) || avgPrice,
                entry,
                legKey,
                symbol: entry.symbol,
                decision: 'FILL_CONFIRMED',
                reason: `COST_PRICE_${avgPrice}`
            });
        }
        if (updated) {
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
        // Ignore partial force exits belonging solely to another strategy (e.g. algo1 SL while sharing contract)
        if (event?.strategyId && event.strategyId !== this.strategyId) return;
        const symbol = String(event?.symbol || '').trim().toUpperCase();
        if (!symbol) return;
        const rules = this.ruleStore ? await this.ruleStore.list() : [];
        for (const rule of rules) {
            let touched = false;
            for (const legKey of this.getLegKeys(rule)) {
                const active = this.activeEntries.get(legKey);
                if (!active || String(active.symbol || '').toUpperCase() !== symbol) continue;
                touched = true;
                this.closeLegState(rule, legKey, event?.reason || 'RISK_FORCE_EXIT', Number(event?.exitPrice) || this.latestLtp(symbol) || active.costPrice, null, Date.now());
            }
            if (touched) this.syncAggregateRuleState(rule);
        }
        this.emitStatus({ type: 'RISK_EXIT', symbol, reason: event?.reason || 'RISK_FORCE_EXIT' });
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
        for (const [id, account] of this.accountManager?.accounts?.entries?.() || []) {
            if (account?.enabled) return id;
        }
        return null;
    }

    async dispatchEntry(rule, candle, { legKey = rule.id, optionType = null, preResolvedContract = null, signalSymbol = null, haBar = null, trueColor = null, nowMs = Date.now() } = {}) {
        if (this.inFlightRules.has(legKey)) return { status: 'SKIPPED', error: 'Order already in flight' };
        if (this.stopAll) return { status: 'SKIPPED', error: 'Global stop active' };
        if (this.universalHit) return { status: 'SKIPPED', error: 'Algo 2 universal profit reached for today' };
        if (!this.canEnterNow(rule, legKey, nowMs)) return { status: 'SKIPPED', error: 'Re-entry delay or max entries reached' };
        if (this.riskService && !this.riskService.canTrade()) {
            this.ruleStates.set(legKey, 'RISK_LOCKED');
            this.syncAggregateRuleState(rule);
            return { status: 'RISK_BLOCKED', error: 'RISK_LOCKED' };
        }

        this.inFlightRules.add(legKey);
        let trackedInFlightSymbol = null;
        try {
            let instrument = preResolvedContract?.symbol && preResolvedContract?.token
                ? {
                    symbol: preResolvedContract.symbol,
                    token: preResolvedContract.token,
                    exchange: preResolvedContract.exchange || 'NFO',
                    exchangeType: preResolvedContract.exchangeType,
                    lotSize: preResolvedContract.lotSize || 1
                }
                : null;
            if (!instrument && rule?.strikeSelection?.enabled) {
                const targetOpt = optionType || (rule.strikeSelection.optionType === 'PE' ? 'PE' : 'CE');
                const res = await this.resolveStrikeForRule({
                    ...rule,
                    strikeSelection: { ...rule.strikeSelection, optionType: targetOpt }
                });
                if (res?.ok && res.contract) instrument = res.contract;
            }
            if (!instrument) instrument = this.resolveInstrument(rule);
            if (!instrument) return { status: 'REJECTED', error: 'Instrument not found' };

            // Mandatory cross-strategy ownership check (default: BLOCK if other strategy holds or has in-flight order)
            if (!this.allowSameContractAcrossStrategies()) {
                const conflict = this.riskService?.hasOtherStrategyExposure?.(instrument.symbol, this.strategyId);
                if (conflict?.blocked) {
                    this.logEvaluation({
                        level: 'info',
                        nowMs,
                        ltp: this.latestLtp(instrument.symbol) || Number(candle?.close || 0),
                        rule,
                        legKey,
                        symbol: instrument.symbol,
                        haBar,
                        trueColor,
                        decision: 'ENTRY_BLOCKED',
                        reason: `OTHER_STRATEGY_HOLDS_CONTRACT:${conflict.otherStrategyId}:${conflict.reason}`
                    });
                    return { status: 'BLOCKED', error: `OTHER_STRATEGY_HOLDS_CONTRACT:${conflict.otherStrategyId}` };
                }
            }

            this.riskService?.acquireStrategyInFlight?.(instrument.symbol, this.strategyId);
            trackedInFlightSymbol = instrument.symbol;

            const latestTickLtp = this.latestLtp(instrument.symbol);
            const isSpotSignal = rule?.strikeSelection?.enabled && rule?.signalSource === 'SPOT';
            // PE/CE option position price ALWAYS comes from the option contract's premium, never the spot index!
            const entryPrice = Number(
                (isSpotSignal ? (latestTickLtp || 0) : (latestTickLtp || candle?.close || 0))
            );
            if (!(entryPrice > 0)) {
                return { status: 'SKIPPED', error: 'No live option/contract LTP available for entry' };
            }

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
                : { allowed: true, units: requestedLots * Math.max(1, Number(instrument.lotSize || 1)) };

            if (!sizing?.allowed) {
                this.ruleStates.set(legKey, this.riskService?.canTrade?.() === false ? 'RISK_LOCKED' : 'SCANNING_GREEN_ENTRY');
                this.syncAggregateRuleState(rule);
                return { status: 'RISK_BLOCKED', error: sizing?.reason || 'RISK_BLOCKED' };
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
                        entryPrice,
                        strategyId: this.strategyId,
                        ruleId: rule.id,
                        legId: legKey,
                        manageOwnStops: true,
                        params
                    })
                    : await this.placeViaRouter(params);
            } catch (error) {
                executed = { status: 'REJECTED', error: error instanceof Error ? error.message : String(error) };
            }

            if (executed.status === 'SUBMITTED') {
                const hh = rule.haHold || {};
                const costBufferPts = Number(hh.costBufferPts ?? 1.0);
                const armPts = Number(hh.armPts ?? 5.0);
                const postCostSLPts = Number(hh.postCostSLPts ?? 10.0);
                const costPrice = entryPrice;
                const costLevel = Number((costPrice + costBufferPts).toFixed(4));
                const armLevel = Number((costPrice + armPts).toFixed(4));
                const fillConfirmed = isPaper; // Live orders wait for broker average fill price before arming

                const entry = {
                    strategyId: this.strategyId,
                    ruleId: rule.id,
                    legKey,
                    optionType: optionType || (rule.strikeSelection?.enabled ? rule.strikeSelection.optionType : null),
                    symbol: instrument.symbol,
                    token: String(instrument.token || ''),
                    exchange: instrument.exchange || 'NFO',
                    exchangeType: instrument.exchangeType,
                    lotSize: instrument.lotSize || 1,
                    signalSymbol: signalSymbol || instrument.symbol,
                    side: 'BUY',
                    quantity: sizing.units,
                    entryPrice: costPrice,
                    costPrice,
                    costBufferPts,
                    armPts,
                    postCostSLPts,
                    costLevel,
                    armLevel,
                    phase: HA_HOLD_PHASES.PRE_ARM,
                    fillConfirmed,
                    orderId: executed.orderId || null,
                    enteredAt: nowMs,
                    armedAt: null,
                    costHitAt: null,
                    profitLockArmed: false,
                    holdDisplayMode: hh.holdDisplayMode || 'REAL_WITH_SHADING',
                    accountId: targetAccountId
                };

                this.activeEntries.set(legKey, entry);
                this.ruleStates.set(legKey, 'IN_POSITION');
                this.entriesToday.set(legKey, (this.entriesToday.get(legKey) || 0) + 1);
                this.tradeLog.push({
                    strategyId: this.strategyId,
                    ruleId: rule.id,
                    legKey,
                    symbol: instrument.symbol,
                    side: 'BUY',
                    price: costPrice,
                    quantity: sizing.units,
                    reason: rule.entryTrigger?.mode || 'HA_GREEN_TICK',
                    phase: HA_HOLD_PHASES.PRE_ARM,
                    candleTime: candle?.time ?? null,
                    time: nowMs
                });
                if (this.tradeLog.length > 500) this.tradeLog.splice(0, this.tradeLog.length - 500);

                if (typeof this.subscribeSymbol === 'function') {
                    void Promise.resolve(this.subscribeSymbol(instrument)).catch(() => {});
                }
                if (!this.riskService?.getStrategyQuantity?.(instrument.symbol, this.strategyId)) {
                    this.riskService?.registerEntry?.({
                        symbol: instrument.symbol,
                        side: 'BUY',
                        quantity: sizing.units,
                        entryPrice: costPrice,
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
                    ltp: costPrice,
                    entry,
                    rule,
                    legKey,
                    symbol: instrument.symbol,
                    haBar,
                    trueColor,
                    decision: 'ENTRY',
                    reason: rule.entryTrigger?.mode || 'HA_GREEN_TICK'
                });
                void this.persistState();
            } else {
                this.ruleStates.set(legKey, 'SCANNING_GREEN_ENTRY');
                this.logEvaluation({
                    level: 'info',
                    nowMs,
                    ltp: entryPrice,
                    rule,
                    legKey,
                    symbol: instrument.symbol,
                    haBar,
                    trueColor,
                    decision: 'ENTRY_REJECTED',
                    reason: executed.error || executed.status
                });
            }
            this.syncAggregateRuleState(rule);
            this.emitStatus({ type: 'ENTRY', symbol: instrument.symbol, price: entryPrice, result: executed.status });
            return executed;
        } finally {
            if (trackedInFlightSymbol) this.riskService?.releaseStrategyInFlight?.(trackedInFlightSymbol, this.strategyId);
            this.inFlightRules.delete(legKey);
        }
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

    async dispatchExit(rule, legKey, reason, { ltp = 0, candle = null, haBar = null, trueColor = null, nowMs = Date.now() } = {}) {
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
            const targetAccountId = entry.accountId || this.resolveTargetAccountId(rule);
            const isPaper = this.isPaperTarget(targetAccountId);
            const exitPrice = Number(ltp || this.latestLtp(entry.symbol) || entry.costPrice || 0);
            // Sell ONLY haHold's owned quantity!
            const ownedQty = Math.max(1, Number(entry.quantity || this.riskService?.getStrategyQuantity?.(symbolKey, this.strategyId) || 1));

            const params = {
                variety: 'NORMAL',
                tradingsymbol: entry.symbol,
                symboltoken: entry.token,
                transactiontype: entry.side === 'SELL' ? 'BUY' : 'SELL',
                exchange: entry.exchange || 'NFO',
                ordertype: isPaper ? 'MARKET' : 'LIMIT',
                automated: true,
                producttype: 'INTRADAY',
                duration: 'DAY',
                price: exitPrice > 0 ? String(isPaper ? exitPrice : marketableLimitPrice(exitPrice, 'SELL')) : '0',
                squareoff: '0',
                stoploss: '0',
                quantity: String(ownedQty)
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
                        strategyId: this.strategyId,
                        ruleId: rule?.id || entry.ruleId,
                        legId: legKey,
                        params
                    })
                    : await this.placeViaRouter(params);
            } catch (error) {
                executed = { status: 'REJECTED', error: error instanceof Error ? error.message : String(error) };
            }

            if (executed.status === 'SUBMITTED') {
                this.logEvaluation({
                    level: 'info',
                    nowMs,
                    ltp: exitPrice,
                    entry,
                    rule,
                    legKey,
                    symbol: entry.symbol,
                    haBar,
                    trueColor,
                    decision: 'EXIT',
                    reason
                });
                const exitCandleTime = candle?.time
                    ?? this.candleAggregator?.getActiveCandle?.(entry.signalSymbol || entry.symbol, TICK_INTERVAL)?.time
                    ?? null;
                this.closeLegState(rule, legKey, reason, exitPrice, exitCandleTime, nowMs);
                if (typeof this.riskService?.removeStrategyPosition === 'function') {
                    this.riskService.removeStrategyPosition(entry.symbol, this.strategyId, ownedQty, reason, exitPrice);
                } else {
                    this.riskService?.removePosition?.(entry.symbol, reason, exitPrice);
                }
                if (reason === HA_HOLD_EXIT_REASONS.SL_HIT || reason === HA_HOLD_EXIT_REASONS.POSTCOST_SL) {
                    this.riskService?.onSlExit?.();
                }
            } else {
                this.ruleStates.set(legKey, 'IN_POSITION');
            }
            if (rule) this.syncAggregateRuleState(rule);
            this.emitStatus({ type: 'EXIT', symbol: entry.symbol, reason, price: exitPrice, result: executed.status });
            return executed;
        } finally {
            this.riskService?.releaseExit?.(symbolKey);
            this.inFlightRules.delete(legKey);
        }
    }

    closeLegState(rule, legKey, reason, exitPrice, exitCandleTime, nowMs = Date.now()) {
        const entry = this.activeEntries.get(legKey);
        if (entry) {
            // If exiting while still in HOLD (e.g. square-off / profit lock / Exit-all), close the shading window
            if (entry.phase === HA_HOLD_PHASES.HOLD && entry.armedAt && !entry.costHitAt) {
                this.holdRanges.push({
                    ruleId: entry.ruleId,
                    legKey,
                    symbol: entry.symbol,
                    startTime: Math.floor(entry.armedAt / 1000),
                    endTime: Math.floor(nowMs / 1000)
                });
                if (this.holdRanges.length > 200) this.holdRanges.splice(0, this.holdRanges.length - 200);
            }
            const closedAt = Number(exitPrice || entry.costPrice || 0);
            const dir = entry.side === 'SELL' ? -1 : 1;
            this.realizedPnlToday = round2(this.realizedPnlToday + dir * (closedAt - Number(entry.costPrice || 0)) * Number(entry.quantity || 0));
            this.tradeLog.push({
                strategyId: this.strategyId,
                ruleId: entry.ruleId || rule?.id || legKey.split(':')[0],
                legKey,
                symbol: entry.symbol,
                side: entry.side === 'SELL' ? 'BUY' : 'SELL',
                price: Number(exitPrice || entry.costPrice || 0),
                quantity: entry.quantity,
                reason,
                phase: entry.phase,
                candleTime: exitCandleTime,
                time: nowMs
            });
            if (this.tradeLog.length > 500) this.tradeLog.splice(0, this.tradeLog.length - 500);
        }
        if (exitCandleTime != null) this.lastExitedCandleTime.set(legKey, exitCandleTime);
        this.lastExitAt.set(legKey, nowMs);
        this.activeEntries.delete(legKey);
        // A closed trade can take today's Algo 2 P&L to the universal profit: stop and close the rest.
        if (!this.universalHit && this.checkUniversalReached(nowMs)) void this.enforceUniversalProfit(nowMs);
        if (rule) this.ruleStates.set(legKey, this.postExitState(rule, legKey, reason));
        void this.persistState();
    }

    // ---------------------------------------------------------------- PHASE STATE MACHINE (tick & candle)

    /**
     * Evaluates price-based phase transitions and risk stops for any open HA Hold position
     * on `symbol` on every incoming tick (before candle events).
     */
    async processTick(symbol, ltp, nowMs = Date.now()) {
        this.resetDayIfNeeded(new Date(nowMs));
        const symUpper = String(symbol || '').toUpperCase();
        const price = Number(ltp || 0);
        if (!symUpper || !(price > 0) || this.activeEntries.size === 0) return;

        // Algo 2 universal profit first: once reached, every position is closed and nothing else runs.
        const up = this.universalProfitSettings();
        if (up.mode === 'PERCENT' && up.value > 0 && !this.dayCapital) await this.refreshDayCapital(nowMs);
        if (await this.enforceUniversalProfit(nowMs, { [symUpper]: price })) return;

        const rules = this.ruleStore ? this.ruleStore.rules : [];
        const strategyRisk = this.getStrategyRisk();

        for (const [legKey, entry] of Array.from(this.activeEntries.entries())) {
            if (String(entry.symbol || '').toUpperCase() !== symUpper) continue;
            if (this.inFlightRules.has(legKey)) continue;
            const rule = rules.find((r) => r.id === entry.ruleId) || null;
            const signalSym = entry.signalSymbol || entry.symbol;
            const mirroredPe = this.isMirroredPe(rule, entry.optionType);
            const { bar: haBar, color: trueColor } = this.computeTrueHa(signalSym, null, 0);

            // Per-strategy Profit Lock (active in PRE_ARM, HOLD, and NORMAL)
            if (strategyRisk.pl_enabled && Number(strategyRisk.pl_trigger_amount || 0) > 0 && entry.fillConfirmed) {
                const pnl = (price - entry.costPrice) * Number(entry.quantity || 0);
                if (!entry.profitLockArmed && pnl >= Number(strategyRisk.pl_trigger_amount)) {
                    entry.profitLockArmed = true;
                    this.logEvaluation({
                        level: 'info', nowMs, ltp: price, entry, rule, legKey, symbol: entry.symbol,
                        haBar, trueColor, decision: 'PROFIT_LOCK_ARMED', reason: `PNL_${pnl.toFixed(2)}`
                    });
                    void this.persistState();
                } else if (entry.profitLockArmed && pnl <= Number(strategyRisk.pl_lock_amount || 0)) {
                    await this.dispatchExit(rule, legKey, HA_HOLD_EXIT_REASONS.PROFIT_LOCK_EXIT, {
                        ltp: price, haBar, trueColor, nowMs
                    });
                    continue;
                }
            }

            // PHASE A: PRE_ARM
            if (entry.phase === HA_HOLD_PHASES.PRE_ARM) {
                // 1) Arm into PHASE B when fill is confirmed and LTP >= armLevel.
                //    NEVER arm and exit on the same tick!
                if (entry.fillConfirmed && price >= entry.armLevel) {
                    entry.phase = HA_HOLD_PHASES.HOLD;
                    entry.armedAt = nowMs;
                    this.logEvaluation({
                        level: 'info', nowMs, ltp: price, entry, rule, legKey, symbol: entry.symbol,
                        haBar, trueColor, decision: 'PHASE_TRANSITION', reason: 'ARM_LEVEL_REACHED'
                    });
                    void this.persistState();
                    this.emitStatus();
                    continue;
                }

                // 2) Per-strategy Stop Loss active in PRE_ARM
                if (strategyRisk.sl_enabled && Number(strategyRisk.sl_points || 0) > 0) {
                    const slPrice = entry.costPrice - Number(strategyRisk.sl_points);
                    if (price <= slPrice) {
                        await this.dispatchExit(rule, legKey, HA_HOLD_EXIT_REASONS.SL_HIT, {
                            ltp: price, haBar, trueColor, nowMs
                        });
                        continue;
                    }
                }

                this.logEvaluation({
                    level: 'debug', nowMs, ltp: price, entry, rule, legKey, symbol: entry.symbol,
                    haBar, trueColor, decision: 'HOLD_PRE_ARM', reason: 'WAITING_FOR_ARM_OR_EXIT'
                });
                continue;
            }

            // PHASE B: HOLD (armed — ignores HA red completely; SL replaced by costLevel)
            if (entry.phase === HA_HOLD_PHASES.HOLD) {
                if (price <= entry.costLevel) {
                    entry.phase = HA_HOLD_PHASES.NORMAL;
                    entry.costHitAt = nowMs;
                    if (entry.armedAt) {
                        this.holdRanges.push({
                            ruleId: entry.ruleId,
                            legKey,
                            symbol: entry.symbol,
                            startTime: Math.floor(entry.armedAt / 1000),
                            endTime: Math.floor(nowMs / 1000)
                        });
                        if (this.holdRanges.length > 200) this.holdRanges.splice(0, this.holdRanges.length - 200);
                    }
                    this.logEvaluation({
                        level: 'info', nowMs, ltp: price, entry, rule, legKey, symbol: entry.symbol,
                        haBar, trueColor, decision: 'PHASE_TRANSITION', reason: 'COST_LEVEL_HIT'
                    });
                    void this.persistState();
                    this.emitStatus();

                    // On entering PHASE C, immediately evaluate the TRUE current HA candle color
                    if (this.isHaExitColor(trueColor, mirroredPe)) {
                        await this.dispatchExit(rule, legKey, HA_HOLD_EXIT_REASONS.HOLD_COST_RED, {
                            ltp: price, haBar, trueColor, nowMs
                        });
                        continue;
                    }
                    // Also check hard safety stop in case price gapped straight through costLevel AND postCostSL
                    const hardSlPts = env.ENABLE_TRADING ? Math.max(0.05, Number(entry.postCostSLPts || 10)) : Number(entry.postCostSLPts ?? 10);
                    if (hardSlPts > 0 && price <= entry.costPrice - hardSlPts) {
                        await this.dispatchExit(rule, legKey, HA_HOLD_EXIT_REASONS.POSTCOST_SL, {
                            ltp: price, haBar, trueColor, nowMs
                        });
                        continue;
                    }
                    continue;
                }

                this.logEvaluation({
                    level: 'debug', nowMs, ltp: price, entry, rule, legKey, symbol: entry.symbol,
                    haBar, trueColor, decision: 'HOLD_ARMED', reason: 'IGNORING_HA_RED_IN_HOLD'
                });
                continue;
            }

            // PHASE C: NORMAL (permanent for this trade — NEVER returns to HOLD even if price >= armLevel!)
            if (entry.phase === HA_HOLD_PHASES.NORMAL) {
                const hardSlPts = env.ENABLE_TRADING ? Math.max(0.05, Number(entry.postCostSLPts || 10)) : Number(entry.postCostSLPts ?? 10);
                if (hardSlPts > 0 && price <= entry.costPrice - hardSlPts) {
                    await this.dispatchExit(rule, legKey, HA_HOLD_EXIT_REASONS.POSTCOST_SL, {
                        ltp: price, haBar, trueColor, nowMs
                    });
                    continue;
                }
                this.logEvaluation({
                    level: 'debug', nowMs, ltp: price, entry, rule, legKey, symbol: entry.symbol,
                    haBar, trueColor, decision: 'HOLD_NORMAL', reason: 'WAITING_FOR_HA_RED_OR_HARD_SL'
                });
            }
        }
    }

    /**
     * Evaluates 1-minute Heikin-Ashi candle events (tick & close) for entries and candle-based exits.
     */
    async processCandleEvent({ type, symbol, interval, candle, now = null, receivedAt = null }) {
        if (interval !== TICK_INTERVAL) return;
        const nowMs = now ?? receivedAt ?? Date.now();
        this.resetDayIfNeeded(new Date(nowMs));
        if (!this.ruleStore || this.stopAll) return;

        const rules = await this.ruleStore.list();
        const isTick = type === 'candle:tick';
        const isClose = type === 'candle:final';
        if (!isTick && !isClose) return;

        const nowMinutes = this.istMinutes(new Date(nowMs));
        const incomingUpper = String(symbol || '').toUpperCase();

        for (const rule of rules) {
            const hasOpenLeg = this.getLegKeys(rule).some((k) => this.activeEntries.has(k));
            if (!this.isRuleActive(rule) && !hasOpenLeg) continue;

            const isSpotSource = Boolean(rule.strikeSelection?.enabled && rule.signalSource === 'SPOT');
            if (isSpotSource) {
                const spotInst = this.getSignalSourceInstrument(rule);
                if (!spotInst || String(spotInst.symbol).toUpperCase() !== incomingUpper) continue;
                await this.evaluateSpotLegs(rule, spotInst.symbol, candle, isTick, nowMinutes, nowMs);
            } else if (this.isDualLegRule(rule)) {
                const pair = await this.resolveBothStrikesForRule(rule, false);
                this.ensureLegSubscriptions(pair);
                for (const optType of ['CE', 'PE']) {
                    const legKey = `${rule.id}:${optType}`;
                    const active = this.activeEntries.get(legKey);
                    const contract = pair?.[optType] || null;
                    const matchSym = active?.symbol || contract?.symbol || '';
                    if (!matchSym || String(matchSym).toUpperCase() !== incomingUpper) continue;
                    await this.evaluateLegOnCandle(rule, legKey, optType, matchSym, contract, candle, isTick, nowMinutes, nowMs);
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
                await this.evaluateLegOnCandle(rule, legKey, optType, matchSym, contract, candle, isTick, nowMinutes, nowMs);
            }
        }
    }

    async evaluateSpotLegs(rule, spotSymbol, candle, isTick, nowMinutes, nowMs) {
        const legTypes = this.isDualLegRule(rule)
            ? ['CE', 'PE']
            : [rule.strikeSelection?.optionType === 'PE' ? 'PE' : 'CE'];
        const pair = this.isDualLegRule(rule) ? await this.resolveBothStrikesForRule(rule, false) : null;
        if (pair) this.ensureLegSubscriptions(pair);

        for (const optType of legTypes) {
            const legKey = this.isDualLegRule(rule) ? `${rule.id}:${optType}` : rule.id;
            const contract = pair ? pair[optType] : await this.resolveSingleStrikeCached(rule);
            await this.evaluateLegOnCandle(rule, legKey, optType, spotSymbol, contract, candle, isTick, nowMinutes, nowMs);
        }
    }

    async evaluateLegOnCandle(rule, legKey, optionType, signalSymbol, contract, candle, isTick, nowMinutes, nowMs) {
        if (this.inFlightRules.has(legKey)) return;
        const { start, noEntry, squareOff } = this.getScheduleMinutes(rule);
        const mirroredPe = this.isMirroredPe(rule, optionType);
        const buffer = Math.max(0, Number(rule.entryTrigger?.tickBufferPoints || 0));
        const { bar: haBar, color: trueColor } = this.computeTrueHa(signalSymbol, candle, buffer);
        const entry = this.activeEntries.get(legKey);

        // Square-off check (active in EVERY phase!)
        if (nowMinutes >= squareOff) {
            if (entry) {
                await this.dispatchExit(rule, legKey, HA_HOLD_EXIT_REASONS.SQUARE_OFF_TIME, {
                    ltp: this.latestLtp(entry.symbol) || (signalSymbol === entry.symbol ? Number(candle?.close || 0) : 0),
                    candle,
                    haBar,
                    trueColor,
                    nowMs
                });
            } else {
                this.ruleStates.set(legKey, 'SQUARED_OFF');
                this.syncAggregateRuleState(rule);
            }
            return;
        }

        // Open position candle-based exit logic (phase-aware!)
        if (entry) {
            const contractLtp = this.latestLtp(entry.symbol)
                || (String(signalSymbol).toUpperCase() === String(entry.symbol).toUpperCase() ? Number(candle?.close || 0) : 0);

            // Evaluate tick-level phase transitions & stops FIRST with the current bar's exact HA color!
            if (isTick && contractLtp > 0) {
                const strategyRisk = this.getStrategyRisk();
                // 1) PRE_ARM -> HOLD arming (never arm and exit on the same tick)
                if (entry.phase === HA_HOLD_PHASES.PRE_ARM) {
                    if (entry.fillConfirmed && contractLtp >= entry.armLevel) {
                        entry.phase = HA_HOLD_PHASES.HOLD;
                        entry.armedAt = nowMs;
                        this.logEvaluation({
                            level: 'info', nowMs, ltp: contractLtp, entry, rule, legKey, symbol: entry.symbol,
                            haBar, trueColor, decision: 'PHASE_TRANSITION', reason: 'ARM_LEVEL_REACHED'
                        });
                        void this.persistState();
                        this.emitStatus();
                        return;
                    }
                    if (strategyRisk.sl_enabled && Number(strategyRisk.sl_points || 0) > 0 && contractLtp <= entry.costPrice - Number(strategyRisk.sl_points)) {
                        await this.dispatchExit(rule, legKey, HA_HOLD_EXIT_REASONS.SL_HIT, {
                            ltp: contractLtp, candle, haBar, trueColor, nowMs
                        });
                        return;
                    }
                } else if (entry.phase === HA_HOLD_PHASES.HOLD) {
                    if (contractLtp <= entry.costLevel) {
                        entry.phase = HA_HOLD_PHASES.NORMAL;
                        entry.costHitAt = nowMs;
                        if (entry.armedAt) {
                            this.holdRanges.push({
                                ruleId: entry.ruleId,
                                legKey,
                                symbol: entry.symbol,
                                startTime: Math.floor(entry.armedAt / 1000),
                                endTime: Math.floor(nowMs / 1000)
                            });
                            if (this.holdRanges.length > 200) this.holdRanges.splice(0, this.holdRanges.length - 200);
                        }
                        this.logEvaluation({
                            level: 'info', nowMs, ltp: contractLtp, entry, rule, legKey, symbol: entry.symbol,
                            haBar, trueColor, decision: 'PHASE_TRANSITION', reason: 'COST_LEVEL_HIT'
                        });
                        void this.persistState();
                        this.emitStatus();
                        if (this.isHaExitColor(trueColor, mirroredPe)) {
                            await this.dispatchExit(rule, legKey, HA_HOLD_EXIT_REASONS.HOLD_COST_RED, {
                                ltp: contractLtp, candle, haBar, trueColor, nowMs
                            });
                            return;
                        }
                        const hardSlPts = env.ENABLE_TRADING ? Math.max(0.05, Number(entry.postCostSLPts || 10)) : Number(entry.postCostSLPts ?? 10);
                        if (hardSlPts > 0 && contractLtp <= entry.costPrice - hardSlPts) {
                            await this.dispatchExit(rule, legKey, HA_HOLD_EXIT_REASONS.POSTCOST_SL, {
                                ltp: contractLtp, candle, haBar, trueColor, nowMs
                            });
                            return;
                        }
                        return;
                    }
                } else if (entry.phase === HA_HOLD_PHASES.NORMAL) {
                    const hardSlPts = env.ENABLE_TRADING ? Math.max(0.05, Number(entry.postCostSLPts || 10)) : Number(entry.postCostSLPts ?? 10);
                    if (hardSlPts > 0 && contractLtp <= entry.costPrice - hardSlPts) {
                        await this.dispatchExit(rule, legKey, HA_HOLD_EXIT_REASONS.POSTCOST_SL, {
                            ltp: contractLtp, candle, haBar, trueColor, nowMs
                        });
                        return;
                    }
                }
            }

            // PHASE B (HOLD): IGNORE HA red candles completely!
            if (entry.phase === HA_HOLD_PHASES.HOLD) {
                this.logEvaluation({
                    level: 'debug', nowMs, ltp: contractLtp, entry, rule, legKey, symbol: entry.symbol,
                    haBar, trueColor, decision: 'HOLD_IGNORE_RED', reason: 'PHASE_B_IGNORES_HA_RED'
                });
                return;
            }

            // PHASE A (PRE_ARM): exit on HA red (preArmExit: HA_RED_TICK or HA_RED_CLOSE)
            if (entry.phase === HA_HOLD_PHASES.PRE_ARM) {
                const mode = rule.haHold?.preArmExit || 'HA_RED_TICK';
                const rightTiming = (mode === 'HA_RED_TICK' && isTick) || (mode === 'HA_RED_CLOSE' && !isTick);
                if (rightTiming && this.isHaExitColor(trueColor, mirroredPe)) {
                    await this.dispatchExit(rule, legKey, HA_HOLD_EXIT_REASONS.PREARM_RED, {
                        ltp: contractLtp, candle, haBar, trueColor, nowMs
                    });
                }
                return;
            }

            // PHASE C (NORMAL): exit on first HA red (postCostExit: HA_RED_TICK or HA_RED_CLOSE)
            if (entry.phase === HA_HOLD_PHASES.NORMAL) {
                const mode = rule.haHold?.postCostExit || 'HA_RED_TICK';
                const rightTiming = (mode === 'HA_RED_TICK' && isTick) || (mode === 'HA_RED_CLOSE' && !isTick);
                if (rightTiming && this.isHaExitColor(trueColor, mirroredPe)) {
                    await this.dispatchExit(rule, legKey, HA_HOLD_EXIT_REASONS.RED_AFTER_COST, {
                        ltp: contractLtp, candle, haBar, trueColor, nowMs
                    });
                }
                return;
            }
            return;
        }

        // Flat leg: check entry gates
        if (!this.isRuleActive(rule)) return;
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

        const entryMode = rule.entryTrigger?.mode || 'HA_GREEN_TICK';
        const rightTiming = (entryMode === 'HA_GREEN_TICK' && isTick) || (entryMode === 'HA_GREEN_CLOSE' && !isTick);
        if (!rightTiming) return;
        if (!this.isHaEntryColor(trueColor, mirroredPe)) return;

        // Optional existing entry filters
        const filterCheck = this.checkOptionalEntryFilters(rule, signalSymbol, candle, mirroredPe, isTick);
        if (!filterCheck.ok) {
            this.logEvaluation({
                level: 'debug', nowMs, ltp: Number(candle?.close || 0), rule, legKey,
                symbol: contract?.symbol || signalSymbol, haBar, trueColor,
                decision: 'ENTRY_FILTER_BLOCKED', reason: JSON.stringify(filterCheck.values)
            });
            return;
        }

        await this.dispatchEntry(rule, candle, {
            legKey,
            optionType,
            preResolvedContract: contract,
            signalSymbol,
            haBar,
            trueColor,
            nowMs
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

            // Universal profit: read the capital for a % target early in the day, and check the
            // target every second too (a closed trade, or an open one between its ticks).
            const up = this.universalProfitSettings();
            if (up.mode === 'PERCENT' && up.value > 0 && !this.dayCapital) void this.refreshDayCapital(nowMs);
            if (!this.universalHit && this.checkUniversalReached(nowMs)) changed = true;
            if (this.universalHit) await this.enforceUniversalProfit(nowMs);

            for (const rule of rules) {
                const { start, noEntry, squareOff } = this.getScheduleMinutes(rule);
                for (const legKey of this.getLegKeys(rule)) {
                    const entry = this.activeEntries.get(legKey);
                    if (entry && nowMinutes >= squareOff) {
                        await this.dispatchExit(rule, legKey, HA_HOLD_EXIT_REASONS.SQUARE_OFF_TIME, {
                            ltp: this.latestLtp(entry.symbol) || entry.costPrice,
                            nowMs
                        });
                        changed = true;
                        continue;
                    }
                    if (!this.isRuleActive(rule) || this.inFlightRules.has(legKey)) continue;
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
        for (const rule of rules) {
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
        const activeRules = rules.filter((r) => this.isRuleActive(r));
        return {
            strategyId: this.strategyId,
            stopAll: this.stopAll,
            enabled: masterEnabled,
            masterEnabled,
            activeRuleCount: activeRules.length,
            ruleStates: Object.fromEntries(this.ruleStates.entries()),
            legContracts,
            spotInstruments,
            entriesToday,
            tradeLog: this.tradeLog.slice(-200),
            holdRanges: this.holdRanges.slice(-100),
            activeEntries: Object.fromEntries(Array.from(this.activeEntries.entries()).map(([key, e]) => [key, {
                symbol: e.symbol,
                token: e.token,
                exchange: e.exchange,
                quantity: e.quantity,
                entryPrice: e.costPrice,
                costPrice: e.costPrice,
                costLevel: e.costLevel,
                armLevel: e.armLevel,
                postCostSLPts: e.postCostSLPts,
                phase: e.phase,
                fillConfirmed: e.fillConfirmed,
                enteredAt: e.enteredAt,
                armedAt: e.armedAt,
                costHitAt: e.costHitAt,
                holdDisplayMode: e.holdDisplayMode
            }])),
            settings: this.getStrategySettings(),
            universalProfit: {
                ...this.universalProfitSettings(),
                target: this.universalProfitTarget(),
                capital: this.dayCapital?.day === this.dayKey ? this.dayCapital.value : null,
                dayPnl: this.dayPnl(),
                realizedPnl: this.realizedPnlToday,
                hit: this.universalHit
            },
            rules,
            risk: this.riskService?.getStatus?.() || null
        };
    }

    emitStatus(lastSignal = null, riskBlockReason = null) {
        this.lastStatusBroadcast = Date.now();
        const status = this.getStatus();
        this.emit('haHold:status', {
            type: 'haHold:status',
            ...status,
            lastSignal,
            riskBlockReason
        });
    }
}
