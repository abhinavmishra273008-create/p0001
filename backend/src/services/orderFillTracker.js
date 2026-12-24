// Live entry fills: the real average price replaces the interim price risk management
// started with, as soon as the broker says the order is filled.
//
// Two sources, whichever arrives first:
//   1. the order WebSocket (handleOrderUpdate), the fastest path;
//   2. a 1-second order-status poll per pending order (the WebSocket can drop or lag).
// Polling stops on fill, rejection/cancellation, or after maxPolls; on giving up, the
// interim price is kept and the stop / CTC rules run on it (logged as unconfirmed).
import { logInfo, logWarn } from '../logger.js';

const DONE_STATUSES = new Set(['complete', 'rejected', 'cancelled', 'canceled']);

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
     * @param {object} opts
     * @param {object} opts.riskService - has applyFill({ symbol, orderId, uniqueOrderId, avgPrice }) and abandonPendingFill(...)
     * @param {(accountId: string) => object|null} opts.getRouter - router with getOrderStatus(uniqueOrderId)
     * @param {number} [opts.pollMs=1000]
     * @param {number} [opts.maxPolls=15]
     */
    constructor({ riskService, getRouter = () => null, timelineTracker = null, pollMs = 1_000, initialPollMs = null, maxPolls = 15 } = {}) {
        this.riskService = riskService;
        this.getRouter = getRouter;
        this.timelineTracker = timelineTracker;
        this.pollMs = Math.max(100, Number(pollMs) || 1_000);
        this.initialPollMs = initialPollMs != null ? Math.max(50, Number(initialPollMs) || this.pollMs) : this.pollMs;
        this.maxPolls = Math.max(1, Number(maxPolls) || 15);
        // orderId -> { symbol, orderId, uniqueOrderId, accountId, router, polls, timer }
        this.pending = new Map();
    }

    /** Start watching a live entry order until its fill price is known. */
    track({ symbol, orderId, uniqueOrderId = null, accountId = 'PRIMARY', router = null, quantity = 0 }) {
        if (!symbol || !orderId) return;
        const key = String(orderId);
        if (this.pending.has(key)) return;
        const entry = {
            symbol: String(symbol).toUpperCase(),
            orderId: key,
            uniqueOrderId: uniqueOrderId ? String(uniqueOrderId) : null,
            accountId: accountId || 'PRIMARY',
            router,
            expectedQty: Math.max(0, Number(quantity || 0)),
            lastFilledShares: 0,
            polls: 0,
            timer: null,
            startedAt: Date.now()
        };
        this.pending.set(key, entry);
        this.schedule(entry);
    }

    schedule(entry) {
        // Fast initial poll schedule when initialPollMs < pollMs (e.g., 200ms -> 500ms -> 1000ms)
        let delay = this.pollMs;
        if (this.initialPollMs < this.pollMs) {
            if (entry.polls === 0) delay = this.initialPollMs;
            else if (entry.polls === 1) delay = Math.min(this.pollMs, Math.max(this.initialPollMs * 2, 500));
        }
        entry.timer = setTimeout(() => {
            void this.poll(entry).catch(() => {});
        }, delay);
        entry.timer.unref?.();
    }

    routerFor(entry) {
        if (typeof entry.router?.getOrderStatus === 'function') return entry.router;
        const router = this.getRouter?.(entry.accountId);
        return typeof router?.getOrderStatus === 'function' ? router : null;
    }

    async poll(entry) {
        if (!this.pending.has(entry.orderId)) return;
        entry.polls += 1;
        const router = this.routerFor(entry);
        if (router) {
            try {
                const res = await router.getOrderStatus(entry.uniqueOrderId || entry.orderId);
                const row = unwrapOrderUpdate(res?.data ?? res);
                if (row && this.applyRow(row, entry)) return;
            } catch {
                // Network / rate-limit error: try again on the next poll.
            }
        }
        if (!this.pending.has(entry.orderId)) return;
        if (entry.polls >= this.maxPolls) {
            // Last check against order book before timing out
            if (typeof router?.getOrderBook === 'function') {
                try {
                    const book = await router.getOrderBook();
                    const rows = Array.isArray(book?.data) ? book.data : [];
                    const match = rows.find((r) => String(r?.orderid || '') === entry.orderId
                        || (entry.uniqueOrderId && String(r?.uniqueorderid || '') === entry.uniqueOrderId));
                    const flat = match ? unwrapOrderUpdate(match) : null;
                    if (flat && this.applyRow(flat, entry)) return;
                } catch {
                    // fall through to timeout handling
                }
            }
            this.finish(entry);
            this.riskService?.abandonPendingFill?.({ symbol: entry.symbol, orderId: entry.orderId, reason: 'ORDER_FILL_TIMEOUT' });
            logWarn(`Fill price not confirmed for order ${entry.orderId} after ${entry.polls} polls; risk keeps the interim price`, { symbol: entry.symbol });
            return;
        }
        this.schedule(entry);
    }

    /** True when the row ended tracking (filled, rejected or cancelled). */
    applyRow(row, entry) {
        // Non-terminal partial fill: update filled quantity immediately while keeping poll active
        if (!DONE_STATUSES.has(row.status)) {
            if (row.filledshares > entry.lastFilledShares) {
                entry.lastFilledShares = row.filledshares;
                this.riskService?.applyPartialFill?.({
                    symbol: entry.symbol,
                    orderId: entry.orderId,
                    uniqueOrderId: entry.uniqueOrderId,
                    filledQty: row.filledshares,
                    expectedQty: entry.expectedQty || row.quantity || 0,
                    avgPrice: row.averageprice,
                    orderStatus: row.status,
                    isFinal: false
                });
            }
            return false;
        }
        this.finish(entry);
        if (row.status === 'complete' && row.averageprice > 0) {
            if (row.filledshares > 0 && entry.expectedQty > 0 && row.filledshares < entry.expectedQty) {
                this.riskService?.applyPartialFill?.({
                    symbol: entry.symbol,
                    orderId: entry.orderId,
                    uniqueOrderId: entry.uniqueOrderId,
                    filledQty: row.filledshares,
                    expectedQty: entry.expectedQty,
                    avgPrice: row.averageprice,
                    orderStatus: row.status,
                    isFinal: true
                });
            }
            const applied = this.riskService?.applyFill?.({
                symbol: entry.symbol,
                orderId: entry.orderId,
                uniqueOrderId: entry.uniqueOrderId,
                avgPrice: row.averageprice,
                filledQty: row.filledshares > 0 ? row.filledshares : null
            });
            this.timelineTracker?.confirmFill?.({
                orderId: entry.orderId,
                fillPrice: row.averageprice,
                fillAt: Date.now()
            });
            if (applied && process.env.NODE_ENV !== 'test') {
                logInfo(`Fill confirmed for ${entry.symbol} order ${entry.orderId} at ${row.averageprice}`, { latencyMs: Date.now() - entry.startedAt });
            }
        } else if (row.filledshares > 0) {
            // Partially filled then cancelled/rejected: resize tracked position to exact filled qty and confirm fill!
            this.riskService?.applyPartialFill?.({
                symbol: entry.symbol,
                orderId: entry.orderId,
                uniqueOrderId: entry.uniqueOrderId,
                filledQty: row.filledshares,
                expectedQty: entry.expectedQty || row.quantity || row.filledshares,
                avgPrice: row.averageprice,
                orderStatus: row.status,
                isFinal: true
            });
            if (row.averageprice > 0) {
                this.riskService?.applyFill?.({
                    symbol: entry.symbol,
                    orderId: entry.orderId,
                    uniqueOrderId: entry.uniqueOrderId,
                    avgPrice: row.averageprice,
                    filledQty: row.filledshares
                });
            }
        } else {
            // Rejected / cancelled with 0 shares filled: immediately remove phantom position!
            const reason = `ORDER_${row.status.toUpperCase()}`;
            if (typeof this.riskService?.cancelPendingEntry === 'function') {
                this.riskService.cancelPendingEntry({
                    symbol: entry.symbol,
                    orderId: entry.orderId,
                    uniqueOrderId: entry.uniqueOrderId,
                    reason,
                    text: row.text || ''
                });
            } else {
                this.riskService?.abandonPendingFill?.({ symbol: entry.symbol, orderId: entry.orderId, reason });
            }
        }
        return true;
    }

    /** Order WebSocket update (nested or flat payload). */
    handleOrderUpdate(payload) {
        const row = unwrapOrderUpdate(payload);
        if (!row) return false;
        const entry = (row.orderid && this.pending.get(row.orderid))
            || Array.from(this.pending.values()).find((e) => row.uniqueorderid && e.uniqueOrderId === row.uniqueorderid);
        if (!entry) return false;
        return this.applyRow(row, entry);
    }

    finish(entry) {
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = null;
        this.pending.delete(entry.orderId);
    }

    stop() {
        for (const entry of this.pending.values()) {
            if (entry.timer) clearTimeout(entry.timer);
        }
        this.pending.clear();
    }
}
