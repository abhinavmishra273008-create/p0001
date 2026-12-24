export const BROKER_MODES = {
    PAPER: 'PAPER',
    LIVE: 'LIVE'
};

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

        // Block switching modes while there are open positions or pending orders in the current mode
        const current = this.getActiveBroker();
        const [positionsRes, ordersRes] = await Promise.all([
            current.getPositions().catch(() => ({ data: [] })),
            current.getOrderBook().catch(() => ({ data: [] }))
        ]);

        const openPositions = (Array.isArray(positionsRes?.data) ? positionsRes.data : []).filter(
            (p) => Number(p.netqty ?? p.quantity ?? 0) !== 0
        );
        const pendingOrders = (Array.isArray(ordersRes?.data) ? ordersRes.data : []).filter((o) =>
            ['pending', 'open', 'trigger pending', 'after market order req received'].includes(
                String(o.status || '').toLowerCase()
            )
        );

        if (openPositions.length > 0 || pendingOrders.length > 0) {
            throw new Error(
                `Cannot switch from ${this.mode} to ${target} while ${openPositions.length} open position(s) or ${pendingOrders.length} pending order(s) exist.`
            );
        }

        this.mode = target;
        return { ok: true, mode: this.mode };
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

    getPositions() {
        return this.getActiveBroker().getPositions();
    }

    getAccountSummary() {
        return this.getActiveBroker().getAccountSummary();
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
