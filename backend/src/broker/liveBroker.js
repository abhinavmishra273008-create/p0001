import { angelRateGate, brokerCall, brokerRead, brokerReadList, BROKER_PRIORITY } from './angelRateGate.js';

/**
 * Verified Angel One SmartAPI & SEBI Retail Algo Framework compliance parameters
 * (SEBI circular enforced from April 1, 2026; SmartAPI order gateway rules).
 */
export const ANGEL_ONE_COMPLIANCE = {
    maxOrdersPerSec: 10,
    configuredOrdersPerSec: 7,
    staticIpRequired: true,
    maxStaticIpsPerKey: 5,
    dailyTokenExpiryIST: '00:00',
    automatedOrderType: 'LIMIT',
    disallowedAutomatedTypes: ['MARKET', 'IOC'],
    supportedVarieties: ['NORMAL', 'STOPLOSS', 'ROBO', 'AMO'],
    supportedOrderTypes: ['MARKET', 'LIMIT', 'STOPLOSS_LIMIT', 'STOPLOSS_MARKET'],
    supportedProductTypes: ['DELIVERY', 'CARRYFORWARD', 'INTRADAY', 'BO'],
    sebiEffectiveDate: '2026-04-01'
};

const FNO_EXCHANGES = new Set(['NFO', 'BFO', 'MCX', 'CDS']);

// Angel allows about 400 requests a day for positions and for the order book. All parts of the app
// share one answer; it is asked for again after this time, and at once after an order was filled.
export const ACCOUNT_READ_EVERY_MS = 90_000;
// An order that cannot be sent within this time (Angel's order limit is used up) is refused.
const ORDER_MAX_WAIT_MS = 5_000;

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
    instrumentService;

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
        this.instrumentService = orderLimits.instrumentService || null;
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
        // Validate exact lot-size multiples for F&O contracts per Angel One / NSE / BSE rules
        const exchange = String(params.exchange || '').toUpperCase();
        if (quantity > 0 && this.instrumentService && FNO_EXCHANGES.has(exchange) && params.tradingsymbol) {
            const ref = this.instrumentService.getBySymbol?.(params.tradingsymbol);
            const lotSize = Number(ref?.lotSize || 0);
            if (lotSize > 1 && quantity % lotSize !== 0) {
                throw new Error(`ORDER_LOT_SIZE_INVALID: quantity ${quantity} for ${params.tradingsymbol} must be a multiple of lot size ${lotSize}.`);
            }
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

    async placeOrder({ automated = false, ...params }, { isExit = false } = {}) {
        // Once the order is sent, only an answer tells whether the exchange has it: a missing one
        // is reported as `answerLost`. All other errors mean that nothing was placed.
        let sent = false;
        try {
            this.assertLiveOrderAllowed('placeOrder');
            // A stale feed blocks new exposure only. An exit reduces risk and must
            // still go out, e.g. a stop-loss while SmartStream is reconnecting.
            if (!isExit) this.assertFeedTradingAllowed('placeOrder');
            this.validateOrderParams({ ...params, automated });
            await this.sessionManager.getValidSession();
            const sdk = this.sessionManager.getSdk();
            return await brokerCall('orderMutations', () => {
                sent = true;
                return sdk.placeOrder(params);
            }, { maxWaitMs: ORDER_MAX_WAIT_MS });
        } catch (error) {
            error.answerLost = sent && !error.rateLimited;
            throw error;
        }
    }

    async modifyOrder(params) {
        this.assertLiveOrderAllowed('modifyOrder');
        this.assertFeedTradingAllowed('modifyOrder');
        this.validateOrderParams(params);
        await this.sessionManager.getValidSession();
        const sdk = this.sessionManager.getSdk();
        return brokerCall('orderMutations', () => sdk.modifyOrder(params), { maxWaitMs: ORDER_MAX_WAIT_MS });
    }

    async cancelOrder({ variety = 'NORMAL', orderid }) {
        this.assertLiveOrderAllowed('cancelOrder');
        await this.sessionManager.getValidSession();
        const sdk = this.sessionManager.getSdk();
        return brokerCall('orderMutations', () => sdk.cancelOrder({ variety, orderid: String(orderid) }), { maxWaitMs: ORDER_MAX_WAIT_MS });
    }

    // ---------------------------------------------------------------- reads

    /** @param {{ maxAgeMs?: number, fresh?: boolean, retryable?: boolean }} [opts] maxAgeMs: how old the shared answer may be */
    async read(name, bucket, method, { maxAgeMs = ACCOUNT_READ_EVERY_MS, fresh = false, retryable = true } = {}, call = brokerReadList) {
        await this.sessionManager.getValidSession();
        const sdk = this.sessionManager.getSdk();
        return call(bucket, () => sdk[method](), { dedupeKey: this.readKey(name), cacheTtlMs: maxAgeMs, fresh, retryable });
    }

    readKey(name) {
        return `live:${name}:${this.sessionManager?.credentials?.clientCode || 'primary'}`;
    }

    getOrderBook(opts) {
        return this.read('orderbook', 'getOrderBook', 'getOrderBook', opts);
    }

    getTradeBook(opts) {
        return this.read('tradebook', 'getTradeBook', 'getTradeBook', opts);
    }

    getPositions(opts) {
        return this.read('positions', 'getPosition', 'getPosition', opts);
    }

    /** Angel refuses holdings requests quickly, so a refused one is not repeated at once. */
    getHoldings(opts) {
        return this.read('holdings', 'getHolding', 'getHolding', { retryable: false, ...opts });
    }

    getFunds(opts) {
        return this.read('rms', 'getRMS', 'getRMS', opts, brokerRead);
    }

    /** An order was filled: positions, funds and the order lists are out of date. */
    accountChanged() {
        for (const name of ['orderbook', 'tradebook', 'positions', 'rms']) angelRateGate.forget(this.readKey(name));
    }

    /** One order's status and average price (Angel "individual order details"), by unique order id. */
    async getOrderStatus(uniqueOrderId) {
        await this.sessionManager.getValidSession();
        const sdk = this.sessionManager.getSdk();
        if (typeof sdk?.indOrderDetails !== 'function') return { status: false, message: 'Order details unavailable' };
        return brokerRead('orderStatus', () => sdk.indOrderDetails(String(uniqueOrderId)), { priority: BROKER_PRIORITY.order });
    }

    /** Funds and positions; a part the broker did not answer is null. */
    async getAccountSummary(opts) {
        const rms = await this.getFunds(opts).catch(() => null);
        const positions = await this.getPositions(opts).catch(() => null);
        return { rms, positions };
    }
}
