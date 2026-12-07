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

    it('preserves stopLoss, ctcArmed, and profitLockArmed during position reconciliation', () => {
        const riskService = {
            positions: new Map([
                ['SBIN-EQ', {
                    symbol: 'SBIN-EQ',
                    side: 'BUY',
                    quantity: 10,
                    entryPrice: 800,
                    stopLoss: 785,
                    lastLtp: 808,
                    ctcArmed: true,
                    profitLockArmed: true,
                    profitLockTick: 100
                }]
            ]),
            getSettings: () => ({ sl_enabled: true, sl_points: 15 }),
            removePosition: vi.fn()
        };
        const service = new BrokerReconciliationService({
            brokerRouter: {},
            orderStore: null,
            riskService
        });

        service.reconcileRiskPositions([
            { tradingsymbol: 'SBIN-EQ', netqty: '10', buyavgprice: '800', exchange: 'NSE', symboltoken: '3045' },
            { tradingsymbol: 'INFY-EQ', netqty: '-5', sellavgprice: '1500', exchange: 'NSE', symboltoken: '1594' }
        ]);

        const sbin = riskService.positions.get('SBIN-EQ');
        expect(sbin.stopLoss).toBe(785);
        expect(sbin.ctcArmed).toBe(true);
        expect(sbin.profitLockArmed).toBe(true);
        expect(sbin.profitLockTick).toBe(100);
        expect(sbin.lastLtp).toBe(808);

        const infy = riskService.positions.get('INFY-EQ');
        expect(infy.side).toBe('SELL');
        expect(infy.entryPrice).toBe(1500);
        expect(infy.stopLoss).toBe(1515);
    });
});
