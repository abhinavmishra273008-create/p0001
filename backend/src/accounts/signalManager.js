import crypto from 'node:crypto';
import { env } from '../config.js';
import { EventEmitter } from 'node:events';
import { evaluateIndicatorCondition } from './indicatorEvaluator.js';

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

    async prepareRuleData(rule) {
        const instrument = this.resolveInstrument(rule);
        if (!instrument) return;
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

    async setMasterEnabled(enabled) {
        if (!this.ruleStore) throw new Error('Algo rule store unavailable');
        const nextEnabled = Boolean(enabled);
        const existingRules = await this.ruleStore.list();
        if (nextEnabled) {
            const hasConfiguredRule = existingRules.some((r) => r.tradingsymbol || r.symboltoken);
            if (!hasConfiguredRule) {
                throw new Error('Set a trading symbol and save the automation rule before enabling automation');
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
        const resolved = this.resolveInstrument(rule);
        const enriched = resolved
            ? {
                ...rule,
                tradingsymbol: resolved.symbol,
                symboltoken: resolved.token,
                exchange: resolved.exchange
            }
            : rule;
        if (enriched.enabled && !enriched.tradingsymbol && !enriched.symboltoken) {
            throw new Error('Trading symbol is required to enable an automation rule');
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

    async handleRiskForceExit(event) {
        // RiskManagementService already placed the broker exit order and removed the position.
        // Do not place a duplicate exit order here; synchronize rule states instead.
        const symbol = String(event?.symbol || '').trim().toUpperCase();
        if (!symbol) return;
        const rules = this.ruleStore ? await this.ruleStore.list() : [];
        const halted = this.riskService?.canTrade?.() === false;
        for (const rule of rules) {
            if (String(rule.tradingsymbol || '').toUpperCase() === symbol) {
                this.activeEntries.delete(rule.id);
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

    evaluateIndicator(rule, candle, mode, isClose = true) {
        const indicator = this.indicatorStore?.getSettings?.('default', 'default')?.settings || {};
        if (!indicator.useLiveCandle && !isClose) return false;
        const trigger = mode === 'ENTRY' ? rule.entryTrigger : rule.exitTrigger;
        const symbol = rule.tradingsymbol || candle?.symbol;
        const series = this.buildIndicatorSeries(symbol, rule.timeframe, candle);
        return evaluateIndicatorCondition({
            condition: trigger?.indicatorCondition,
            candles: series,
            indicatorSettings: indicator,
            mode
        });
    }

    evaluateEntry(rule, candle, tickMode) {
        if (!candle || !Number.isFinite(Number(candle.open)) || !Number.isFinite(Number(candle.close))) return false;
        if (candle.time != null && this.lastExitedCandleTime.get(rule.id) === candle.time) {
            return false;
        }
        const trigger = rule.entryTrigger || {};
        const buffer = Math.max(0, Number(trigger.tickBufferPoints || 0));
        if (trigger.mode === 'CANDLE_GREEN_CLOSE') {
            if (tickMode) return false;
            return buffer > 0 ? candle.close >= candle.open + buffer : candle.close > candle.open;
        }
        if (trigger.mode === 'INDICATOR') {
            return this.evaluateIndicator(rule, candle, 'ENTRY', !tickMode);
        }
        if (!tickMode) return false;
        return buffer > 0 ? candle.close >= candle.open + buffer : candle.close > candle.open;
    }

    evaluateExit(rule, candle, tickMode) {
        if (!candle || !Number.isFinite(Number(candle.open)) || !Number.isFinite(Number(candle.close))) return false;
        const trigger = rule.exitTrigger || {};
        const buffer = Math.max(0, Number(trigger.tickBufferPoints || 0));
        if (trigger.mode === 'CANDLE_RED_CLOSE') {
            if (tickMode) return false;
            return buffer > 0 ? candle.close <= candle.open - buffer : candle.close < candle.open;
        }
        if (trigger.mode === 'INDICATOR') {
            return this.evaluateIndicator(rule, candle, 'EXIT', !tickMode);
        }
        if (!tickMode) return false;
        return buffer > 0 ? candle.close <= candle.open - buffer : candle.close < candle.open;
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
        const instrument = this.resolveInstrument(rule);
        if (!instrument) {
            this.emitStatus({ type: 'ERROR', symbol: rule.tradingsymbol }, `Instrument not found: ${rule.tradingsymbol}`);
            return { status: 'REJECTED', error: 'Instrument not found' };
        }

        const latestTick = this.getLatestTicks?.()?.[instrument.symbol]?.tick;
        const entryPrice = Number(candle?.close || candle?.ltp || latestTick?.ltp || 0);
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
                if (!this.riskService?.positions?.has(instrument.symbol.toUpperCase())) {
                    this.riskService?.registerEntry?.({
                        symbol: instrument.symbol,
                        side: 'BUY',
                        quantity: sizing.units,
                        entryPrice,
                        exchange: instrument.exchange,
                        token: instrument.token,
                        productType: 'INTRADAY'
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
        const symbol = rule ? rule.tradingsymbol : ruleOrSymbol;
        const ruleId = rule?.id || null;
        if (ruleId && this.inFlightRules.has(ruleId)) {
            return { status: 'SKIPPED', error: 'Exit order already in flight' };
        }

        const instrument = rule
            ? this.resolveInstrument(rule)
            : this.resolveInstrument({ tradingsymbol: symbol });
        if (!instrument) return { status: 'REJECTED', error: 'Instrument not found' };

        const symbolKey = instrument.symbol.toUpperCase();
        const position = this.riskService?.positions?.get(symbolKey) || (ruleId ? this.activeEntries.get(ruleId) : null);
        const exitSide = position?.side === 'SELL' ? 'BUY' : 'SELL';
        const targetAccountId = accountId || position?.accountId || this.resolveTargetAccountId(rule);
        const isPaper = this.isPaperTarget(targetAccountId);
        const latestTick = this.getLatestTicks?.()?.[instrument.symbol]?.tick;
        const exitPrice = Number(candle?.close || latestTick?.ltp || position?.lastLtp || position?.entryPrice || 0);

        if (!isPaper && !(exitPrice > 0)) {
            this.emitStatus({ type: 'EXIT', symbol: instrument.symbol, reason, result: 'REJECTED', error: 'Valid positive price unavailable for automated LIMIT exit' });
            return { status: 'REJECTED', error: 'Valid positive price unavailable for automated LIMIT exit' };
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
                this.riskService?.removePosition?.(instrument.symbol, reason);
                for (const item of rules) {
                    if (String(item.tradingsymbol || '').toUpperCase() === symbolKey || (ruleId && item.id === ruleId)) {
                        this.activeEntries.delete(item.id);
                        if (candle?.time != null) this.lastExitedCandleTime.set(item.id, candle.time);
                        const nextState = reason === 'SQUARE_OFF_TIME'
                            ? 'SQUARED_OFF'
                            : (reason.includes('RISK') ? 'RISK_LOCKED' : (item.enabled ? 'SCANNING_GREEN_ENTRY' : 'DISABLED'));
                        this.ruleStates.set(item.id, nextState);
                    }
                }
            } else {
                for (const item of rules) {
                    if (String(item.tradingsymbol || '').toUpperCase() === symbolKey || (ruleId && item.id === ruleId)) {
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

            const ruleSym = String(rule.tradingsymbol || '').trim().toUpperCase();
            const ruleTok = String(rule.symboltoken || '').trim();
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
            if (state === 'IN_POSITION' && this.riskService?.positions && ruleSym && !this.riskService.positions.has(ruleSym)) {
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
