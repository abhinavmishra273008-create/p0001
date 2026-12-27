// Follows every order until the broker says what happened to it: filled, partly filled, refused
// or cancelled. Nothing is booked before that.
//
// Where the news comes from, whichever is first:
//   paper: the paper broker's own 'order:update' event;
//   live:  the order WebSocket (handleOrderUpdate), else a status request now and then.
//
// An order with a time limit is cancelled when it is not filled by then. The result is reported
// only when it is certain: while the broker cannot be asked, the tracker keeps asking.
//
// Time comes from runDue(now): the server calls it from a timer, a tick replay from its simulated
// clock.
import { logInfo, logWarn } from '../logger.js';

const DONE_STATUSES = new Set(['complete', 'rejected', 'cancelled', 'canceled']);
const CLOCK_MS = 50;
// A live order is asked for after 0.3 s, then less and less often (the order stream is faster).
const ASK_DELAYS_MS = [300, 700, 1_500, 3_000, 5_000];
const SLOW_ASK_MS = 20_000;
// How long the rest of a partly filled order may still take.
const PARTIAL_WAIT_MS = 1_000;
const CANCEL_AGAIN_MS = 2_000;
const ALERT_AFTER_MS = 10_000;
// An order whose answer got lost was not placed when two order books in a row do not show it,
// the second one at least this long after it was sent.
const LOST_SURE_AFTER_MS = 5_000;
const LOST_ASK_MS = 3_000;
// A finished order normally carries its average price; ask this often before giving up on it.
const PRICE_ASKS = 8;

/**
 * Angel's order WebSocket nests the order under `orderData`; REST order rows are flat.
 * Returns one flat shape: { orderid, uniqueorderid, tradingsymbol, status, averageprice, filledshares }.
 */
export function unwrapOrderUpdate(payload) {
    if (!payload || typeof payload !== 'object') return null;
    const order = payload.orderData && typeof payload.orderData === 'object'
        ? { ...payload, ...payload.orderData }
        : { ...payload };
    delete order.orderData;
    const status = String(order.orderstatus ?? order.status ?? '').trim().toLowerCase();
    const num = (value) => {
        const n = Number(value);
        return Number.isFinite(n) ? n : 0;
    };
    return {
        ...order,
        orderid: order.orderid != null ? String(order.orderid) : null,
        uniqueorderid: order.uniqueorderid != null ? String(order.uniqueorderid) : null,
        tradingsymbol: order.tradingsymbol != null ? String(order.tradingsymbol) : null,
        status,
        averageprice: num(order.averageprice),
        filledshares: num(order.filledshares),
        unfilledshares: num(order.unfilledshares),
        quantity: num(order.quantity),
        text: order.text != null ? String(order.text) : ''
    };
}

export class OrderFillTracker {
    /**
     * @param {object} [opts]
     * @param {(alert: { symbol, orderId, message }) => void} [opts.onAlert] - an order whose state cannot be found out
     * @param {boolean} [opts.ownClock=true] - false when the caller drives runDue() itself (replay)
     */
    constructor({ onAlert = null, ownClock = true } = {}) {
        this.onAlert = typeof onAlert === 'function' ? onAlert : () => {};
        this.ownClock = ownClock;
        this.orders = new Map();
        this.waits = new Set();
        this.paperBrokers = new WeakSet();
        this.clock = null;
        this.seq = 0;
    }

    /**
     * Follow an accepted order until it is finished.
     * waitMs: cancel it when it is not filled by then (null: it may wait as long as the broker lets it).
     * onFill({ quantity, price }): called for each part as it is filled (price 0: the broker did not say).
     * Resolves to { orderId, status: 'FILLED' | 'PARTIAL' | 'NOT_FILLED', filledQty, avgPrice, fillAt, filledAtLtp, reason, text }.
     * filledAtLtp: a paper order that had no bid or ask, so it got the last price.
     */
    follow({ orderId, uniqueOrderId = null, filledQty = 0, avgPrice = 0, ...order }) {
        const entry = this.add(order);
        entry.orderId = String(orderId);
        entry.uniqueOrderId = uniqueOrderId ? String(uniqueOrderId) : null;
        entry.filledQty = Number(filledQty) || 0;
        entry.avgPrice = Number(avgPrice) || 0;
        if (entry.filledQty > 0) this.shortenWait(entry);
        // It may have finished before anyone listened (paper), so look at it once now.
        if (entry.paper) this.readPaper(entry);
        return entry.promise;
    }

    /**
     * Find out what happened to an order whose answer got lost: it is looked up in the order book
     * (by its tag, else by contract, side and quantity) and then followed like any other order.
     * Resolves like follow(), with status 'NOT_PLACED' when the broker never got it.
     */
    followLost({ tag = null, sentAt = Date.now(), isKnownOrder = () => false, ...order }) {
        const entry = this.add(order);
        entry.lost = { tag, sentAt, isKnownOrder, missing: 0, lastBookAt: 0 };
        entry.nextAskAt = sentAt + 1_000;
        return entry.promise;
    }

    add({ router, symbol, side, quantity, waitMs = null, isExit = false, automated = false, strategyId = null, legId = null, onFill = null }) {
        const now = Date.now();
        const paper = router?.isPaperMode?.() ? router.paperBroker : null;
        const entry = {
            key: this.seq += 1,
            router,
            paper,
            symbol: String(symbol || '').toUpperCase(),
            side,
            quantity: Number(quantity) || 0,
            isExit,
            automated,
            strategyId,
            legId,
            onFill,
            reportedQty: 0,
            reportedValue: 0,
            orderId: null,
            uniqueOrderId: null,
            lost: null,
            startedAt: now,
            deadlineAt: waitMs == null ? Infinity : now + Number(waitMs),
            cancelSentAt: 0,
            reason: '',
            filledQty: 0,
            avgPrice: 0,
            fillAt: null,
            filledAtLtp: false,
            asks: 0,
            asking: false,
            nextAskAt: paper ? Infinity : now + ASK_DELAYS_MS[0],
            alerted: false
        };
        entry.promise = new Promise((resolve) => { entry.resolve = resolve; });
        this.orders.set(entry.key, entry);
        if (paper) this.listenToPaper(paper);
        this.startClock();
        return entry;
    }

    /** Orders still followed, for status screens. */
    list(filter = () => true) {
        return Array.from(this.orders.values()).filter(filter);
    }

    /** Stop waiting for these orders: cancel them now. Resolves when it is known how each one ended. */
    async finishNow(filter = () => true, reason = 'CANCELLED_BY_APP') {
        const found = this.list(filter);
        for (const entry of found) {
            entry.reason = entry.reason || reason;
            entry.deadlineAt = 0;
        }
        this.runDue();
        return Promise.all(found.map((entry) => entry.promise));
    }

    /** Resolves after `ms` of this tracker's clock (simulated time in a replay). */
    wait(ms) {
        return new Promise((resolve) => {
            this.waits.add({ at: Date.now() + ms, resolve });
            this.startClock();
        });
    }

    // ---------------------------------------------------------------- clock

    startClock() {
        if (!this.ownClock || this.clock) return;
        this.clock = setInterval(() => this.runDue(), CLOCK_MS);
        this.clock.unref?.();
    }

    stopClockWhenIdle() {
        if (this.orders.size > 0 || this.waits.size > 0 || !this.clock) return;
        clearInterval(this.clock);
        this.clock = null;
    }

    /** Do everything that is due at `now`: cancel late orders, ask for news. */
    runDue(now = Date.now()) {
        for (const wait of [...this.waits]) {
            if (now < wait.at) continue;
            this.waits.delete(wait);
            wait.resolve();
        }
        for (const entry of [...this.orders.values()]) {
            if (!entry.orderId) {
                if (now >= entry.nextAskAt) void this.search(entry);
                this.alertWhenLate(entry, now, entry.lost.sentAt);
                continue;
            }
            if (now >= entry.deadlineAt && now - entry.cancelSentAt >= CANCEL_AGAIN_MS) void this.cancel(entry, now);
            if (now >= entry.nextAskAt) void this.ask(entry);
            if (entry.cancelSentAt > 0) this.alertWhenLate(entry, now, entry.firstCancelAt);
        }
        this.stopClockWhenIdle();
    }

    alertWhenLate(entry, now, since) {
        if (entry.alerted || now - since < ALERT_AFTER_MS) return;
        entry.alerted = true;
        const message = `Order for ${entry.symbol} (${entry.side} ${entry.quantity}): the broker does not say what happened to it. No new order is sent for this trade until that is known. Please look into the order book of your broker.`;
        logWarn(`ORDER STATE UNKNOWN: ${message}`, { orderId: entry.orderId });
        this.onAlert({ symbol: entry.symbol, orderId: entry.orderId, message });
    }

    // ---------------------------------------------------------------- paper

    listenToPaper(paper) {
        if (this.paperBrokers.has(paper)) return;
        this.paperBrokers.add(paper);
        paper.on('order:update', ({ order }) => {
            const entry = this.find(order.orderid);
            if (entry) this.applyRow(entry, unwrapOrderUpdate(order));
        });
    }

    readPaper(entry) {
        const order = entry.paper.orders.find((o) => o.orderid === entry.orderId);
        if (order) this.applyRow(entry, unwrapOrderUpdate(order));
        else this.finish(entry, 'NOT_FILLED', { reason: 'ORDER_NOT_FOUND' });
    }

    // ---------------------------------------------------------------- live

    find(orderId, uniqueOrderId = null) {
        for (const entry of this.orders.values()) {
            if (orderId && entry.orderId === String(orderId)) return entry;
            if (uniqueOrderId && entry.uniqueOrderId === String(uniqueOrderId)) return entry;
        }
        return null;
    }

    /** Order WebSocket update (nested or flat payload). */
    handleOrderUpdate(payload) {
        const row = unwrapOrderUpdate(payload);
        const entry = row ? this.find(row.orderid, row.uniqueorderid) : null;
        if (!entry || !row.status) return false;
        this.applyRow(entry, row);
        return true;
    }

    /** Ask the broker for the state of one order. */
    async ask(entry) {
        if (entry.asking) return;
        entry.asking = true;
        entry.nextAskAt = Infinity;
        try {
            const row = await this.readStatus(entry);
            if (row && this.orders.has(entry.key)) this.applyRow(entry, row);
        } finally {
            entry.asking = false;
            entry.asks += 1;
            const waitsLong = entry.deadlineAt === Infinity && entry.asks > ASK_DELAYS_MS.length;
            entry.nextAskAt = Date.now() + (waitsLong ? SLOW_ASK_MS : ASK_DELAYS_MS[Math.min(entry.asks, ASK_DELAYS_MS.length - 1)]);
        }
    }

    async readStatus(entry) {
        try {
            const res = await entry.router.getOrderStatus(entry.uniqueOrderId || entry.orderId);
            const row = unwrapOrderUpdate(res?.data);
            if (row?.status) return row;
        } catch {
            // Try the order book below.
        }
        const rows = await this.readOrderBook(entry);
        return rows?.find((row) => row.orderid === entry.orderId || (entry.uniqueOrderId && row.uniqueorderid === entry.uniqueOrderId)) || null;
    }

    /** Rows of a new order book, or null when the broker did not answer. */
    async readOrderBook(entry) {
        try {
            const book = await entry.router.getOrderBook({ fresh: true });
            if (book?.status !== true) return null;
            return (Array.isArray(book.data) ? book.data : []).map(unwrapOrderUpdate);
        } catch {
            return null;
        }
    }

    /** Look for an order whose answer got lost. */
    async search(entry) {
        if (entry.asking) return;
        entry.asking = true;
        entry.nextAskAt = Infinity;
        const { tag, sentAt, isKnownOrder } = entry.lost;
        const askedAt = Date.now();
        const rows = await this.readOrderBook(entry);
        entry.asking = false;
        entry.nextAskAt = Date.now() + LOST_ASK_MS;
        if (!rows) return;
        const mine = rows.find((row) => tag && row.ordertag === tag)
            || rows.find((row) => !row.ordertag && row.orderid && !isKnownOrder(row.orderid)
                && String(row.tradingsymbol || '').toUpperCase() === entry.symbol
                && String(row.transactiontype || '').toUpperCase() === entry.side
                && row.quantity === entry.quantity);
        if (mine) {
            logInfo(`Order for ${entry.symbol} found in the order book after its answer got lost`, { orderId: mine.orderid, status: mine.status });
            entry.lost = null;
            entry.orderId = mine.orderid;
            entry.uniqueOrderId = mine.uniqueorderid;
            this.applyRow(entry, mine);
            return;
        }
        if (askedAt - sentAt >= LOST_SURE_AFTER_MS) entry.lost.missing += 1;
        if (entry.lost.missing >= 2) this.finish(entry, 'NOT_PLACED', { reason: 'ORDER_NOT_PLACED', text: 'The broker never received this order' });
    }

    async cancel(entry, now = Date.now()) {
        entry.firstCancelAt = entry.firstCancelAt || now;
        entry.cancelSentAt = now;
        entry.reason = entry.reason || 'NOT_FILLED_IN_TIME';
        try {
            await entry.router.cancelOrder({ variety: 'NORMAL', orderid: entry.orderId, reason: entry.reason });
        } catch {
            // Refused or no answer: the order itself shows below what is true.
        }
        // The answer to a cancel does not say how much was filled before it.
        if (!entry.paper && this.orders.has(entry.key)) entry.nextAskAt = 0;
    }

    // ---------------------------------------------------------------- result

    shortenWait(entry) {
        if (entry.deadlineAt !== Infinity) entry.deadlineAt = Math.min(entry.deadlineAt, Date.now() + PARTIAL_WAIT_MS);
    }

    applyRow(entry, row) {
        if (!this.orders.has(entry.key)) return;
        if (row.averageprice > 0) entry.avgPrice = row.averageprice;
        if (row.filledAtLtp) entry.filledAtLtp = true;
        const filled = row.status === 'complete' ? (row.filledshares || entry.quantity) : row.filledshares;
        if (filled > entry.filledQty) {
            entry.filledQty = filled;
            entry.fillAt = Date.now();
            this.shortenWait(entry);
        }
        this.reportFill(entry);
        if (!DONE_STATUSES.has(row.status)) return;
        if (entry.filledQty > 0 && !(entry.avgPrice > 0) && entry.asks < PRICE_ASKS && !entry.paper) {
            // Done, but the price is still missing: it comes with the next answer.
            entry.nextAskAt = Math.min(entry.nextAskAt, Date.now() + ASK_DELAYS_MS[0]);
            return;
        }
        const status = entry.filledQty <= 0 ? 'NOT_FILLED' : (entry.filledQty >= entry.quantity ? 'FILLED' : 'PARTIAL');
        this.finish(entry, status, { reason: row.status === 'rejected' ? 'ORDER_REJECTED' : entry.reason, text: row.text });
    }

    /** Tell about the part that was filled since the last time, at its own price. */
    reportFill(entry, { priceUnknown = false } = {}) {
        const quantity = entry.filledQty - entry.reportedQty;
        if (!entry.onFill || quantity <= 0 || (!(entry.avgPrice > 0) && !priceUnknown)) return;
        const value = entry.avgPrice * entry.filledQty;
        const price = value > 0 ? (value - entry.reportedValue) / quantity : 0;
        entry.reportedQty = entry.filledQty;
        entry.reportedValue = value;
        entry.onFill({ quantity, price });
    }

    finish(entry, status, { reason = '', text = '' } = {}) {
        if (!this.orders.delete(entry.key)) return;
        this.reportFill(entry, { priceUnknown: true });
        entry.resolve({
            orderId: entry.orderId,
            uniqueOrderId: entry.uniqueOrderId,
            status,
            filledQty: entry.filledQty,
            avgPrice: entry.avgPrice,
            fillAt: entry.fillAt || Date.now(),
            filledAtLtp: entry.filledAtLtp,
            waitedMs: Date.now() - entry.startedAt,
            reason,
            text
        });
        this.stopClockWhenIdle();
    }

    /** Stop asking (shutdown). Followed orders stay open at the broker. */
    stop() {
        if (this.clock) clearInterval(this.clock);
        this.clock = null;
        this.orders.clear();
        this.waits.clear();
    }
}
