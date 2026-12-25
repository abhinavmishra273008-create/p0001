export const BROKER_MODES = {
    PAPER: 'PAPER',
    LIVE: 'LIVE'
};

// All other statuses (open, trigger pending, partially filled, ...) can still be filled.
const FINISHED_ORDER_STATUSES = new Set(['complete', 'rejected', 'cancelled', 'canceled']);

/**
 * Single order-execution & account router.
 * Callers (API routes, algo, risk rules) use this unified interface without
 * knowing whether PAPER or LIVE mode is active.
 */
export class BrokerRouter {
    mode = BROKER_MODES.PAPER;
    paperBroker;
    liveBroker;
    shadowLogger = null;

    constructor({ paperBroker, liveBroker, initialMode = BROKER_MODES.PAPER, shadowLogger = null } = {}) {
        this.paperBroker = paperBroker;
        this.liveBroker = liveBroker;
        this.shadowLogger = shadowLogger || null;
        this.mode = initialMode === BROKER_MODES.LIVE ? BROKER_MODES.LIVE : BROKER_MODES.PAPER;
    }

    setShadowLogger(shadowLogger) {
        this.shadowLogger = shadowLogger || null;
    }

    getShadowLogger() {
        return this.shadowLogger;
    }

    getMode() {
        return this.mode;
    }

    isPaperMode() {
        return this.mode === BROKER_MODES.PAPER;
    }

    getActiveBroker() {
        return this.isPaperMode() ? this.paperBroker : this.liveBroker;
    }

    async setMode(nextMode, { confirmLive = false } = {}) {
        const target = String(nextMode || '').toUpperCase();
        if (target !== BROKER_MODES.PAPER && target !== BROKER_MODES.LIVE) {
            throw new Error(`Invalid broker mode "${nextMode}". Must be PAPER or LIVE.`);
        }
        if (target === this.mode) {
            return { ok: true, mode: this.mode };
        }
        if (target === BROKER_MODES.LIVE && confirmLive !== true) {
            throw new Error('Switching to LIVE mode requires explicit confirmation.');
        }

        await this.requireNothingOpen(`switch from ${this.mode} to ${target}`);
        this.mode = target;
        return { ok: true, mode: this.mode };
    }

    /** Throws while positions or orders are open in the current mode, or when they cannot be read. */
    async requireNothingOpen(action) {
        const broker = this.getActiveBroker();
        let positions;
        let orders;
        try {
            [positions, orders] = await Promise.all([
                broker.getPositions({ fresh: true }),
                broker.getOrderBook({ fresh: true })
            ]);
        } catch (error) {
            throw new Error(`Cannot ${action}: the open positions and orders could not be read (${error.message}). Please try again.`);
        }
        const openPositions = (positions?.data || []).filter((row) => Number(row.netqty ?? row.quantity ?? 0) !== 0);
        const openOrders = (orders?.data || []).filter((row) => !FINISHED_ORDER_STATUSES.has(String(row.orderstatus || row.status || '').toLowerCase()));
        if (openPositions.length > 0 || openOrders.length > 0) {
            throw new Error(`Cannot ${action} while ${openPositions.length} open position(s) or ${openOrders.length} pending order(s) exist.`);
        }
    }

    /**
     * @param {object} params broker order fields (sent to Angel One as-is)
     * @param {{ isExit?: boolean }} [options] routing hints, never sent to the broker.
     *   isExit: the order closes an existing position (risk exit / square-off).
     */
    placeOrder(params, options = {}) {
        if (this.isPaperMode() && this.shadowLogger?.isEnabled?.()) {
            this.shadowLogger.recordOrder({
                params,
                isExit: options?.isExit === true,
                marketQuote: options?.marketQuote || null,
                liveBroker: this.liveBroker || null,
                shadowMeta: options?.shadowMeta || {}
            });
        }
        return this.getActiveBroker().placeOrder(params, options);
    }

    modifyOrder(params) {
        return this.getActiveBroker().modifyOrder(params);
    }

    cancelOrder(params) {
        return this.getActiveBroker().cancelOrder(params);
    }

    getOrderBook(opts) {
        return this.getActiveBroker().getOrderBook(opts);
    }

    getTradeBook(opts) {
        return this.getActiveBroker().getTradeBook(opts);
    }

    getOrderStatus(uniqueOrderId) {
        const broker = this.getActiveBroker();
        if (typeof broker.getOrderStatus !== 'function') return Promise.resolve({ status: false, message: 'Order status unavailable' });
        return broker.getOrderStatus(uniqueOrderId);
    }

    getPositions(opts) {
        return this.getActiveBroker().getPositions(opts);
    }

    getAccountSummary(opts) {
        return this.getActiveBroker().getAccountSummary(opts);
    }

    /** An order was filled: the next reader gets new positions, funds and order lists. */
    accountChanged() {
        this.getActiveBroker().accountChanged?.();
    }

    async resetPaper(coins = 10000) {
        if (typeof this.paperBroker?.reset === 'function') {
            return this.paperBroker.reset(coins);
        }
        return null;
    }

    async setPaperCapital(coins) {
        if (typeof this.paperBroker?.setCapital === 'function') {
            return this.paperBroker.setCapital(coins);
        }
        return null;
    }

    getClosedPositions() {
        if (typeof this.paperBroker?.getClosedPositions === 'function' && this.isPaperMode()) {
            return this.paperBroker.getClosedPositions();
        }
        return Promise.resolve({ status: true, data: [] });
    }
}
