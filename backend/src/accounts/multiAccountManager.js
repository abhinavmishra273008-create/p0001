import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { EventEmitter } from 'node:events';
import { SessionManager } from '../auth/sessionManager.js';
import { PaperBroker } from '../broker/paperBroker.js';
import { LiveBroker } from '../broker/liveBroker.js';
import { BrokerRouter, BROKER_MODES } from '../broker/brokerAdapter.js';
import { brokerCall } from '../broker/angelRateGate.js';
import { env } from '../config.js';

export class MultiAccountManager extends EventEmitter {
    constructor({
        store,
        initialMode = 'PAPER',
        feedStateProvider = () => ({ state: 'LIVE' }),
        durableOrderStore = null,
        maxQty = 0,
        maxValue = 0,
        maxSlippagePct = 1.0,
        maxSlippagePts = 0
    } = {}) {
        super();
        this.store = store;
        this.initialMode = initialMode;
        this.feedStateProvider = feedStateProvider;
        this.durableOrderStore = durableOrderStore;
        this.maxQty = Number(maxQty) > 0 ? Number(maxQty) : Infinity;
        this.maxValue = Number(maxValue) > 0 ? Number(maxValue) : Infinity;
        this.maxSlippagePct = Number(maxSlippagePct) > 0 ? Number(maxSlippagePct) : 1.0;
        this.maxSlippagePts = Number(maxSlippagePts) > 0 ? Number(maxSlippagePts) : 0;
        this.killSwitch = false;
        this.accounts = new Map();
        this.pollTimer = null;
        this.fillTracker = null;
        this.timelineTracker = null;
    }

    setTimelineTracker(tracker) {
        this.timelineTracker = tracker || null;
    }

    setSlippageLimits({ maxSlippagePct = undefined, maxSlippagePts = undefined } = {}) {
        if (maxSlippagePct !== undefined) {
            const p = Number(maxSlippagePct);
            if (Number.isFinite(p) && p > 0 && p <= 10) this.maxSlippagePct = p;
        }
        if (maxSlippagePts !== undefined) {
            const pts = Number(maxSlippagePts);
            if (Number.isFinite(pts) && pts >= 0) this.maxSlippagePts = pts;
        }
        return this.getSlippageLimits();
    }

    getSlippageLimits() {
        return {
            maxSlippagePct: this.maxSlippagePct,
            maxSlippagePts: this.maxSlippagePts
        };
    }

    /** Watches live entry orders until their real fill price is known (see OrderFillTracker). */
    setFillTracker(tracker) {
        this.fillTracker = tracker || null;
    }

    setDurableOrderStore(store) {
        this.durableOrderStore = store || null;
    }

    setOrderLimits({ maxQty = 0, maxValue = 0 } = {}) {
        this.maxQty = Number(maxQty) > 0 ? Number(maxQty) : Infinity;
        this.maxValue = Number(maxValue) > 0 ? Number(maxValue) : Infinity;
    }

    setKillSwitch(active) {
        this.killSwitch = Boolean(active);
        return this.killSwitch;
    }

    isKillSwitchActive() {
        return this.killSwitch === true;
    }

    isFeedUnsafe() {
        if (typeof this.feedStateProvider !== 'function') return false;
        let feed;
        try {
            feed = this.feedStateProvider();
        } catch {
            return true;
        }
        if (feed === false) return true;
        const state = typeof feed === 'object' ? feed?.state : feed;
        return feed?.isStale === true
            || ['STALE', 'DISCONNECTED', 'RECONNECTING', 'DEGRADED', 'CONNECTING'].includes(String(state || '').toUpperCase());
    }

    async init() {
        const stored = await this.store.load();
        for (const record of stored) await this.restore(record);
    }

    async restore(record) {
        if (!record?.id || this.accounts.size >= 3) return;
        const sessionManager = new SessionManager(record.credentials);
        const paperBroker = new PaperBroker(env.PAPER_TRADING_COINS);
        const liveBroker = new LiveBroker(
            sessionManager,
            () => false,
            () => env.ENABLE_TRADING,
            () => this.feedStateProvider(),
            { maxQty: env.MAX_ORDER_QTY, maxValue: env.MAX_ORDER_VALUE }
        );
        const brokerRouter = new BrokerRouter({ paperBroker, liveBroker, initialMode: record.mode || this.initialMode });
        this.accounts.set(record.id, {
            id: record.id,
            label: record.label,
            enabled: record.enabled !== false,
            quantity: Number(record.quantity || 1),
            lotSize: Number(record.lotSize || 1),
            credentials: record.credentials,
            sessionManager,
            paperBroker,
            liveBroker,
            brokerRouter,
            snapshot: null,
            lastError: null
        });
    }

    async addAccount({ label, apiKey, clientCode, pin, totpSecret, quantity = 1, lotSize = 1, enabled = true }) {
        if (this.accounts.size >= 3) throw new Error('Maximum of 3 trading accounts allowed');
        if (!apiKey || !clientCode || !pin || !totpSecret) throw new Error('apiKey, clientCode, pin and totpSecret are required');
        const normalizedQuantity = Math.max(1, Math.trunc(Number(quantity) || 1));
        const normalizedLotSize = Math.max(1, Math.trunc(Number(lotSize) || 1));
        const id = `ACC-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
        await this.restore({
            id,
            label: String(label || clientCode),
            enabled,
            quantity: normalizedQuantity,
            lotSize: normalizedLotSize,
            mode: BROKER_MODES.PAPER,
            credentials: { apiKey, clientCode, pin, totpSecret }
        });
        await this.persist();
        await this.connect(id);
        return this.list()[findIndexSafe(this.list(), id)];
    }

    async persist() {
        const records = Array.from(this.accounts.values()).map((account) => ({
            id: account.id,
            label: account.label,
            enabled: account.enabled,
            quantity: account.quantity,
            lotSize: account.lotSize,
            mode: account.brokerRouter.getMode(),
            credentials: account.credentials
        }));
        await this.store.save(records);
    }

    async connect(id) {
        const account = this.accounts.get(id);
        if (!account) throw new Error('Trading account not found');
        try {
            await account.sessionManager.getValidSession();
            account.lastError = null;
            await this.pollAccount(id, { forceLive: true });
            return { ok: true, id };
        } catch (error) {
            account.lastError = error instanceof Error ? error.message : String(error);
            return { ok: false, id, error: account.lastError };
        }
    }

    async setEnabled(id, enabled) {
        const account = this.accounts.get(id);
        if (!account) throw new Error('Trading account not found');
        account.enabled = Boolean(enabled);
        await this.persist();
        return this.publicAccount(account);
    }

    async updateSettings(id, settings) {
        const account = this.accounts.get(id);
        if (!account) throw new Error('Trading account not found');
        if (settings.label !== undefined) account.label = String(settings.label).trim() || account.label;
        if (settings.quantity !== undefined) account.quantity = Math.max(1, Number(settings.quantity) || 1);
        if (settings.lotSize !== undefined) account.lotSize = Math.max(1, Number(settings.lotSize) || 1);
        await this.persist();
        return this.publicAccount(account);
    }

    async removeAccount(id) {
        if (!this.accounts.delete(id)) throw new Error('Trading account not found');
        await this.persist();
        return { ok: true };
    }

    publicAccount(account) {
        const snapshot = account.snapshot;
        return {
            id: account.id,
            label: account.label,
            enabled: account.enabled,
            quantity: account.quantity,
            lotSize: account.lotSize,
            mode: account.brokerRouter.getMode(),
            connected: Boolean(account.sessionManager.tokens),
            lastError: account.lastError,
            snapshot: snapshot || null
        };
    }

    list() {
        return Array.from(this.accounts.values()).map((account) => this.publicAccount(account));
    }

    getAccount(id) {
        return this.accounts.get(id) || null;
    }

    startPolling(intervalMs = 30_000) {
        if (this.pollTimer) return;
        void this.pollAll();
        this.pollTimer = setInterval(() => void this.pollAll(), intervalMs);
    }

    stopPolling() {
        if (this.pollTimer) clearInterval(this.pollTimer);
        this.pollTimer = null;
    }

    async pollAll() {
        for (const id of this.accounts.keys()) {
            await this.pollAccount(id);
        }
        this.emit('snapshot', this.list());
    }

    async pollAccount(id, { forceLive = false } = {}) {
        const account = this.accounts.get(id);
        if (!account || !account.enabled) return account?.snapshot;
        if (!forceLive && account.brokerRouter?.isPaperMode?.()) {
            try {
                const [summary, posRes] = await Promise.all([
                    account.brokerRouter.getAccountSummary().catch(() => null),
                    account.brokerRouter.getPositions().catch(() => ({ data: [] }))
                ]);
                const data = summary?.data || summary || {};
                const positionsData = Array.isArray(posRes?.data) ? posRes.data : [];
                account.snapshot = {
                    positions: positionsData,
                    margin: {
                        availableCash: Number(data.coins ?? 0),
                        netMargin: Number(data.coins ?? 0),
                        collateral: 0,
                        utilisedMargin: Number(data.usedMargin ?? 0)
                    },
                    dayPnl: Number(data.dayPnl ?? 0),
                    updatedAt: Date.now()
                };
            } catch {
                // Keep previous paper snapshot
            }
            return account.snapshot;
        }
        try {
            await account.sessionManager.getValidSession();
            const sdk = account.sessionManager.getSdk();
            const positions = await brokerCall('getPosition', () => sdk.getPosition(), {
                retryable: true,
                dedupeKey: `acct:positions:${id}`,
                cacheTtlMs: 10_000
            }).catch(() => null);
            const rms = await brokerCall('getRMS', () => sdk.getRMS(), {
                retryable: true,
                dedupeKey: `acct:rms:${id}`,
                cacheTtlMs: 10_000
            }).catch(() => null);
            const positionsData = Array.isArray(positions?.data) ? positions.data : [];
            const rmsData = rms?.data || {};
            const dayPnl = positionsData.reduce((total, position) => total + (Number(position.pnl || 0) || 0), 0);
            account.snapshot = {
                positions: positionsData,
                margin: {
                    availableCash: Number(rmsData.availablecash || rmsData.net || 0),
                    netMargin: Number(rmsData.net || 0),
                    collateral: Number(rmsData.collateral || 0),
                    utilisedMargin: Number(rmsData.utiliseddebits || rmsData.utilisedexposure || 0)
                },
                dayPnl,
                updatedAt: Date.now()
            };
            account.lastError = null;
        } catch (error) {
            account.lastError = error instanceof Error ? error.message : String(error);
        }
        return account.snapshot;
    }

    /** Feed a live price to every added account's paper broker (fills LIMIT orders, updates P&L). */
    updatePaperLtp(symbol, ltp) {
        for (const account of this.accounts.values()) {
            account.paperBroker?.updateLtp?.(symbol, ltp);
        }
    }

    /** Feed a full live quote (LTP + bid/ask) to every added account's paper broker. */
    updatePaperQuote(symbol, tick) {
        for (const account of this.accounts.values()) {
            account.paperBroker?.updateQuote?.(symbol, tick);
        }
    }

    /**
     * Places an order and registers the fill with risk management. `entryPrice` is the price
     * the signal saw (LTP / candle close). A live order's own price is a protected LIMIT
     * (LTP + 1%), not its fill, so a live entry is tracked at `entryPrice` as an interim price
     * and the broker's average price replaces it when the fill is reported (order stream or
     * the 1 s status poll). Paper orders fill at their price at once.
     * A halt only blocks orders that add exposure: closing a tracked position is allowed.
     */
    async executeOrder({
        accountId = null,
        riskService = null,
        primaryRouter = null,
        bypassRisk = false,
        isExit = false,
        entryPrice = 0,
        marketQuote = null,
        strategyId = 'algo1',
        ruleId = null,
        legId = null,
        tradeId = null,
        idempotencyKey = null,
        orderStore = null,
        skipOrderStore = false,
        manageOwnStops = false,
        params = {}
    }) {
        const reducing = Boolean(riskService?.isReducingOrder?.(params.tradingsymbol, params.transactiontype, params.quantity));
        const isExposureAdding = !isExit && !reducing;

        // 1. Backend Kill Switch (blocks all new entries in both paper and live; exits remain allowed)
        if (isExposureAdding && this.isKillSwitchActive()) {
            return { status: 'REJECTED', error: 'KILL_SWITCH_ACTIVE: new entries blocked by kill switch' };
        }

        // 2. Backend Risk Halt & Max Daily Loss enforcement
        if (!bypassRisk && isExposureAdding && riskService) {
            if (typeof riskService.enforceDailyLossLimitSync === 'function') {
                const lossCheck = riskService.enforceDailyLossLimitSync();
                if (lossCheck?.blocked) {
                    return { status: 'REJECTED', error: `MAX_DAILY_LOSS_REACHED: ${lossCheck.reason}` };
                }
            }
            if (!riskService.canTrade()) {
                return { status: 'REJECTED', error: 'Trading halted by risk management' };
            }
        }

        // 3. Backend Stale-Feed Block (enforced for new entries in both paper and live)
        if (isExposureAdding && this.isFeedUnsafe()) {
            return { status: 'REJECTED', error: 'MARKET_FEED_UNSAFE: new entries blocked because market feed is stale or disconnected' };
        }

        // 4. Backend Max Quantity & Max Order Value (enforced in both paper and live)
        if (isExposureAdding) {
            const qty = Math.abs(Number(params.quantity || 0));
            const effMaxQty = Math.min(
                Number.isFinite(this.maxQty) ? this.maxQty : Infinity,
                Number.isFinite(riskService?.maxQty) ? riskService.maxQty : Infinity
            );
            if (Number.isFinite(effMaxQty) && effMaxQty > 0 && qty > effMaxQty) {
                return { status: 'REJECTED', error: `ORDER_QTY_LIMIT: quantity ${qty} exceeds max ${effMaxQty}` };
            }
            const estPrice = Number(entryPrice) > 0 ? Number(entryPrice) : Number(params.price || 0);
            const effMaxValue = Math.min(
                Number.isFinite(this.maxValue) ? this.maxValue : Infinity,
                Number.isFinite(riskService?.maxValue) ? riskService.maxValue : Infinity
            );
            if (Number.isFinite(effMaxValue) && effMaxValue > 0 && estPrice > 0 && qty * estPrice > effMaxValue) {
                return { status: 'REJECTED', error: `ORDER_VALUE_LIMIT: estimated value exceeds ₹${effMaxValue}` };
            }

            // 4b. Pre-order Max Slippage Guard for new entries (rejects wide-spread spikes before sending to broker)
            const refPrice = Number(entryPrice) > 0 ? Number(entryPrice) : 0;
            const isBuy = String(params.transactiontype || 'BUY').toUpperCase() === 'BUY';
            const liveExecQuote = isBuy
                ? Number(marketQuote?.ask || 0)
                : Number(marketQuote?.bid || 0);
            if (refPrice > 0 && liveExecQuote > 0) {
                const expectedSlipPts = isBuy ? (liveExecQuote - refPrice) : (refPrice - liveExecQuote);
                const expectedSlipPct = (expectedSlipPts / refPrice) * 100;
                const effPct = Number(riskService?.maxSlippagePct) > 0 ? Number(riskService.maxSlippagePct) : this.maxSlippagePct;
                const effPts = Number(riskService?.maxSlippagePts) > 0 ? Number(riskService.maxSlippagePts) : this.maxSlippagePts;
                if (effPct > 0 && expectedSlipPct > effPct + 1e-6) {
                    return {
                        status: 'REJECTED',
                        error: `MAX_SLIPPAGE_EXCEEDED: live quote ₹${liveExecQuote.toFixed(2)} vs trigger ₹${refPrice.toFixed(2)} (${expectedSlipPct.toFixed(2)}% > max ${effPct}%)`
                    };
                }
                if (effPts > 0 && expectedSlipPts > effPts + 1e-6) {
                    return {
                        status: 'REJECTED',
                        error: `MAX_SLIPPAGE_EXCEEDED: live quote ₹${liveExecQuote.toFixed(2)} vs trigger ₹${refPrice.toFixed(2)} (${expectedSlipPts.toFixed(2)} pts > max ${effPts} pts)`
                    };
                }
            }
        }

        let account = null;
        let router = primaryRouter;
        if (accountId && accountId !== 'PRIMARY') {
            account = this.accounts.get(accountId);
            if (!account || !account.enabled) return { status: 'REJECTED', error: 'Trading account unavailable' };
            if (!account.credentials) return { status: 'REJECTED', error: 'Account credentials unavailable' };
            router = account.brokerRouter;
        }
        if (!router) return { status: 'REJECTED', error: 'Broker router unavailable' };

        const isPaper = router.isPaperMode?.() ?? true;
        const orderParams = isPaper
            ? { ...params, strategyId, ruleId, legId }
            : params;

        // 5. DurableOrderStore with idempotency key (prevents duplicate buys/sells and blind retries after timeout)
        const store = skipOrderStore ? null : (orderStore || this.durableOrderStore);
        let intent = null;
        let resolvedIdempotencyKey = idempotencyKey || null;
        if (store) {
            const effKey = idempotencyKey || (tradeId
                ? `${accountId || 'PRIMARY'}:${strategyId}:${legId || ruleId || 'leg'}:${params.transactiontype}:${tradeId}`
                : `${accountId || 'PRIMARY'}:${strategyId}:${legId || ruleId || 'ord'}:${params.tradingsymbol}:${params.transactiontype}:${params.quantity}:${Math.floor(Date.now() / 3000)}`);
            resolvedIdempotencyKey = effKey;
            const intentId = crypto.randomUUID();
            intent = await store.createIntent({
                intentId,
                accountId: accountId || 'PRIMARY',
                idempotencyKey: effKey,
                params: { ...params, strategyId, ruleId, legId, tradeId }
            });
            if (intent.intentId !== intentId) {
                if (['SUBMITTED', 'COMPLETE', 'OPEN'].includes(intent.status)) {
                    return {
                        accountId: accountId || 'PRIMARY',
                        status: 'DUPLICATE_BLOCKED',
                        duplicate: true,
                        orderId: intent.brokerOrderId || null,
                        intentId: intent.intentId,
                        error: 'Duplicate order prevented by DurableOrderStore idempotency key'
                    };
                }
                if (['UNKNOWN', 'PENDING_SUBMISSION'].includes(intent.status)) {
                    const reconciled = await store.markUnknownAndReconcile(
                        intent.intentId,
                        () => router.getOrderBook ? router.getOrderBook() : Promise.resolve({ data: [] })
                    );
                    if (reconciled && ['SUBMITTED', 'COMPLETE'].includes(reconciled.status)) {
                        return {
                            accountId: accountId || 'PRIMARY',
                            status: 'DUPLICATE_BLOCKED',
                            duplicate: true,
                            orderId: reconciled.brokerOrderId || null,
                            intentId: reconciled.intentId,
                            error: 'Broker already accepted timed-out order; duplicate prevented'
                        };
                    }
                    if (!reconciled || reconciled.status === 'UNKNOWN') {
                        return {
                            accountId: accountId || 'PRIMARY',
                            status: 'UNKNOWN',
                            ambiguous: true,
                            intentId: intent.intentId,
                            error: 'Previous order timed out with UNKNOWN broker status; retry blocked until reconciled'
                        };
                    }
                    // Previous intent was confirmed REJECTED/CANCELLED at broker: create a fresh intent for retry
                    const retryIntentId = crypto.randomUUID();
                    intent = await store.createIntent({
                        intentId: retryIntentId,
                        accountId: accountId || 'PRIMARY',
                        idempotencyKey: `${effKey}:retry:${Date.now()}`,
                        params: { ...params, strategyId, ruleId, legId, tradeId }
                    });
                }
            }
        }

        const registerIfEntry = (orderId, uniqueOrderId, fillPx = null, pending = false, filledQty = null) => {
            if (!riskService || isExit) return;
            const registerEntry = (px, extra = {}, qtyOverride = null) => riskService.registerEntry({
                symbol: params.tradingsymbol,
                side: params.transactiontype,
                quantity: Number(qtyOverride || filledQty || params.quantity || 0),
                entryPrice: Number(px || 0),
                exchange: params.exchange,
                token: params.symboltoken,
                productType: params.producttype,
                accountId: accountId || 'PRIMARY',
                strategyId,
                ruleId,
                legId,
                manageOwnStops,
                ...extra
            });
            const paperBroker = isPaper ? router.paperBroker : null;
            if (pending && paperBroker?.onOrderFilled && orderId) {
                paperBroker.onOrderFilled(orderId, (_order, filledPx, actualQty) => registerEntry(filledPx, {}, actualQty));
            } else if (!isPaper && orderId) {
                const interim = Number(fillPx) > 0
                    ? Number(fillPx)
                    : (Number(entryPrice) > 0 ? Number(entryPrice) : Number(params.price || 0));
                registerEntry(interim, { pendingFill: { orderId, uniqueOrderId } });
                this.fillTracker?.track({
                    symbol: params.tradingsymbol,
                    orderId,
                    uniqueOrderId,
                    accountId: accountId || 'PRIMARY',
                    router,
                    quantity: Number(params.quantity || 0)
                });
            } else {
                const px = Number(fillPx) > 0 ? Number(fillPx) : (Number(params.price) > 0 ? params.price : entryPrice);
                registerEntry(px);
            }
        };

        let response;
        const orderSentAt = Date.now();
        const orderSentPerf = performance.now();
        let brokerAcceptedAt = null;
        let brokerAcceptedPerf = null;
        try {
            response = await router.placeOrder(orderParams, {
                isExit: isExit === true,
                marketQuote,
                shadowMeta: {
                    accountId: accountId || 'PRIMARY',
                    strategyId,
                    ruleId,
                    legId,
                    tradeId,
                    idempotencyKey: resolvedIdempotencyKey
                }
            });
            brokerAcceptedAt = Date.now();
            brokerAcceptedPerf = performance.now();
        } catch (error) {
            // Timeout / network error: ALWAYS check broker before allowing any retry!
            if (store && intent) {
                const reconciled = await store.markUnknownAndReconcile(
                    intent.intentId,
                    () => router.getOrderBook ? router.getOrderBook() : Promise.resolve({ data: [] })
                );
                if (reconciled && ['SUBMITTED', 'COMPLETE'].includes(reconciled.status)) {
                    const brokerFill = Number(reconciled.averagePrice || 0) || null;
                    registerIfEntry(reconciled.brokerOrderId, null, brokerFill, false);
                    return {
                        accountId: accountId || 'PRIMARY',
                        status: 'SUBMITTED',
                        recoveredFromTimeout: true,
                        orderId: reconciled.brokerOrderId,
                        fillPrice: brokerFill,
                        intentId: intent.intentId,
                        error: null,
                        response: { status: true, data: { orderid: reconciled.brokerOrderId, fillPrice: brokerFill } }
                    };
                }
                if (reconciled && ['REJECTED', 'CANCELLED'].includes(reconciled.status)) {
                    return {
                        accountId: accountId || 'PRIMARY',
                        status: 'REJECTED',
                        intentId: intent.intentId,
                        error: `Order timed out and broker confirmed ${reconciled.status}`,
                        response: null
                    };
                }
            }
            return {
                accountId: accountId || 'PRIMARY',
                status: 'UNKNOWN',
                ambiguous: true,
                intentId: intent?.intentId || null,
                error: error instanceof Error ? error.message : String(error),
                response: null
            };
        }

        const success = Boolean(response?.status === true || response?.status === 'success' || response?.data?.orderid);
        const orderId = response?.data?.orderid || response?.orderId || null;
        if (store && intent) {
            if (success) {
                await store.markSubmitted(intent.intentId, orderId, response);
            } else {
                await store.markRejected(intent.intentId, response);
            }
        }
        if (success) {
            registerIfEntry(
                orderId,
                response?.data?.uniqueorderid || null,
                Number(response?.data?.fillPrice || 0) || null,
                response?.data?.pending === true,
                Number(response?.data?.filledShares || 0) || null
            );
        }
        return {
            accountId: accountId || 'PRIMARY',
            status: success ? 'SUBMITTED' : 'REJECTED',
            orderId,
            intentId: intent?.intentId || null,
            fillPrice: Number(response?.data?.fillPrice || 0) || null,
            filledShares: Number(response?.data?.filledShares || 0) || null,
            orderSentAt,
            orderSentPerf,
            brokerAcceptedAt,
            brokerAcceptedPerf,
            error: success ? null : (response?.message || 'Broker rejected order'),
            response
        };
    }
}

function findIndexSafe(items, id) {
    return items.findIndex((item) => item.id === id);
}
