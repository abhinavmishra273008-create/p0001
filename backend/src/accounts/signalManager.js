import crypto from 'node:crypto';
import { env } from '../config.js';

export class CentralSignalManager {
    constructor({ accountManager, instrumentService, getLatestTicks, riskService = null }) {
        this.accountManager = accountManager;
        this.instrumentService = instrumentService;
        this.getLatestTicks = getLatestTicks;
        this.riskService = riskService;
        this.stopAll = false;
        this.executions = new Map();
        this.fingerprintTtlMs = 3000;
    }

    setStopAll(value) {
        this.stopAll = Boolean(value);
        return this.stopAll;
    }

    getStatus() {
        return {
            stopAll: this.stopAll,
            recentExecutions: Array.from(this.executions.values()).slice(-100).reverse()
        };
    }

    async executeSignal(signal) {
        if (this.stopAll) throw new Error('Global trading stop is active');

        const side = String(signal.side || '').toUpperCase();
        if (!['BUY', 'SELL', 'EXIT'].includes(side)) throw new Error('Signal side must be BUY, SELL or EXIT');

        const symbol = String(signal.symbol || '').trim().toUpperCase();
        const symbolRef = this.instrumentService.getBySymbol(symbol);
        if (!symbolRef) throw new Error(`Symbol not found: ${symbol}`);

        const signalId = String(signal.signalId || crypto.createHash('sha256').update(JSON.stringify({
            symbol,
            side,
            quantity: signal.quantity || null,
            price: signal.price || null,
            timestampBucket: Math.floor(Date.now() / this.fingerprintTtlMs)
        })).digest('hex'));

        if (this.executions.has(signalId)) {
            return { ok: true, duplicate: true, signalId, results: [] };
        }

        const accounts = signal.accountIds && Array.isArray(signal.accountIds)
            ? signal.accountIds
            : Array.from(this.accountManager.accounts.keys());

        const results = [];
        for (const accountId of accounts) {
            const account = this.accountManager.accounts.get(accountId);
            if (!account || !account.enabled) continue;

            const requestedUnits = Number(signal.quantity || account.quantity);
            const brokerLotSize = Math.max(1, Number(symbolRef.lotSize || account.lotSize || 1));
            const quantity = brokerLotSize * requestedUnits;
            const latestTick = this.getLatestTicks?.()[symbolRef.symbol]?.tick;
            const price = Number(signal.price || latestTick?.ltp || 0);
            const resultRecord = {
                accountId,
                label: account.label,
                status: 'PENDING',
                quantity,
                orderId: null,
                error: null,
                at: Date.now()
            };

            if (!account.brokerRouter.isPaperMode() && !env.ENABLE_TRADING) {
                resultRecord.status = 'BLOCKED';
                resultRecord.error = 'Live trading is disabled on this server';
                results.push(resultRecord);
                continue;
            }
            if (quantity > env.MAX_ORDER_QTY) {
                resultRecord.status = 'REJECTED';
                resultRecord.error = `Order quantity ${quantity} exceeds safety limit ${env.MAX_ORDER_QTY}`;
                results.push(resultRecord);
                continue;
            }
            if (price > 0 && quantity * price > env.MAX_ORDER_VALUE) {
                resultRecord.status = 'REJECTED';
                resultRecord.error = `Estimated order value exceeds safety limit ₹${env.MAX_ORDER_VALUE}`;
                results.push(resultRecord);
                continue;
            }

            try {
                await account.sessionManager.getValidSession().catch((error) => {
                    if (account.brokerRouter.isPaperMode()) return null;
                    throw error;
                });

                const executed = typeof this.accountManager.executeOrder === 'function' ? await this.accountManager.executeOrder({
                    accountId,
                    riskService: this.riskService,
                    params: {
                        variety: signal.variety || 'NORMAL',
                        tradingsymbol: symbolRef.symbol,
                        symboltoken: symbolRef.token,
                        transactiontype: side === 'EXIT' ? (signal.exitSide || 'SELL') : side,
                        exchange: symbolRef.exchange,
                        ordertype: 'LIMIT',
                        automated: true,
                        producttype: signal.productType || 'INTRADAY',
                        duration: 'DAY',
                        price: signal.orderType === 'LIMIT' && price > 0 ? String(price) : '0',
                        squareoff: '0',
                        stoploss: '0',
                        quantity: String(quantity)
                    }
                }) : await (async () => {
                    const response = await account.brokerRouter.placeOrder({
                        variety: signal.variety || 'NORMAL',
                        tradingsymbol: symbolRef.symbol,
                        symboltoken: symbolRef.token,
                        transactiontype: side === 'EXIT' ? (signal.exitSide || 'SELL') : side,
                        exchange: symbolRef.exchange,
                        ordertype: 'LIMIT',
                        automated: true,
                        producttype: signal.productType || 'INTRADAY',
                        duration: 'DAY',
                        price: signal.orderType === 'LIMIT' && price > 0 ? String(price) : '0',
                        squareoff: '0',
                        stoploss: '0',
                        quantity: String(quantity)
                    });
                    const success = Boolean(response?.status === true || response?.status === 'success' || response?.data?.orderid);
                    return { status: success ? 'SUBMITTED' : 'REJECTED', orderId: response?.data?.orderid || null, error: success ? null : (response?.message || 'Broker rejected order') };
                })();

                resultRecord.status = executed.status;
                resultRecord.orderId = executed.orderId;
                resultRecord.error = executed.error;
            } catch (error) {
                resultRecord.status = 'FAILED';
                resultRecord.error = error instanceof Error ? error.message : String(error);
                account.lastError = resultRecord.error;
            }
            results.push(resultRecord);
        }

        const execution = { signalId, symbol, side, at: Date.now(), results };
        this.executions.set(signalId, execution);
        setTimeout(() => this.executions.delete(signalId), this.fingerprintTtlMs * 20);
        return { ok: true, duplicate: false, signalId, results };
    }
}
