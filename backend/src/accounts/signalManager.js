import crypto from 'node:crypto';
import { env } from '../config.js';
import { EventEmitter } from 'node:events';
import { evaluateIndicatorCondition } from './indicatorEvaluator.js';
import {
    resolveOptionContract,
    resolveOptionContractByDelta,
    resolveOptionContractByStrike
} from '../services/optionStrikeService.js';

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
        this.lastExitedCandleTime = new Map();
        this.activeEntries = new Map();
        this.dayKey = istDayKey();
        this.fingerprintTtlMs = 3000;
        this.lastStatusBroadcast = 0;
    }

    setStopAll(value) {
        this.stopAll = Boolean(value);
        this.emitStatus();
        return this.stopAll;
    }

    async init() {
        if (this.ruleStore) await this.ruleStore.load();
        const rules = this.ruleStore ? await this.ruleStore.list() : [];
        for (const rule of rules) {
            this.ruleStates.set(rule.id, rule.enabled ? 'WAITING_FOR_START_TIME' : 'DISABLED');
            if (rule.enabled) void this.prepareRuleData(rule);
        }
        if (this.riskService?.on) {
            this.riskService.on('risk:force_exit', (event) => void this.handleRiskForceExit(event));
            this.riskService.on('risk:locked', (event) => this.handleRiskLocked(event));
            this.riskService.on('risk:unlocked', () => this.handleRiskUnlocked());
            this.riskService.on('risk:settings_updated', () => this.emitStatus());
        }
        this.emitStatus();
    }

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
        const fromMaster = this.instrumentService?.getSpotInstrument?.(key);
        if (fromMaster) return fromMaster;
        const spotNameMap = {
            NIFTY: 'Nifty 50',
            BANKNIFTY: 'Nifty Bank',
            FINNIFTY: 'Nifty Fin Service',
            MIDCPNIFTY: 'NIFTY MID SELECT',
            SENSEX: 'SENSEX'
        };
        const candidate = spotNameMap[key] || key;
        return this.instrumentService?.getBySymbol?.(candidate) || null;
    }

    getSpotPrice(underlying = 'NIFTY') {
        const spotInst = this.getSpotInstrumentForUnderlying(underlying);
        const ticks = this.getLatestTicks?.() || {};
        if (spotInst?.symbol && Number(ticks[spotInst.symbol]?.tick?.ltp) > 0) {
            return Number(ticks[spotInst.symbol].tick.ltp);
        }
        return 0;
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
                const chain = await this.optionChainService.getOptionChain(underlying, expiry, 25);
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

    getSignalSourceInstrument(rule) {
        if (rule?.strikeSelection?.enabled && rule?.signalSource === 'SPOT') {
            return this.getSpotInstrumentForUnderlying(rule.strikeSelection.underlying);
        }
        return this.resolveInstrument(rule);
    }

    async prepareRuleData(rule) {
        const instruments = [];
        const signalInst = this.getSignalSourceInstrument(rule);
        if (signalInst) instruments.push(signalInst);

        if (rule?.strikeSelection?.enabled) {
            const res = await this.resolveStrikeForRule(rule);
            if (res?.ok && res.contract) {
                instruments.push({
                    symbol: res.contract.symbol,
                    token: res.contract.token,
                    exchange: res.contract.exchange,
                    lotSize: res.contract.lotSize
                });
            }
        } else {
            const tradeInst = this.resolveInstrument(rule);
            if (tradeInst && tradeInst.symbol !== signalInst?.symbol) instruments.push(tradeInst);
        }

        for (const instrument of instruments) {
            try {
                if (typeof this.subscribeSymbol === 'function') {
                    await this.subscribeSymbol(instrument);
                }
            } catch {
                // Best-effort subscription warm-up
            }
            try {
                const existing = this.candleAggregator?.getHistory?.(instrument.symbol, rule.timeframe) || [];
                if (existing.length < 60 && this.historicalCandleService?.getCandles) {
                    const bars = await this.historicalCandleService.getCandles({
                        exchange: instrument.exchange,
                        symbol: instrument.symbol,
                        symboltoken: instrument.token,
                        interval: rule.timeframe
                    });
                    if (Array.isArray(bars) && bars.length > 0) {
                        this.candleAggregator?.seedFromHistory?.(instrument.symbol, rule.timeframe, bars);
                    }
                }
            } catch {
                // Live ticks still aggregate candles even if historical warm-up fails
            }
        }
    }

    async setMasterEnabled(enabled) {
        if (!this.ruleStore) throw new Error('Algo rule store unavailable');
        const nextEnabled = Boolean(enabled);
        const existingRules = await this.ruleStore.list();
        if (nextEnabled) {
            const hasConfiguredRule = existingRules.some((r) => r.tradingsymbol || r.symboltoken || r.strikeSelection?.enabled);
            if (!hasConfiguredRule) {
                throw new Error('Set a trading symbol or option strike selection and save the rule before enabling automation');
            }
        }
        await this.ruleStore.setEnabled(nextEnabled);
        for (const rule of await this.ruleStore.list()) {
            this.lastExitedCandleTime.delete(rule.id);
            const current = this.ruleStates.get(rule.id);
            if (!nextEnabled) {
                if (current !== 'IN_POSITION') this.ruleStates.set(rule.id, 'DISABLED');
            } else {
                if (current !== 'IN_POSITION') this.ruleStates.set(rule.id, 'WAITING_FOR_START_TIME');
                void this.prepareRuleData(rule);
            }
        }
        this.emitStatus();
        return this.getStatus();
    }

    async saveRule(rule) {
        if (!this.ruleStore) throw new Error('Algo rule store unavailable');
        let enriched = { ...rule };
        if (enriched.strikeSelection?.enabled) {
            const resolvedStrike = await this.resolveStrikeForRule(enriched);
            if (resolvedStrike?.ok && resolvedStrike.contract) {
                enriched = {
                    ...enriched,
                    tradingsymbol: resolvedStrike.contract.symbol,
                    symboltoken: resolvedStrike.contract.token,
                    exchange: resolvedStrike.contract.exchange,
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
        this.lastExitedCandleTime.delete(saved.id);
        if (this.ruleStates.get(saved.id) !== 'IN_POSITION') {
            this.ruleStates.set(saved.id, saved.enabled ? 'WAITING_FOR_START_TIME' : 'DISABLED');
        }
        if (saved.enabled) void this.prepareRuleData(saved);
        this.emitStatus();
        return saved;
    }

    async deleteRule(id) {
        if (this.ruleStore) await this.ruleStore.deleteRule(id);
        this.ruleStates.delete(id);
        this.activeEntries.delete(id);
        this.lastExitedCandleTime.delete(id);
        this.inFlightRules.delete(id);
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
        const rules = this.ruleStore ? this.ruleStore.rules : [];
        for (const rule of rules) {
            const state = this.ruleStates.get(rule.id);
            if (state === 'SQUARED_OFF' || state === 'RISK_LOCKED') {
                this.ruleStates.set(rule.id, rule.enabled ? 'WAITING_FOR_START_TIME' : 'DISABLED');
            }
        }
    }

    getStatus() {
        const rules = this.ruleStore ? this.ruleStore.rules : [];
        return {
            stopAll: this.stopAll,
            enabled: rules.some((rule) => rule.enabled),
            activeRule: rules.find((rule) => rule.enabled)?.id || null,
            ruleStates: Object.fromEntries(Array.from(this.ruleStates.entries()).map(([id, state]) => [id, state])),
            recentExecutions: Array.from(this.executions.values()).slice(-100).reverse(),
            rules,
            risk: this.riskService?.getStatus?.() || null
        };
    }

    emitStatus(lastSignal = null, riskBlockReason = null) {
        const status = this.getStatus();
        this.emit('algo:status', {
            type: 'algo:status',
            state: status.activeRule ? (status.ruleStates[status.activeRule] || 'DISABLED') : 'DISABLED',
            activeRule: status.activeRule,
            enabled: status.enabled,
            stopAll: status.stopAll,
            lastSignal,
            riskBlockReason,
            nextActionTime: null,
            risk: status.risk,
            recentExecutions: status.recentExecutions
        });
    }

    handleRiskLocked(event) {
        for (const id of this.ruleStates.keys()) this.ruleStates.set(id, 'RISK_LOCKED');
        this.emitStatus(null, event?.reason || 'RISK_LOCKED');
    }

    handleRiskUnlocked() {
        const rules = this.ruleStore ? this.ruleStore.rules : [];
        for (const rule of rules) {
            const current = this.ruleStates.get(rule.id);
            if (current === 'RISK_LOCKED' || !current) {
                this.ruleStates.set(rule.id, rule.enabled ? 'WAITING_FOR_START_TIME' : 'DISABLED');
            }
        }
        this.emitStatus();
    }

    async handleRiskForceExit(event) {
        // RiskManagementService already placed the broker exit order and removed the position.
        // Do not place a duplicate exit order here; synchronize rule states & prevent same-candle re-entry.
        const symbol = String(event?.symbol || '').trim().toUpperCase();
        if (!symbol) return;
        const rules = this.ruleStore ? await this.ruleStore.list() : [];
        const halted = this.riskService?.canTrade?.() === false;
        for (const rule of rules) {
            const activeSym = String(this.activeEntries.get(rule.id)?.symbol || '').toUpperCase();
            const ruleSym = String(rule.tradingsymbol || '').toUpperCase();
            if (activeSym === symbol || ruleSym === symbol) {
                this.activeEntries.delete(rule.id);
                const signalInst = this.getSignalSourceInstrument(rule);
                const signalSym = signalInst?.symbol || rule.tradingsymbol || symbol;
                const activeCandleTime = this.candleAggregator?.getActiveCandle?.(signalSym, rule.timeframe)?.time;
                if (activeCandleTime != null) {
                    this.lastExitedCandleTime.set(rule.id, activeCandleTime);
                }
                const nextState = halted
                    ? 'RISK_LOCKED'
                    : (rule.enabled ? 'SCANNING_GREEN_ENTRY' : 'DISABLED');
                this.ruleStates.set(rule.id, nextState);
            }
        }
        this.emitStatus(
            { type: 'RISK_EXIT', symbol, reason: event?.reason || 'RISK_FORCE_EXIT', result: 'SUBMITTED' },
            halted ? (event?.reason || 'RISK_LOCKED') : null
        );
    }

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

    getChartSeriesAndBar(rule, candle) {
        const signalInst = this.getSignalSourceInstrument(rule);
        const symbol = signalInst?.symbol || rule.tradingsymbol || candle?.symbol;
        const rawSeries = this.buildIndicatorSeries(symbol, rule.timeframe, candle);
        const chartType = String(rule.chartType || 'candle').toLowerCase();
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

    evaluateIndicator(rule, candle, mode, isClose = true) {
        const indicator = this.indicatorStore?.getSettings?.('default', 'default')?.settings || {};
        if (!indicator.useLiveCandle && !isClose) return false;
        const trigger = mode === 'ENTRY' ? rule.entryTrigger : rule.exitTrigger;
        const { series } = this.getChartSeriesAndBar(rule, candle);
        return evaluateIndicatorCondition({
            condition: trigger?.indicatorCondition,
            candles: series,
            indicatorSettings: indicator,
            mode
        });
    }

    isBullishBar(chartType, activeBar, prevBar, buffer) {
        const close = Number(activeBar.close);
        const isLineCurve = ['line', 'area', 'baseline', 'histogram', 'mountain', 'step'].includes(chartType);
        const ref = isLineCurve && prevBar ? Number(prevBar.close) : Number(activeBar.open);
        return buffer > 0 ? close >= ref + buffer : close > ref;
    }

    isBearishBar(chartType, activeBar, prevBar, buffer) {
        const close = Number(activeBar.close);
        const isLineCurve = ['line', 'area', 'baseline', 'histogram', 'mountain', 'step'].includes(chartType);
        const ref = isLineCurve && prevBar ? Number(prevBar.close) : Number(activeBar.open);
        return buffer > 0 ? close <= ref - buffer : close < ref;
    }

    evaluateEntry(rule, candle, tickMode) {
        if (!candle || !Number.isFinite(Number(candle.open)) || !Number.isFinite(Number(candle.close))) return false;
        if (candle.time != null && this.lastExitedCandleTime.get(rule.id) === candle.time) {
            return false;
        }
        const trigger = rule.entryTrigger || {};
        const buffer = Math.max(0, Number(trigger.tickBufferPoints || 0));
        if (trigger.mode === 'INDICATOR') {
            return this.evaluateIndicator(rule, candle, 'ENTRY', !tickMode);
        }
        if (trigger.mode === 'CANDLE_GREEN_CLOSE' && tickMode) return false;
        if (trigger.mode !== 'CANDLE_GREEN_CLOSE' && !tickMode) return false;
        const { chartType, activeBar, prevBar } = this.getChartSeriesAndBar(rule, candle);
        return this.isBullishBar(chartType, activeBar, prevBar, buffer);
    }

    evaluateExit(rule, candle, tickMode) {
        if (!candle || !Number.isFinite(Number(candle.open)) || !Number.isFinite(Number(candle.close))) return false;
        const trigger = rule.exitTrigger || {};
        const buffer = Math.max(0, Number(trigger.tickBufferPoints || 0));
        if (trigger.mode === 'INDICATOR') {
            return this.evaluateIndicator(rule, candle, 'EXIT', !tickMode);
        }
        if (trigger.mode === 'CANDLE_RED_CLOSE' && tickMode) return false;
        if (trigger.mode !== 'CANDLE_RED_CLOSE' && !tickMode) return false;
        const { chartType, activeBar, prevBar } = this.getChartSeriesAndBar(rule, candle);
        return this.isBearishBar(chartType, activeBar, prevBar, buffer);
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

    async dispatchAlgoEntry(rule, candle) {
        if (this.inFlightRules.has(rule.id)) {
            return { status: 'SKIPPED', error: 'Order already in flight' };
        }
        let instrument = null;
        if (rule?.strikeSelection?.enabled) {
            const strikeRes = await this.resolveStrikeForRule(rule);
            if (strikeRes?.ok && strikeRes.contract) {
                instrument = {
                    symbol: strikeRes.contract.symbol,
                    token: strikeRes.contract.token,
                    exchange: strikeRes.contract.exchange,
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
            this.ruleStates.set(rule.id, 'SCANNING_GREEN_ENTRY');
            this.emitStatus({ type: 'RISK_BLOCKED', symbol: instrument.symbol }, sizing?.reason || 'RISK_BLOCKED');
            return { status: 'RISK_BLOCKED', error: sizing?.reason };
        }

        this.inFlightRules.add(rule.id);
        this.ruleStates.set(rule.id, 'ENTERING');
        try {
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
                price: String(entryPrice),
                squareoff: '0',
                stoploss: sizing.stopLoss ? String(sizing.stopLoss) : '0',
                quantity: String(sizing.units)
            };

            const executed = typeof this.accountManager?.executeOrder === 'function'
                ? await this.accountManager.executeOrder({
                    accountId: targetAccountId,
                    primaryRouter: this.primaryRouter,
                    riskService: this.riskService,
                    params
                })
                : await (async () => {
                    if (!this.primaryRouter) return { status: 'REJECTED', error: 'Broker router unavailable' };
                    const response = await this.primaryRouter.placeOrder(params);
                    const ok = Boolean(response?.status === true || response?.status === 'success' || response?.data?.orderid);
                    return {
                        status: ok ? 'SUBMITTED' : 'REJECTED',
                        orderId: response?.data?.orderid || null,
                        error: ok ? null : (response?.message || 'Broker rejected order'),
                        response
                    };
                })();

            if (executed.status === 'SUBMITTED') {
                this.ruleStates.set(rule.id, 'IN_POSITION');
                this.activeEntries.set(rule.id, {
                    symbol: instrument.symbol,
                    side: 'BUY',
                    quantity: sizing.units,
                    entryPrice,
                    accountId: targetAccountId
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
                this.ruleStates.set(rule.id, 'SCANNING_GREEN_ENTRY');
            }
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
            this.inFlightRules.delete(rule.id);
        }
    }

    async dispatchAlgoExit(ruleOrSymbol, reason = 'ALGO_EXIT', accountId = null, candle = null) {
        const rule = typeof ruleOrSymbol === 'object' && ruleOrSymbol !== null ? ruleOrSymbol : null;
        const ruleId = rule?.id || null;
        const activeEntry = ruleId ? this.activeEntries.get(ruleId) : null;
        const symbol = activeEntry?.symbol || (rule ? rule.tradingsymbol : ruleOrSymbol);
        if (ruleId && this.inFlightRules.has(ruleId)) {
            return { status: 'SKIPPED', error: 'Exit order already in flight' };
        }

        const instrument = activeEntry?.symbol
            ? this.resolveInstrument({ tradingsymbol: activeEntry.symbol })
            : (rule ? this.resolveInstrument(rule) : this.resolveInstrument({ tradingsymbol: symbol }));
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
        if (ruleId) {
            this.inFlightRules.add(ruleId);
            this.ruleStates.set(ruleId, 'EXITING');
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
                price: exitPrice > 0 ? String(exitPrice) : '0',
                squareoff: '0',
                stoploss: '0',
                quantity: String(quantity)
            };

            const executed = typeof this.accountManager?.executeOrder === 'function'
                ? await this.accountManager.executeOrder({
                    accountId: targetAccountId,
                    primaryRouter: this.primaryRouter,
                    riskService: this.riskService,
                    bypassRisk: true,
                    isExit: true,
                    params
                })
                : await (async () => {
                    if (!this.primaryRouter) return { status: 'REJECTED', error: 'Broker router unavailable' };
                    const response = await this.primaryRouter.placeOrder(params);
                    const ok = Boolean(response?.status === true || response?.status === 'success' || response?.data?.orderid);
                    return {
                        status: ok ? 'SUBMITTED' : 'REJECTED',
                        orderId: response?.data?.orderid || null,
                        error: ok ? null : (response?.message || 'Broker rejected order'),
                        response
                    };
                })();

            const rules = this.ruleStore ? await this.ruleStore.list() : (rule ? [rule] : []);
            if (executed.status === 'SUBMITTED') {
                this.riskService?.removePosition?.(instrument.symbol, reason, exitPrice);
                for (const item of rules) {
                    const itemActiveSym = String(this.activeEntries.get(item.id)?.symbol || '').toUpperCase();
                    if (itemActiveSym === symbolKey || String(item.tradingsymbol || '').toUpperCase() === symbolKey || (ruleId && item.id === ruleId)) {
                        this.activeEntries.delete(item.id);
                        if (candle?.time != null) this.lastExitedCandleTime.set(item.id, candle.time);
                        const nextState = reason === 'SQUARE_OFF_TIME'
                            ? 'SQUARED_OFF'
                            : (reason.includes('RISK') ? 'RISK_LOCKED' : (item.enabled ? 'WAITING_FOR_START_TIME' : 'DISABLED'));
                        this.ruleStates.set(item.id, nextState === 'WAITING_FOR_START_TIME' ? 'SCANNING_GREEN_ENTRY' : nextState);
                    }
                }
            } else {
                for (const item of rules) {
                    const itemActiveSym = String(this.activeEntries.get(item.id)?.symbol || '').toUpperCase();
                    if (itemActiveSym === symbolKey || String(item.tradingsymbol || '').toUpperCase() === symbolKey || (ruleId && item.id === ruleId)) {
                        this.ruleStates.set(item.id, 'IN_POSITION');
                    }
                }
            }
            this.emitStatus(
                { type: 'EXIT', symbol: instrument.symbol, reason, price: exitPrice, result: executed.status, error: executed.error || null },
                reason.includes('RISK') ? reason : null
            );
            return executed;
        } finally {
            this.riskService?.releaseExit?.(symbolKey);
            if (ruleId) this.inFlightRules.delete(ruleId);
        }
    }

    async processCandleEvent(event) {
        if (this.stopAll) return;
        const now = event?.now ? new Date(event.now) : new Date();
        this.resetDayIfNeeded(now);

        const rules = this.ruleStore ? await this.ruleStore.list() : [];
        const nowMinutes = this.istMinutes(now);
        const isClose = event?.type === 'candle:final';
        const eventSymbol = String(event?.symbol || '').trim().toUpperCase();
        const eventToken = String(event?.symboltoken || '').trim();

        for (const rule of rules) {
            if (!rule.enabled) {
                if (this.ruleStates.get(rule.id) !== 'IN_POSITION') {
                    this.ruleStates.set(rule.id, 'DISABLED');
                }
                continue;
            }
            if (rule.timeframe !== event?.interval) continue;

            const signalInst = this.getSignalSourceInstrument(rule);
            const ruleSym = String(signalInst?.symbol || rule.tradingsymbol || '').trim().toUpperCase();
            const ruleTok = String(signalInst?.token || rule.symboltoken || '').trim();
            if (!ruleSym && !ruleTok) continue;
            const matchesSym = Boolean(ruleSym && eventSymbol === ruleSym);
            const matchesTok = Boolean(ruleTok && eventToken && eventToken === ruleTok);
            if (!matchesSym && !matchesTok) continue;
            if (this.inFlightRules.has(rule.id)) continue;

            let state = this.ruleStates.get(rule.id) || 'WAITING_FOR_START_TIME';
            const start = this.parseTime(rule.schedule?.startTime, 9 * 60 + 20);
            const noEntry = this.parseTime(rule.schedule?.noNewEntryAfter, 14 * 60 + 45);
            const squareOff = this.parseTime(rule.schedule?.squareOffTime, 15 * 60 + 15);

            // Sync if a position tracked by riskService was manually closed outside the algo.
            const activeTradeSym = String(this.activeEntries.get(rule.id)?.symbol || rule.tradingsymbol || '').trim().toUpperCase();
            if (state === 'IN_POSITION' && this.riskService?.positions && activeTradeSym && !this.riskService.positions.has(activeTradeSym)) {
                this.activeEntries.delete(rule.id);
                state = 'SCANNING_GREEN_ENTRY';
                this.ruleStates.set(rule.id, state);
            }

            if (this.riskService?.canTrade?.() === false) {
                state = 'RISK_LOCKED';
                this.ruleStates.set(rule.id, state);
                continue;
            }

            const candle = event?.candle;

            if (nowMinutes >= squareOff) {
                if (state === 'IN_POSITION') {
                    await this.dispatchAlgoExit(rule, 'SQUARE_OFF_TIME', null, candle);
                } else {
                    this.ruleStates.set(rule.id, 'SQUARED_OFF');
                }
                continue;
            }

            if (nowMinutes < start) {
                if (state !== 'IN_POSITION') {
                    state = 'WAITING_FOR_START_TIME';
                    this.ruleStates.set(rule.id, state);
                }
            } else if (nowMinutes >= noEntry) {
                if (state !== 'IN_POSITION') {
                    state = 'NO_NEW_ENTRIES';
                    this.ruleStates.set(rule.id, state);
                    continue;
                }
            } else if (state === 'WAITING_FOR_START_TIME' || state === 'NO_NEW_ENTRIES') {
                state = 'SCANNING_GREEN_ENTRY';
                this.ruleStates.set(rule.id, state);
            }

            const tickMode = !isClose;
            if (state === 'SCANNING_GREEN_ENTRY') {
                if (this.evaluateEntry(rule, candle, tickMode)) {
                    await this.dispatchAlgoEntry(rule, candle);
                }
            } else if (state === 'IN_POSITION') {
                if (this.evaluateExit(rule, candle, tickMode)) {
                    await this.dispatchAlgoExit(rule, 'ALGO_EXIT_TRIGGER', null, candle);
                }
            }
        }
        this.emitStatus();
    }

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
                    const response = await account.brokerRouter.placeOrder(orderParams);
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
