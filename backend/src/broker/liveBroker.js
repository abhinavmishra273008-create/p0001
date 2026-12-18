import { brokerCall } from './angelRateGate.js';
/**
 * LiveBroker wraps Angel One SmartAPI order and account calls.
 * Includes a hard low-level guard that throws if Paper mode is active so
 * no real order, modify, or cancel can ever reach Angel One in Paper mode.
 */
export class LiveBroker {
    sessionManager;
    isPaperMode;
    isLiveTradingEnabled;
    isFeedTradingAllowed;
    orderLimits;

    constructor(sessionManager, isPaperMode = () => false, isLiveTradingEnabled = () => true, isFeedTradingAllowed = () => true, orderLimits = {}) {
        this.sessionManager = sessionManager;
        this.isPaperMode = typeof isPaperMode === 'function' ? isPaperMode : () => Boolean(isPaperMode);
        this.isLiveTradingEnabled = typeof isLiveTradingEnabled === 'function'
            ? isLiveTradingEnabled
            : () => Boolean(isLiveTradingEnabled);
        this.isFeedTradingAllowed = typeof isFeedTradingAllowed === 'function'
            ? isFeedTradingAllowed
            : () => Boolean(isFeedTradingAllowed);
        this.orderLimits = {
            maxQty: Number(orderLimits.maxQty) > 0 ? Number(orderLimits.maxQty) : Infinity,
            maxValue: Number(orderLimits.maxValue) > 0 ? Number(orderLimits.maxValue) : Infinity
        };
    }

    assertLiveOrderAllowed(action) {
        if (this.isPaperMode()) {
            throw new Error(`LIVE_ORDER_BLOCKED_IN_PAPER_MODE: "${action}" is forbidden while PAPER mode is active.`);
        }
        if (!this.isLiveTradingEnabled()) {
            throw new Error('LIVE_TRADING_DISABLED: real orders are blocked until ENABLE_TRADING=true.');
        }
    }

    assertFeedTradingAllowed(action) {
        if (action === 'cancelOrder') return;
        let feed;
        try {
            feed = this.isFeedTradingAllowed();
        } catch {
            feed = null;
        }
        const state = typeof feed === 'object' ? feed.state : feed;
        if (state === false || feed?.isStale === true || ['STALE', 'DISCONNECTED', 'RECONNECTING', 'DEGRADED', 'CONNECTING'].includes(String(state).toUpperCase())) {
            throw new Error('MARKET_FEED_UNSAFE: new live exposure is blocked because market feed is stale, disconnected, or reconnecting.');
        }
    }

    validateOrderParams(params = {}) {
        const quantity = Number(params.quantity || 0);
        if (quantity > 0 && (!Number.isFinite(quantity) || (Number.isFinite(this.orderLimits.maxQty) && quantity > this.orderLimits.maxQty))) {
            throw new Error(`ORDER_QTY_LIMIT: quantity must be 1-${this.orderLimits.maxQty}.`);
        }
        if (quantity === 0 && !params.orderid && params.automated !== true) {
            throw new Error(`ORDER_QTY_LIMIT: quantity must be at least 1.`);
        }
        const price = Number(params.price || params.limitprice || params.ltp || 0);
        if (price > 0 && Number.isFinite(this.orderLimits.maxValue) && quantity * price > this.orderLimits.maxValue) {
            throw new Error(`ORDER_VALUE_LIMIT: estimated order value exceeds ₹${this.orderLimits.maxValue}.`);
        }
        if (params.automated === true) {
            const orderType = String(params.ordertype || params.orderType || '').toUpperCase();
            const variety = String(params.variety || '').toUpperCase();
            if (orderType === 'MARKET' || variety === 'IOC') {
                throw new Error('AUTOMATED_ORDER_TYPE: automated orders must use LIMIT and never IOC.');
            }
            if (orderType && orderType !== 'LIMIT') {
                throw new Error('AUTOMATED_ORDER_TYPE: automated orders must use LIMIT and never IOC.');
            }
            if (price <= 0) {
                throw new Error('AUTOMATED_ORDER_PRICE: automated orders must have a positive LIMIT price.');
            }
        }
    }

    async placeOrder(params, { isExit = false } = {}) {
        this.assertLiveOrderAllowed('placeOrder');
        // A stale feed blocks new exposure only. An exit reduces risk and must
        // still go out, e.g. a stop-loss while SmartStream is reconnecting.
        if (!isExit) this.assertFeedTradingAllowed('placeOrder');
        this.validateOrderParams(params);
        await this.sessionManager.getValidSession();
        const sdk = this.sessionManager.getSdk();
        return brokerCall('orderMutations', () => sdk.placeOrder(params), { retryable: false });
    }

    async modifyOrder(params) {
        this.assertLiveOrderAllowed('modifyOrder');
        this.assertFeedTradingAllowed('modifyOrder');
        this.validateOrderParams(params);
        await this.sessionManager.getValidSession();
        const sdk = this.sessionManager.getSdk();
        return brokerCall('orderMutations', () => sdk.modifyOrder(params), { retryable: false });
    }

    async cancelOrder(params) {
        this.assertLiveOrderAllowed('cancelOrder');
        await this.sessionManager.getValidSession();
        const sdk = this.sessionManager.getSdk();
        return brokerCall('orderMutations', () => sdk.cancelOrder(params), { retryable: false });
    }

    async getOrderBook() {
        await this.sessionManager.getValidSession();
        const sdk = this.sessionManager.getSdk();
        const key = `live:orderbook:${this.sessionManager?.credentials?.clientCode || 'primary'}`;
        return brokerCall('getOrderBook', () => sdk.getOrderBook(), { retryable: true, dedupeKey: key, cacheTtlMs: 5_000 });
    }

    /** One order's status and average price (Angel "individual order details"), by unique order id. */
    async getOrderStatus(uniqueOrderId) {
        await this.sessionManager.getValidSession();
        const sdk = this.sessionManager.getSdk();
        if (typeof sdk?.indOrderDetails !== 'function') return { status: false, message: 'Order details unavailable' };
        return brokerCall('orderStatus', () => sdk.indOrderDetails(String(uniqueOrderId)), { retryable: true });
    }

    async getTradeBook() {
        await this.sessionManager.getValidSession();
        const sdk = this.sessionManager.getSdk();
        const key = `live:tradebook:${this.sessionManager?.credentials?.clientCode || 'primary'}`;
        return brokerCall('getTradeBook', () => sdk.getTradeBook(), { retryable: true, dedupeKey: key, cacheTtlMs: 5_000 });
    }

    async getPositions() {
        await this.sessionManager.getValidSession();
        const sdk = this.sessionManager.getSdk();
        const key = `live:positions:${this.sessionManager?.credentials?.clientCode || 'primary'}`;
        return brokerCall('getPosition', () => sdk.getPosition(), { retryable: true, dedupeKey: key, cacheTtlMs: 5_000 });
    }

    async getAccountSummary() {
        await this.sessionManager.getValidSession();
        const sdk = this.sessionManager.getSdk();
        const clientKey = this.sessionManager?.credentials?.clientCode || 'primary';
        const rms = await brokerCall('getRMS', () => sdk.getRMS(), {
            retryable: true,
            dedupeKey: `live:rms:${clientKey}`,
            cacheTtlMs: 5_000
        }).catch(() => null);
        const positions = await brokerCall('getPosition', () => sdk.getPosition(), {
            retryable: true,
            dedupeKey: `live:positions:${clientKey}`,
            cacheTtlMs: 5_000
        }).catch(() => null);
        return { rms, positions };
    }
}
