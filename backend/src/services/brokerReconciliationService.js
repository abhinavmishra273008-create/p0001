const RECENT_ENTRY_GRACE_MS = 60 * 1000;

export class BrokerReconciliationService {
    constructor({ brokerRouter, orderStore = null, riskService = null }) {
        this.brokerRouter = brokerRouter;
        this.orderStore = orderStore;
        this.riskService = riskService;
        this.lastSnapshot = { orders: [], trades: [], positions: [], errors: {}, reconciledAt: 0 };
        this.reconciling = false;
    }

    async fetchOne(name, fn) {
        try {
            const result = await fn();
            const data = Array.isArray(result?.data) ? result.data : [];
            return { name, data, error: null };
        } catch (error) {
            return { name, data: [], error: error instanceof Error ? error.message : String(error) };
        }
    }

    reconcileRiskPositions(positions) {
        if (!this.riskService) return;
        const settings = typeof this.riskService.getSettings === 'function'
            ? this.riskService.getSettings()
            : {};
        const seen = new Set();
        for (const position of positions) {
            const symbol = String(position.tradingsymbol || position.symbol || position.symbolname || '').toUpperCase();
            const quantity = Math.abs(Number(position.netqty ?? position.quantity ?? 0));
            if (!symbol || quantity <= 0) continue;
            seen.add(symbol);
            const net = Number(position.netqty ?? position.quantity ?? 0);
            const side = net >= 0 ? 'BUY' : 'SELL';
            const existing = this.riskService.positions.get(symbol);
            const entryPrice = Number(
                (side === 'BUY' ? position.buyavgprice : position.sellavgprice)
                || position.averageprice
                || existing?.entryPrice
                || position.ltp
                || 0
            );
            const slPoints = Number(settings.sl_points || 0);
            const defaultStopLoss = settings.sl_enabled && slPoints > 0 && entryPrice > 0
                ? Number((side === 'BUY' ? entryPrice - slPoints : entryPrice + slPoints).toFixed(2))
                : undefined;
            // A stop derived from an old (estimated) entry price moves with the broker's real
            // average; a cost-to-cost stop that is already armed stays where it is.
            const keepExistingStop = existing?.stopLoss !== undefined && existing?.stopLoss !== null
                && (existing.ctcArmed || Number(existing.entryPrice) === entryPrice);
            const liveLtp = Number(position.ltp || 0);
            // Preserve per-strategy ownership split so broker reconciliation never lets
            // one strategy absorb or exit another strategy's quantity.
            let strategyOwners = existing?.strategyOwners ? { ...existing.strategyOwners } : null;
            if (strategyOwners) {
                const keys = Object.keys(strategyOwners);
                const ownedSum = keys.reduce((sum, k) => sum + Math.max(0, Number(strategyOwners[k]?.quantity || 0)), 0);
                if (ownedSum > 0 && ownedSum !== quantity) {
                    let remaining = quantity;
                    const scaled = {};
                    keys.forEach((k, idx) => {
                        const prev = strategyOwners[k];
                        const share = idx === keys.length - 1
                            ? Math.max(0, remaining)
                            : Math.min(remaining, Math.round((Number(prev.quantity || 0) / ownedSum) * quantity));
                        remaining -= share;
                        if (share > 0) scaled[k] = { ...prev, quantity: share };
                    });
                    strategyOwners = scaled;
                }
            }
            this.riskService.positions.set(symbol, {
                symbol,
                side,
                quantity,
                entryPrice,
                exchange: position.exchange || existing?.exchange || 'NSE',
                token: String(position.symboltoken || existing?.token || ''),
                productType: position.producttype || existing?.productType || 'INTRADAY',
                stopLoss: keepExistingStop ? existing.stopLoss : defaultStopLoss,
                registeredAt: existing?.registeredAt,
                lastLtp: existing?.lastLtp !== undefined ? existing.lastLtp : (liveLtp > 0 ? liveLtp : undefined),
                profitLockTick: existing?.profitLockTick,
                ctcArmed: existing?.ctcArmed || false,
                profitLockArmed: existing?.profitLockArmed || false,
                ...(existing?.strategyId ? { strategyId: existing.strategyId } : {}),
                ...(existing?.ruleId ? { ruleId: existing.ruleId } : {}),
                ...(existing?.legId ? { legId: existing.legId } : {}),
                ...(existing?.manageOwnStops ? { manageOwnStops: existing.manageOwnStops } : {}),
                ...(strategyOwners ? { strategyOwners } : {}),
                ...(existing?.accountId || position.accountId || position.accountid
                    ? { accountId: existing?.accountId || position.accountId || position.accountid }
                    : {})
            });
        }
        // Stop tracking a position only when the primary broker says it is closed. Never drop
        // positions of other trading accounts (they are not in this list) or ones registered
        // moments ago (the broker's position book can lag the fill): dropping them would leave
        // an open trade with no stop-loss.
        const now = Date.now();
        for (const [symbol, tracked] of Array.from(this.riskService.positions.entries())) {
            if (seen.has(symbol)) continue;
            if (tracked?.accountId && tracked.accountId !== 'PRIMARY') continue;
            if (Number(tracked?.registeredAt) > 0 && now - Number(tracked.registeredAt) < RECENT_ENTRY_GRACE_MS) continue;
            this.riskService.removePosition(symbol, 'BROKER_RECONCILIATION');
        }
    }

    async reconcile() {
        if (this.reconciling) return this.lastSnapshot;
        this.reconciling = true;
        try {
            const orders = await this.fetchOne('orderBook', () => this.brokerRouter.getOrderBook());
            const trades = await this.fetchOne('tradeBook', () => this.brokerRouter.getTradeBook());
            const positions = await this.fetchOne('positions', () => this.brokerRouter.getPositions());

            if (this.orderStore?.reconcileAll) {
                await this.orderStore.reconcileAll(() => this.brokerRouter.getOrderBook()).catch(() => null);
            }

            // A failed positions request says nothing about what is open: keep risk tracking as is.
            if (!positions.error) this.reconcileRiskPositions(positions.data);
            this.lastSnapshot = {
                orders: orders.data,
                trades: trades.data,
                positions: positions.data,
                errors: {
                    ...(orders.error ? { orderBook: orders.error } : {}),
                    ...(trades.error ? { tradeBook: trades.error } : {}),
                    ...(positions.error ? { positions: positions.error } : {})
                },
                reconciledAt: Date.now()
            };
            return this.lastSnapshot;
        } finally {
            this.reconciling = false;
        }
    }
}
