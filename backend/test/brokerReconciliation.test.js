import { describe, expect, it, vi } from 'vitest';
import { BrokerReconciliationService } from '../src/services/brokerReconciliationService.js';

describe('broker reconciliation', () => {
    it('reconciles order, trade and position snapshots on startup and reconnect', async () => {
        const orderStore = {
            reconcileAll: vi.fn(async (getOrderBook) => {
                await getOrderBook();
                return [{ intentId: 'i1', status: 'SUBMITTED' }];
            })
        };
        const brokerRouter = {
            getOrderBook: vi.fn(async () => ({ status: true, data: [{ orderid: '1', status: 'complete' }] })),
            getTradeBook: vi.fn(async () => ({ status: true, data: [{ tradeid: 't1', orderid: '1' }] })),
            getPositions: vi.fn(async () => ({ status: true, data: [{ tradingsymbol: 'SBIN-EQ', netqty: '10' }] }))
        };
        const service = new BrokerReconciliationService({ brokerRouter, orderStore });

        const snapshot = await service.reconcile();

        expect(snapshot.orders).toHaveLength(1);
        expect(snapshot.trades).toHaveLength(1);
        expect(snapshot.positions).toHaveLength(1);
        expect(orderStore.reconcileAll).toHaveBeenCalledTimes(1);
    });

    it('keeps reconciliation usable when one broker snapshot fails', async () => {
        const brokerRouter = {
            getOrderBook: vi.fn(async () => { throw new Error('order book unavailable'); }),
            getTradeBook: vi.fn(async () => ({ status: true, data: [{ tradeid: 't2' }] })),
            getPositions: vi.fn(async () => ({ status: true, data: [] }))
        };
        const service = new BrokerReconciliationService({ brokerRouter, orderStore: null });
        const snapshot = await service.reconcile();

        expect(snapshot.errors.orderBook).toBe('order book unavailable');
        expect(snapshot.trades).toHaveLength(1);
        expect(snapshot.positions).toHaveLength(0);
    });
});
