import { EventEmitter } from 'node:events';
import { extractBidAskFromTick } from '../services/optionStrikeService.js';
import { DEFAULT_NSE_OPTIONS_CHARGES, calculateOrderCharges, normalizeChargeRates } from '../../../shared/charges.js';

const FNO_EXCHANGES = new Set(['NFO', 'BFO', 'MCX', 'CDS']);
const VALID_ORDER_TYPES = new Set(['MARKET', 'LIMIT', 'STOPLOSS_LIMIT', 'STOPLOSS_MARKET']);
// Orders that can still fill (or be cancelled).
const WAITING_STATUSES = new Set(['open', 'trigger pending', 'partially filled']);
const STATE_VERSION = 1;
const IST_OFFSET_MS = 19_800_000;
const DAY_MS = 86_400_000;

const round2 = (value) => Math.round((Number(value) || 0) * 100) / 100;
const rupees = (value) => `₹${round2(value).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** Number of the current day in India: it changes at midnight IST. */
const istDayNumber = (now = Date.now()) => Math.floor((Number(now) + IST_OFFSET_MS) / DAY_MS);
const bestPrice = (side, quote) => Number(side === 'BUY' ? quote?.ask : quote?.bid) || 0;
/** Price a market order would get now: a BUY takes the ask, a SELL the bid (the last price without depth). */
const marketPrice = (side, quote) => {
    if (!quote) return 0;
    const best = bestPrice(side, quote);
    return best > 0 ? best : Number(quote.ltp) || 0;
};

/**
 * The bid and ask that belong to the last price. Angel sends a new price first and its bid and ask up to some seconds
 * later: a tick with a new price and exactly the bid and ask of the tick before still has the old ones. When the new price
 * lies outside of them, they are moved to it with the same spread. New ones are taken as they are.
 */
function bookFor(ltp, bid, ask, prev) {
    const { book } = prev;
    if (!(bid > 0 && ask >= bid) || !book || book.bid !== bid || book.ask !== ask) return { bid, ask };
    if (ltp === prev.ltp) return { bid: prev.bid, ask: prev.ask };
    const spread = round2(ask - bid);
    if (ltp > ask) return { bid: Math.max(0, round2(ltp - spread)), ask: ltp };
    if (ltp < bid) return { bid: ltp, ask: round2(ltp + spread) };
    return { bid, ask };
}

/**
 * PaperBroker implementing the unified broker adapter interface.
 * Simulates realistic execution: BUY at ask, SELL at bid (falling back to LTP when
 * depth is absent), marketable LIMIT immediate fills, resting LIMIT book fills,
 * configurable fill delay, partial fills, and rejections.
 * Never imports or calls Angel One SmartAPI SDK, and NEVER invents a fallback price.
 *
 * The account (cash, orders, trades, positions) can be saved and restored: see toState() /
 * restoreState(). `onChange` is called after every change. Each order change is also emitted
 * as 'order:update' ({ order, fillPrice, fillQty }).
 */
export class PaperBroker extends EventEmitter {
    orders = [];
    trades = [];
    positions = [];
    closedPositions = [];
    startingBalance = 10000;
    virtualBalance = 10000;
    realizedPnl = 0;
    chargesPaid = 0;
    // P&L that open positions already had when the day began; it belongs to the day before.
    carriedPnl = 0;
    chargeRates = { ...DEFAULT_NSE_OPTIONS_CHARGES };
    // symbol -> { ltp, bid, ask, updatedAt, book: the bid and ask as the feed sent them }
    quotes = new Map();
    // orderid -> order that can still fill
    waitingOrders = new Map();
    pendingTimers = new Set();
    onChange = null;

    /**
     * @param {() => number} [opts.pricesValidFrom] prices received before this time (ms) are too old
     *   to trade on, e.g. from before the feed dropped (Infinity while it is down). Orders then wait
     *   for the next tick of their contract.
     */
    constructor(startingBalance = 10000, { instrumentService = null, simulation = {}, chargeRates = null, pricesValidFrom = null } = {}) {
        super();
        this.startingBalance = Number(startingBalance || 10000);
        this.virtualBalance = this.startingBalance;
        this.instrumentService = instrumentService || null;
        this.pricesValidFrom = typeof pricesValidFrom === 'function' ? pricesValidFrom : () => 0;
        this.chargeRates = normalizeChargeRates(chargeRates);
        this.day = istDayNumber();
        this.simulation = {
            fillDelayMs: Math.max(0, Number(simulation.fillDelayMs || 0)),
            partialFillRatio: simulation.partialFillRatio != null ? Number(simulation.partialFillRatio) : 1,
            rejectRate: Math.max(0, Math.min(1, Number(simulation.rejectRate || 0))),
            nextOutcomes: Array.isArray(simulation.nextOutcomes) ? [...simulation.nextOutcomes] : []
        };
    }

    configureSimulation({ fillDelayMs, partialFillRatio, rejectRate, nextOutcomes } = {}) {
        if (fillDelayMs !== undefined) this.simulation.fillDelayMs = Math.max(0, Number(fillDelayMs) || 0);
        if (partialFillRatio !== undefined) this.simulation.partialFillRatio = Math.max(0.01, Math.min(1, Number(partialFillRatio) || 1));
        if (rejectRate !== undefined) this.simulation.rejectRate = Math.max(0, Math.min(1, Number(rejectRate) || 0));
        if (Array.isArray(nextOutcomes)) this.simulation.nextOutcomes = [...nextOutcomes];
        return { ...this.simulation };
    }

    setChargeRates(rates) {
        this.chargeRates = normalizeChargeRates(rates);
        return { ...this.chargeRates };
    }

    changed() {
        this.onChange?.();
    }

    async reset(startingBalance = 10000) {
        for (const timer of this.pendingTimers) clearTimeout(timer);
        this.pendingTimers.clear();
        for (const order of [...this.waitingOrders.values()]) this.closeOrder(order, 'cancelled', 'Paper account was reset');
        this.orders = [];
        this.trades = [];
        this.positions = [];
        this.closedPositions = [];
        this.startingBalance = startingBalance;
        this.virtualBalance = startingBalance;
        this.realizedPnl = 0;
        this.chargesPaid = 0;
        this.carriedPnl = 0;
        this.changed();
        return this.getAccountSummary();
    }

    // ---------------------------------------------------------------- save, restore, new day

    /** Everything a restart needs to go on with the same account. */
    toState() {
        return {
            version: STATE_VERSION,
            day: this.day,
            startingBalance: this.startingBalance,
            virtualBalance: this.virtualBalance,
            realizedPnl: this.realizedPnl,
            chargesPaid: this.chargesPaid,
            carriedPnl: this.carriedPnl,
            orders: this.orders,
            trades: this.trades,
            positions: this.positions,
            closedPositions: this.closedPositions
        };
    }

    /** Load a saved account. False when it cannot be used; the account then stays as it is. */
    restoreState(state) {
        if (!state || state.version !== STATE_VERSION || !Array.isArray(state.positions) || !Array.isArray(state.orders)) return false;
        const num = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
        this.day = num(state.day, istDayNumber());
        this.startingBalance = num(state.startingBalance, this.startingBalance);
        this.virtualBalance = num(state.virtualBalance, this.startingBalance);
        this.realizedPnl = num(state.realizedPnl, 0);
        this.chargesPaid = num(state.chargesPaid, 0);
        this.carriedPnl = num(state.carriedPnl, 0);
        this.orders = state.orders;
        this.trades = Array.isArray(state.trades) ? state.trades : [];
        this.positions = state.positions;
        this.closedPositions = Array.isArray(state.closedPositions) ? state.closedPositions : [];
        this.waitingOrders = new Map(this.orders.filter((o) => WAITING_STATUSES.has(o.status)).map((o) => [o.orderid, o]));
        // Last known prices, marked as old: good enough only while the market is closed.
        for (const p of this.positions) {
            if (Number(p.ltp) > 0) this.quotes.set(String(p.tradingsymbol).toUpperCase(), { ltp: Number(p.ltp), bid: 0, ask: 0, updatedAt: 0 });
        }
        this.rollDay();
        return true;
    }

    /** At midnight IST a new trading day starts: the day's P&L, charges and order book begin at zero. */
    rollDay(now = Date.now()) {
        const today = istDayNumber(now);
        if (today === this.day) return false;
        this.day = today;
        for (const order of [...this.waitingOrders.values()]) this.closeOrder(order, 'cancelled', 'Order was valid for one day');
        this.virtualBalance = round2(this.virtualBalance + this.realizedPnl - this.chargesPaid);
        this.startingBalance = this.virtualBalance;
        this.realizedPnl = 0;
        this.chargesPaid = 0;
        this.carriedPnl = this.unrealizedPnl();
        this.orders = [];
        this.trades = [];
        this.closedPositions = [];
        this.changed();
        return true;
    }

    // ---------------------------------------------------------------- quotes

    /** Record the latest market quote (LTP, best bid, best ask) for realistic paper fills. */
    updateQuote(symbol, quoteOrTick = {}) {
        const target = String(symbol || '').trim().toUpperCase();
        if (!target) return;
        this.rollDay();
        const prev = this.quotes.get(target) || { ltp: 0, bid: 0, ask: 0, updatedAt: 0 };
        const extracted = extractBidAskFromTick(quoteOrTick);
        const ltp = Number(quoteOrTick.ltp);
        const nextLtp = Number.isFinite(ltp) && ltp > 0 ? ltp : prev.ltp;
        // Every tick carries its own bid and ask. Without them the last price counts, never the bid or ask of an older tick.
        const book = { bid: Math.max(0, extracted.bid), ask: Math.max(0, extracted.ask) };
        const next = { ltp: nextLtp, ...bookFor(nextLtp, book.bid, book.ask, prev), updatedAt: Date.now(), book };
        this.quotes.set(target, next);

        if (nextLtp > 0) {
            this.markPositionsAndRestingOrders(target, next);
        }
    }

    /** Convenience wrapper for LTP-only callers; preserves any existing bid/ask spread. */
    updateLtp(symbol, ltp) {
        const price = Number(ltp);
        if (!Number.isFinite(price) || price <= 0) return;
        const target = String(symbol || '').trim().toUpperCase();
        const prev = this.quotes.get(target) || { ltp: 0, bid: 0, ask: 0, updatedAt: 0 };
        const next = { ltp: price, bid: prev.bid, ask: prev.ask, updatedAt: Date.now() };
        this.quotes.set(target, next);
        this.markPositionsAndRestingOrders(target, next);
    }

    markPositionsAndRestingOrders(target, quote) {
        const price = Number(quote.ltp || 0);
        if (!(price > 0)) return;
        for (const position of this.positions) {
            if (String(position.tradingsymbol || '').toUpperCase() !== target) continue;
            position.ltp = price;
            const net = Number(position.netqty || 0);
            position.pnl = net > 0
                ? (price - Number(position.buyavgprice || 0)) * net
                : (Number(position.sellavgprice || 0) - price) * Math.abs(net);
        }
        if (this.waitingOrders.size === 0) return;
        for (const order of [...this.waitingOrders.values()]) {
            if (order.status !== 'trigger pending' || String(order.tradingsymbol || '').toUpperCase() !== target) continue;
            const side = order.transactiontype;
            const market = marketPrice(side, quote);
            if (order.ordertype === 'MARKET') {
                this.fillOrder(order, market, order.unfilledshares, { atLtp: !(bestPrice(side, quote) > 0) });
                continue;
            }
            if (order.ordertype !== 'LIMIT') continue;
            const limitPrice = Number(order.price || 0);
            if (!(limitPrice > 0)) continue;
            const reached = side === 'BUY' ? market <= limitPrice : market >= limitPrice;
            // The first price after an order that came without one decides like a new arrival at the
            // exchange (best available price); after that the order rests at its own limit.
            const newArrival = order.waitsForQuote === true;
            order.waitsForQuote = false;
            if (reached) this.fillOrder(order, newArrival ? market : limitPrice, order.unfilledshares, { atLtp: newArrival && !(bestPrice(side, quote) > 0) });
        }
    }

    /** The quote an order can trade on now, or null when the last price is missing or too old. */
    resolveQuoteFor(symbol, fallbackQuote = null) {
        const validFrom = this.pricesValidFrom();
        if (validFrom === Infinity) return null;
        const stored = this.quotes.get(symbol);
        if (stored && (stored.ask > 0 || stored.bid > 0 || stored.ltp > 0)) return stored.updatedAt >= validFrom ? stored : null;
        if (fallbackQuote && typeof fallbackQuote === 'object') {
            const extracted = extractBidAskFromTick(fallbackQuote);
            const ltp = Number(fallbackQuote.ltp || 0);
            if (extracted.ask > 0 || extracted.bid > 0 || ltp > 0) {
                return { ltp: ltp > 0 ? ltp : 0, bid: extracted.bid, ask: extracted.ask };
            }
        }
        return null;
    }

    /** False while the last price of this contract is missing or too old to trade on. */
    hasLivePrice(symbol) {
        return Boolean(this.resolveQuoteFor(String(symbol || '').trim().toUpperCase()));
    }

    // ---------------------------------------------------------------- cash and holdings

    /** Contracts held now: more than 0 when bought, less than 0 when sold short. */
    netQuantity(symbol, producttype = null) {
        const target = String(symbol || '').trim().toUpperCase();
        return this.positions.reduce((sum, p) => (String(p.tradingsymbol || '').toUpperCase() === target
            && (!producttype || p.producttype === producttype) ? sum + Number(p.netqty || 0) : sum), 0);
    }

    /** Balance, what the open positions cost, what waiting buys may cost, and what is left. */
    cash() {
        const balance = this.virtualBalance + this.realizedPnl - this.chargesPaid;
        const used = this.positions.reduce((sum, p) => {
            const net = Number(p.netqty || 0);
            return sum + (Math.abs(net) * Number((net > 0 ? p.buyavgprice : p.sellavgprice) || 0));
        }, 0);
        let reserved = 0;
        for (const order of this.waitingOrders.values()) {
            if (order.transactiontype === 'BUY') reserved += Number(order.unfilledshares || 0) * Number(order.reservePrice || order.price || 0);
        }
        return { balance, used, reserved, free: balance - used - reserved };
    }

    /** Why this buy cannot be paid, or null. Buying back a short position needs no cash. */
    cashProblem({ symbol, side, qty, producttype, price }) {
        if (side !== 'BUY') return null;
        const short = Math.max(0, -this.netQuantity(symbol, producttype));
        const needed = Math.max(0, qty - short) * price;
        const free = Math.max(0, this.cash().free);
        if (needed <= free + 0.005) return null;
        return `NOT_ENOUGH_CASH: this buy costs ${rupees(needed)}, but only ${rupees(free)} of the paper balance is free.`;
    }

    /** What the screens show about a contract: from the order, else from the contract list. */
    contractDetails(symbol, params) {
        const listed = this.instrumentService?.getBySymbol?.(symbol);
        const isOption = Boolean(listed?.instrumentType?.startsWith('OPT'));
        return {
            name: params.name || listed?.name || symbol,
            instrumentType: params.instrumentType || listed?.instrumentType || '',
            strikePrice: params.strikePrice ?? (isOption ? listed.strike : null),
            expiryDate: params.expiryDate || listed?.expiry || null,
            optionType: params.optionType || (isOption ? symbol.slice(-2) : '-')
        };
    }

    lotSizeOf(symbol, exchange) {
        if (!this.instrumentService || !FNO_EXCHANGES.has(String(exchange || '').toUpperCase())) return 1;
        return Math.max(1, Number(this.instrumentService.getBySymbol?.(symbol)?.lotSize) || 1);
    }

    validateLotSize(symbol, exchange, qty) {
        const lotSize = this.lotSizeOf(symbol, exchange);
        if (qty % lotSize !== 0) {
            throw new Error(`ORDER_LOT_SIZE_INVALID: quantity ${qty} for ${symbol} must be a multiple of lot size ${lotSize}.`);
        }
    }

    nextSimulatedOutcome() {
        if (this.simulation.nextOutcomes.length > 0) {
            return this.simulation.nextOutcomes.shift();
        }
        if (this.simulation.rejectRate > 0 && Math.random() < this.simulation.rejectRate) {
            return 'REJECT';
        }
        if (this.simulation.partialFillRatio > 0 && this.simulation.partialFillRatio < 1) {
            return { type: 'PARTIAL', ratio: this.simulation.partialFillRatio };
        }
        return 'FILL';
    }

    // ---------------------------------------------------------------- orders

    async placeOrder(params, options = {}) {
        const symbol = String(params?.tradingsymbol || '').trim().toUpperCase();
        const qty = Number(params?.quantity || 0);
        if (!symbol) throw new Error('Paper trading symbol is required');
        if (!Number.isFinite(qty) || !Number.isInteger(qty) || qty <= 0) {
            throw new Error('Paper trading quantity must be a positive integer');
        }
        const ordertype = params.ordertype ? String(params.ordertype).toUpperCase() : 'LIMIT';
        const side = String(params.transactiontype || 'BUY').toUpperCase();
        if (!['BUY', 'SELL'].includes(side)) throw new Error('Paper trading side must be BUY or SELL');
        if (!VALID_ORDER_TYPES.has(ordertype)) throw new Error('Paper trading order type must be MARKET or LIMIT');
        this.validateLotSize(symbol, params.exchange, qty);
        this.rollDay();

        const orderid = `PAPER-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const producttype = params.producttype || 'INTRADAY';
        const quote = this.resolveQuoteFor(symbol, options?.marketQuote || null);
        const quoteExecPx = marketPrice(side, quote);
        const atLtp = !(bestPrice(side, quote) > 0);
        const limitPrice = Number(params.price || 0);
        const knownPrice = Number(this.quotes.get(symbol)?.ltp || 0) || extractBidAskFromTick(options?.marketQuote).ask || Number(options?.marketQuote?.ltp || 0);

        const order = {
            orderid,
            uniqueorderid: orderid,
            tradingsymbol: symbol,
            symboltoken: params.symboltoken,
            transactiontype: side,
            exchange: params.exchange || 'NSE',
            ordertype,
            producttype,
            quantity: qty,
            price: limitPrice > 0 ? limitPrice : quoteExecPx,
            limitPrice: ordertype === 'LIMIT' ? limitPrice : null,
            averageprice: 0,
            filledshares: 0,
            unfilledshares: qty,
            triggerprice: Number(params.triggerprice || 0),
            ...this.contractDetails(symbol, params),
            automated: params.automated === true,
            strategyId: params.strategyId || null,
            ruleId: params.ruleId || null,
            legId: params.legId || null,
            status: 'trigger pending',
            createdAt: Date.now()
        };
        const refuse = (text, { listed = true } = {}) => {
            if (listed) {
                Object.assign(order, { status: 'rejected', text, updatedAt: Date.now() });
                this.orders.unshift(order);
                this.changed();
            }
            return { status: false, data: null, message: text };
        };

        // Simulated broker rejection
        const outcome = this.nextSimulatedOutcome();
        if (outcome === 'REJECT' || outcome?.type === 'REJECT') return refuse(outcome?.reason || 'PAPER_SIMULATED_REJECTION');

        const isMarket = ordertype === 'MARKET';
        if (!isMarket && !(limitPrice > 0)) {
            return refuse(`NO_VALID_QUOTE: paper ${side} LIMIT order for ${symbol} requires a positive limit price.`, { listed: false });
        }
        // Never invent a price: without any price for this contract nothing can be judged.
        if (!(quoteExecPx > 0) && (isMarket || order.automated) && !(knownPrice > 0)) {
            return refuse(`NO_VALID_QUOTE: paper ${side} ${ordertype} order for ${symbol} rejected because no valid bid/ask/LTP quote is available.`, { listed: false });
        }

        // An order without a usable price now (no tick yet, or the feed is down) waits for the next tick.
        const fillsNow = quoteExecPx > 0
            && (isMarket || (side === 'BUY' ? limitPrice >= quoteExecPx : limitPrice <= quoteExecPx));
        order.reservePrice = fillsNow ? quoteExecPx : (limitPrice || knownPrice);
        const noCash = this.cashProblem({ symbol, side, qty, producttype, price: order.reservePrice });
        if (noCash) return refuse(noCash);

        const partialRatio = (typeof outcome === 'object' && outcome?.type === 'PARTIAL')
            ? Math.max(0.01, Math.min(1, Number(outcome.ratio) || 1))
            : 1;
        // The exchange fills whole lots only.
        const lotSize = this.lotSizeOf(symbol, params.exchange);
        const fillQty = partialRatio < 1 ? Math.max(1, Math.floor((qty * partialRatio) / lotSize)) * lotSize : qty;
        const delayMs = this.simulation.fillDelayMs;

        this.orders.unshift(order);
        this.waitingOrders.set(orderid, order);

        if (fillsNow && delayMs === 0) {
            this.fillOrder(order, quoteExecPx, fillQty, { atLtp });
            return {
                status: true,
                data: {
                    orderid,
                    uniqueorderid: orderid,
                    pending: order.unfilledshares > 0,
                    fillPrice: quoteExecPx,
                    filledAtLtp: atLtp,
                    filledShares: fillQty,
                    unfilledShares: order.unfilledshares,
                    status: order.status
                },
                message: fillQty < qty ? `Paper order partially filled (${fillQty}/${qty})` : 'Paper order accepted'
            };
        }

        const pendingData = { orderid, uniqueorderid: orderid, pending: true, fillPrice: null, filledShares: 0, unfilledShares: qty };
        if (fillsNow) {
            order.status = 'open';
            const timer = setTimeout(() => {
                this.pendingTimers.delete(timer);
                if (this.waitingOrders.has(orderid)) this.fillOrder(order, quoteExecPx, fillQty, { atLtp });
            }, delayMs);
            timer.unref?.();
            this.pendingTimers.add(timer);
            this.changed();
            return { status: true, data: { ...pendingData, status: 'open' }, message: 'Paper order queued (simulated delay)' };
        }

        order.waitsForQuote = !(quoteExecPx > 0);
        this.changed();
        return {
            status: true,
            data: { ...pendingData, status: 'trigger pending', waitsForQuote: order.waitsForQuote },
            message: order.waitsForQuote ? 'Paper order waits for the next live price' : 'Paper LIMIT order resting on book'
        };
    }

    /**
     * Fill `quantity` of a waiting order at `price`; the rest (if any) keeps waiting.
     * atLtp: there was no bid or ask, so `price` is the last price. The order says so (`filledAtLtp`).
     */
    fillOrder(order, price, quantity, { atLtp = false } = {}) {
        const qty = Math.min(Number(quantity) || 0, Number(order.unfilledshares) || 0);
        if (!(price > 0) || qty <= 0) return;
        const filledBefore = Number(order.filledshares || 0);
        order.averageprice = ((Number(order.averageprice || 0) * filledBefore) + (price * qty)) / (filledBefore + qty);
        order.price = price;
        order.filledshares = filledBefore + qty;
        order.unfilledshares = Number(order.quantity) - order.filledshares;
        order.waitsForQuote = false;
        if (atLtp) order.filledAtLtp = true;
        order.updatedAt = Date.now();
        if (order.unfilledshares > 0) {
            order.status = 'partially filled';
        } else {
            order.status = 'complete';
            this.waitingOrders.delete(order.orderid);
        }
        this.executeFill(order, price, qty);
        this.changed();
        this.emitOrder(order, price, qty);
    }

    /** End a waiting order without (further) fills. */
    closeOrder(order, status, text = '') {
        order.status = status;
        order.updatedAt = Date.now();
        if (text) order.text = text;
        this.waitingOrders.delete(order.orderid);
        this.emitOrder(order, 0, 0);
    }

    emitOrder(order, fillPrice, fillQty) {
        try {
            this.emit('order:update', { order, fillPrice, fillQty });
        } catch {
            // A listener failure must never undo a fill.
        }
    }

    executeFill(order, fillPrice, filledQuantity = order.quantity) {
        const execQty = Math.max(1, Number(filledQuantity || order.quantity));
        const part = this.trades.filter((t) => t.orderid === order.orderid).length;
        const fillValue = fillPrice * execQty;
        const chargeBreakdown = calculateOrderCharges({
            side: order.transactiontype,
            price: fillPrice,
            quantity: execQty,
            rates: this.chargeRates
        });
        this.chargesPaid = Math.round((this.chargesPaid + chargeBreakdown.total) * 100) / 100;
        const trade = {
            tradeid: part > 0 ? `TR-${order.orderid}-${part + 1}` : `TR-${order.orderid}`,
            orderid: order.orderid,
            tradingsymbol: order.tradingsymbol,
            symboltoken: order.symboltoken,
            transactiontype: order.transactiontype,
            exchange: order.exchange,
            producttype: order.producttype,
            price: fillPrice,
            quantity: execQty,
            tradevalue: fillValue,
            charges: chargeBreakdown.total,
            chargeBreakdown,
            filltime: Date.now()
        };
        this.trades.unshift(trade);

        // Update positions
        let pos = this.positions.find((p) => p.tradingsymbol === order.tradingsymbol && p.producttype === order.producttype);
        if (!pos) {
            pos = {
                tradingsymbol: order.tradingsymbol,
                symbolname: order.name || order.tradingsymbol,
                stockName: order.name || order.tradingsymbol,
                symboltoken: order.symboltoken,
                exchange: order.exchange,
                producttype: order.producttype,
                instrumentType: order.instrumentType,
                strikePrice: order.strikePrice,
                expiryDate: order.expiryDate,
                optionType: order.optionType,
                buyavgprice: order.transactiontype === 'BUY' ? fillPrice : 0,
                sellavgprice: order.transactiontype === 'SELL' ? fillPrice : 0,
                ltp: fillPrice,
                netqty: order.transactiontype === 'BUY' ? execQty : -execQty,
                quantity: execQty,
                pnl: 0,
                realizedPnl: 0,
                status: 'Open',
                openedAt: Date.now()
            };
            this.positions.push(pos);
            return;
        }
        const currentNet = Number(pos.netqty || 0);
        const orderDelta = order.transactiontype === 'BUY' ? execQty : -execQty;
        const nextNet = currentNet + orderDelta;

        if (currentNet > 0 && orderDelta > 0) {
            pos.buyavgprice = ((Number(pos.buyavgprice || 0) * currentNet) + (fillPrice * orderDelta)) / nextNet;
        } else if (currentNet < 0 && orderDelta < 0) {
            pos.sellavgprice = ((Number(pos.sellavgprice || 0) * Math.abs(currentNet)) + (fillPrice * Math.abs(orderDelta))) / Math.abs(nextNet);
        }

        if ((currentNet > 0 && orderDelta < 0) || (currentNet < 0 && orderDelta > 0)) {
            const closedQty = Math.min(Math.abs(currentNet), Math.abs(orderDelta));
            const entryPrice = currentNet > 0 ? pos.buyavgprice : pos.sellavgprice;
            const pnl = currentNet > 0 ? (fillPrice - entryPrice) * closedQty : (entryPrice - fillPrice) * closedQty;
            this.realizedPnl += pnl;
            pos.realizedPnl = (pos.realizedPnl || 0) + pnl;
        }

        pos.netqty = nextNet;
        pos.quantity = Math.abs(nextNet);
        pos.ltp = fillPrice;
        const flipped = (currentNet > 0 && nextNet < 0) || (currentNet < 0 && nextNet > 0) || currentNet === 0;
        if (nextNet > 0) {
            if (flipped) {
                pos.buyavgprice = fillPrice;
                pos.sellavgprice = 0;
            }
            pos.pnl = (fillPrice - Number(pos.buyavgprice || fillPrice)) * nextNet;
        } else if (nextNet < 0) {
            if (flipped) {
                pos.sellavgprice = fillPrice;
                pos.buyavgprice = 0;
            }
            pos.pnl = (Number(pos.sellavgprice || fillPrice) - fillPrice) * Math.abs(nextNet);
        }
        if (nextNet === 0) {
            pos.status = 'Closed';
            pos.quantity = Math.abs(currentNet);
            pos.ltp = fillPrice;
            pos.exitPrice = fillPrice;
            pos.closedAt = Date.now();
            pos.pnl = pos.realizedPnl || 0;
            this.closedPositions.unshift({ ...pos });
            this.positions = this.positions.filter((p) => p !== pos);
        }
    }

    async modifyOrder(params) {
        const order = this.waitingOrders.get(String(params?.orderid || ''));
        if (!order) return { status: false, message: 'This paper order is no longer waiting' };
        if (Number(params.price) > 0) {
            order.price = Number(params.price);
            if (order.ordertype === 'LIMIT') order.limitPrice = order.price;
            order.reservePrice = order.price;
        }
        if (params.triggerprice !== undefined) order.triggerprice = Number(params.triggerprice);
        const quantity = Number(params.quantity);
        if (Number.isInteger(quantity) && quantity > Number(order.filledshares || 0)) {
            order.quantity = quantity;
            order.unfilledshares = quantity - Number(order.filledshares || 0);
        }
        order.updatedAt = Date.now();
        this.changed();
        return { status: true, data: { orderid: order.orderid }, message: 'Paper order modified' };
    }

    async cancelOrder(params) {
        const orderId = String(params?.orderid || '');
        const order = this.waitingOrders.get(orderId);
        if (!order) {
            const done = this.orders.find((o) => o.orderid === orderId);
            return { status: false, message: done ? `Paper order is already ${done.status}` : 'Paper order not found' };
        }
        this.closeOrder(order, 'cancelled', params?.reason || '');
        this.changed();
        return { status: true, data: { orderid: order.orderid }, message: 'Paper order cancelled' };
    }

    async getOrderBook() {
        this.rollDay();
        return { status: true, data: [...this.orders] };
    }

    async getOrderStatus(orderId) {
        const order = this.orders.find((o) => o.orderid === String(orderId) || o.uniqueorderid === String(orderId));
        if (!order) return { status: false, message: 'Paper order not found' };
        return { status: true, data: { ...order, orderstatus: order.status } };
    }

    async getTradeBook() {
        this.rollDay();
        return { status: true, data: [...this.trades] };
    }

    async getPositions() {
        return { status: true, data: [...this.positions] };
    }

    async getClosedPositions() {
        this.rollDay();
        return { status: true, data: [...this.closedPositions] };
    }

    unrealizedPnl() {
        let total = 0;
        for (const p of this.positions) {
            const net = Number(p.netqty || 0);
            if (net > 0) total += ((p.ltp || p.buyavgprice) - p.buyavgprice) * net;
            else if (net < 0) total += (p.sellavgprice - (p.ltp || p.sellavgprice)) * Math.abs(net);
        }
        return total;
    }

    /** Balance, P&L of the day and charges at the prices of this moment. */
    summary() {
        this.rollDay();
        const unrealizedPnl = this.unrealizedPnl();
        const grossDayPnl = this.realizedPnl + unrealizedPnl - this.carriedPnl;
        const chargesPaid = round2(this.chargesPaid);
        const netDayPnl = grossDayPnl - chargesPaid;
        const { balance, used, reserved, free } = this.cash();

        return {
            currency: 'INR',
            isPaper: true,
            coins: round2(balance),
            startingCoins: this.startingBalance,
            balance: round2(balance),
            usedMargin: round2(used),
            reservedCash: round2(reserved),
            availableFunds: round2(free),
            grossRealizedPnl: round2(this.realizedPnl),
            realizedPnl: round2(this.realizedPnl),
            netRealizedPnl: round2(this.realizedPnl - chargesPaid),
            unrealizedPnl: round2(unrealizedPnl),
            grossDayPnl: round2(grossDayPnl),
            chargesPaid,
            netDayPnl: round2(netDayPnl),
            // Universal Exit and displayed Day P&L use Net P&L (after statutory + brokerage charges)
            dayPnl: round2(netDayPnl),
            totalPnl: round2(netDayPnl),
            chargeRates: { ...this.chargeRates }
        };
    }

    async getAccountSummary() {
        return { status: true, data: this.summary() };
    }

    /** Set the paper balance. Only the cash changes: open positions, orders and the day's P&L stay. */
    async setCapital(startingBalance) {
        const amount = Number(startingBalance);
        if (!Number.isFinite(amount) || amount <= 0) throw new Error('Paper trading amount must be greater than zero');
        this.startingBalance = amount;
        this.virtualBalance = amount - (this.realizedPnl - this.chargesPaid);
        this.changed();
        return this.getAccountSummary();
    }
}
