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
        const seen = new Set();
        for (const position of positions) {
            const symbol = String(position.tradingsymbol || position.symbol || position.symbolname || '').toUpperCase();
            const quantity = Math.abs(Number(position.netqty ?? position.quantity ?? 0));
            if (!symbol || quantity <= 0) continue;
            seen.add(symbol);
            const net = Number(position.netqty ?? 0);
            this.riskService.positions.set(symbol, {
                symbol,
                side: net >= 0 ? 'BUY' : 'SELL',
                quantity,
                entryPrice: Number(position.buyavgprice || position.sellavgprice || position.averageprice || position.ltp || 0),
                exchange: position.exchange || 'NSE',
                token: String(position.symboltoken || ''),
                productType: position.producttype || 'INTRADAY',
                ctcArmed: this.riskService.positions.get(symbol)?.ctcArmed || false,
                profitLockArmed: this.riskService.positions.get(symbol)?.profitLockArmed || false
            });
        }
        for (const symbol of Array.from(this.riskService.positions.keys())) {
            if (!seen.has(symbol)) this.riskService.removePosition(symbol, 'BROKER_RECONCILIATION');
        }
    }

    async reconcile() {
        if (this.reconciling) return this.lastSnapshot;
        this.reconciling = true;
        try {
            const [orders, trades, positions] = await Promise.all([
                this.fetchOne('orderBook', () => this.brokerRouter.getOrderBook()),
                this.fetchOne('tradeBook', () => this.brokerRouter.getTradeBook()),
                this.fetchOne('positions', () => this.brokerRouter.getPositions())
            ]);

            if (this.orderStore?.reconcileAll) {
                await this.orderStore.reconcileAll(() => this.brokerRouter.getOrderBook()).catch(() => null);
            }

            this.reconcileRiskPositions(positions.data);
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
