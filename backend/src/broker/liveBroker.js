/**
 * LiveBroker wraps Angel One SmartAPI order and account calls.
 * Includes a hard low-level guard that throws if Paper mode is active so
 * no real order, modify, or cancel can ever reach Angel One in Paper mode.
 */
export class LiveBroker {
    sessionManager;
    isPaperMode;
    isLiveTradingEnabled;

    constructor(sessionManager, isPaperMode = () => false, isLiveTradingEnabled = () => true) {
        this.sessionManager = sessionManager;
        this.isPaperMode = typeof isPaperMode === 'function' ? isPaperMode : () => Boolean(isPaperMode);
        this.isLiveTradingEnabled = typeof isLiveTradingEnabled === 'function'
            ? isLiveTradingEnabled
            : () => Boolean(isLiveTradingEnabled);
    }

    assertLiveOrderAllowed(action) {
        if (this.isPaperMode()) {
            throw new Error(`LIVE_ORDER_BLOCKED_IN_PAPER_MODE: "${action}" is forbidden while PAPER mode is active.`);
        }
        if (!this.isLiveTradingEnabled()) {
            throw new Error('LIVE_TRADING_DISABLED: real orders are blocked until ENABLE_TRADING=true.');
        }
    }

    async placeOrder(params) {
        this.assertLiveOrderAllowed('placeOrder');
        await this.sessionManager.getValidSession();
        const sdk = this.sessionManager.getSdk();
        return sdk.placeOrder(params);
    }

    async modifyOrder(params) {
        this.assertLiveOrderAllowed('modifyOrder');
        await this.sessionManager.getValidSession();
        const sdk = this.sessionManager.getSdk();
        return sdk.modifyOrder(params);
    }

    async cancelOrder(params) {
        this.assertLiveOrderAllowed('cancelOrder');
        await this.sessionManager.getValidSession();
        const sdk = this.sessionManager.getSdk();
        return sdk.cancelOrder(params);
    }

    async getOrderBook() {
        await this.sessionManager.getValidSession();
        const sdk = this.sessionManager.getSdk();
        return sdk.getOrderBook();
    }

    async getTradeBook() {
        await this.sessionManager.getValidSession();
        const sdk = this.sessionManager.getSdk();
        return sdk.getTradeBook();
    }

    async getPositions() {
        await this.sessionManager.getValidSession();
        const sdk = this.sessionManager.getSdk();
        return sdk.getPosition();
    }

    async getAccountSummary() {
        await this.sessionManager.getValidSession();
        const sdk = this.sessionManager.getSdk();
        const [rms, positions] = await Promise.all([
            sdk.getRMS().catch(() => null),
            sdk.getPosition().catch(() => null)
        ]);
        return { rms, positions };
    }
}
