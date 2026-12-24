import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { SessionManager } from '../auth/sessionManager.js';
import { PaperBroker } from '../broker/paperBroker.js';
import { LiveBroker } from '../broker/liveBroker.js';
import { BrokerRouter, BROKER_MODES } from '../broker/brokerAdapter.js';
import { brokerCall } from '../broker/angelRateGate.js';
import { env } from '../config.js';

export class MultiAccountManager extends EventEmitter {
    constructor({ store, initialMode = 'PAPER', feedStateProvider = () => ({ state: 'LIVE' }) } = {}) {
        super();
        this.store = store;
        this.initialMode = initialMode;
        this.feedStateProvider = feedStateProvider;
        this.accounts = new Map();
        this.pollTimer = null;
        this.fillTracker = null;
    }

    /** Watches live entry orders until their real fill price is known (see OrderFillTracker). */
    setFillTracker(tracker) {
        this.fillTracker = tracker || null;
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
        strategyId = 'algo1',
        ruleId = null,
        legId = null,
        manageOwnStops = false,
        params = {}
    }) {
        const reducing = Boolean(riskService?.isReducingOrder?.(params.tradingsymbol, params.transactiontype, params.quantity));
        if (!bypassRisk && !isExit && !reducing && riskService && !riskService.canTrade()) {
            return { status: 'REJECTED', error: 'Trading halted by risk management' };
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
        const response = await router.placeOrder(orderParams, { isExit: isExit === true });
        const success = Boolean(response?.status === true || response?.status === 'success' || response?.data?.orderid);
        if (success && riskService && !isExit) {
            const registerEntry = (fillPx, extra = {}) => riskService.registerEntry({
                symbol: params.tradingsymbol,
                side: params.transactiontype,
                quantity: Number(params.quantity || 0),
                entryPrice: Number(fillPx || 0),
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
            const orderId = response?.data?.orderid || null;
            if (response?.data?.pending === true && paperBroker?.onOrderFilled) {
                // A paper LIMIT order is not exposure until it fills.
                paperBroker.onOrderFilled(response.data.orderid, (_order, fillPrice) => registerEntry(fillPrice));
            } else if (!isPaper && orderId) {
                const interim = Number(entryPrice) > 0 ? Number(entryPrice) : Number(params.price || 0);
                const uniqueOrderId = response?.data?.uniqueorderid || null;
                registerEntry(interim, { pendingFill: { orderId, uniqueOrderId } });
                this.fillTracker?.track({ symbol: params.tradingsymbol, orderId, uniqueOrderId, accountId: accountId || 'PRIMARY', router });
            } else {
                registerEntry(Number(params.price) > 0 ? params.price : entryPrice);
            }
        }
        return {
            accountId: accountId || 'PRIMARY',
            status: success ? 'SUBMITTED' : 'REJECTED',
            orderId: response?.data?.orderid || response?.orderId || null,
            fillPrice: Number(response?.data?.fillPrice || 0) || null,
            error: success ? null : (response?.message || 'Broker rejected order'),
            response
        };
    }
}

function findIndexSafe(items, id) {
    return items.findIndex((item) => item.id === id);
}
