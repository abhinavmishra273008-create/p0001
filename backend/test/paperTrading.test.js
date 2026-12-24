import { describe, expect, it, vi } from 'vitest';
import { BROKER_MODES, BrokerRouter } from '../src/broker/brokerAdapter.js';
import { LiveBroker } from '../src/broker/liveBroker.js';
import { PaperBroker } from '../src/broker/paperBroker.js';

function createMockSdk() {
    return {
        placeOrder: vi.fn(async () => ({ status: true, data: { orderid: 'LIVE-1' } })),
        modifyOrder: vi.fn(async () => ({ status: true, data: { orderid: 'LIVE-1' } })),
        cancelOrder: vi.fn(async () => ({ status: true, data: { orderid: 'LIVE-1' } })),
        getOrderBook: vi.fn(async () => ({ status: true, data: [] })),
        getTradeBook: vi.fn(async () => ({ status: true, data: [] })),
        getPosition: vi.fn(async () => ({ status: true, data: [] })),
        getRMS: vi.fn(async () => ({ status: true, data: {} }))
    };
}

describe('Stage 1: Broker Adapter & Live-Order Guard', () => {
    it('defaults to PAPER mode and blocks LiveBroker order calls with hard guard', async () => {
        const sdk = createMockSdk();
        const sessionManager = { getValidSession: vi.fn(async () => ({})), getSdk: () => sdk };
        const paperBroker = new PaperBroker();
        let router;
        const liveBroker = new LiveBroker(sessionManager, () => router.isPaperMode());
        router = new BrokerRouter({ paperBroker, liveBroker });

        expect(router.getMode()).toBe(BROKER_MODES.PAPER);
        expect(router.isPaperMode()).toBe(true);

        // Even if someone calls LiveBroker directly while PAPER mode is active, it MUST throw and NEVER call SDK
        await expect(liveBroker.placeOrder({ tradingsymbol: 'SBIN-EQ' })).rejects.toThrow('LIVE_ORDER_BLOCKED_IN_PAPER_MODE');
        await expect(liveBroker.modifyOrder({ orderid: '1' })).rejects.toThrow('LIVE_ORDER_BLOCKED_IN_PAPER_MODE');
        await expect(liveBroker.cancelOrder({ orderid: '1' })).rejects.toThrow('LIVE_ORDER_BLOCKED_IN_PAPER_MODE');
        expect(sdk.placeOrder).not.toHaveBeenCalled();
        expect(sdk.modifyOrder).not.toHaveBeenCalled();
        expect(sdk.cancelOrder).not.toHaveBeenCalled();
    });

    it('routes orders through PaperBroker in PAPER mode without touching Angel One SDK', async () => {
        const sdk = createMockSdk();
        const sessionManager = { getValidSession: vi.fn(async () => ({})), getSdk: () => sdk };
        const paperBroker = new PaperBroker();
        let router;
        const liveBroker = new LiveBroker(sessionManager, () => router.isPaperMode());
        router = new BrokerRouter({ paperBroker, liveBroker });

        paperBroker.updateQuote('SBIN-EQ', { ltp: 800, bid: 799.5, ask: 800.5 });
        const res = await router.placeOrder({
            tradingsymbol: 'SBIN-EQ',
            symboltoken: '3045',
            transactiontype: 'BUY',
            exchange: 'NSE',
            ordertype: 'MARKET',
            producttype: 'INTRADAY',
            quantity: 10
        });

        expect(res.status).toBe(true);
        expect(res.data.orderid).toMatch(/^PAPER-/);
        expect(res.data.fillPrice).toBe(800.5);
        expect(sdk.placeOrder).not.toHaveBeenCalled();

        const book = await router.getOrderBook();
        expect(book.data).toHaveLength(1);
    });

    it('requires confirmation to switch to LIVE and blocks switching when open positions or pending orders exist', async () => {
        const sdk = createMockSdk();
        const sessionManager = { getValidSession: vi.fn(async () => ({})), getSdk: () => sdk };
        const paperBroker = new PaperBroker();
        let router;
        const liveBroker = new LiveBroker(sessionManager, () => router.isPaperMode());
        router = new BrokerRouter({ paperBroker, liveBroker });

        // Must confirm to switch to LIVE
        await expect(router.setMode('LIVE', { confirmLive: false })).rejects.toThrow('explicit confirmation');

        // Pending order blocks switching
        await router.placeOrder({ tradingsymbol: 'SBIN-EQ', quantity: 1, price: 800 });
        await expect(router.setMode('LIVE', { confirmLive: true })).rejects.toThrow('pending order');

        // Cancel pending order -> switch succeeds
        const book = await router.getOrderBook();
        await router.cancelOrder({ orderid: book.data[0].orderid });
        const switched = await router.setMode('LIVE', { confirmLive: true });
        expect(switched.mode).toBe('LIVE');

        // Now LiveBroker works
        await router.placeOrder({ tradingsymbol: 'SBIN-EQ', quantity: 1 });
        expect(sdk.placeOrder).toHaveBeenCalledTimes(1);
    });

    it('manages virtual account with 10,000 fake coins starting balance and reset', async () => {
        const paperBroker = new PaperBroker();
        const router = new BrokerRouter({ paperBroker });

        const summary = await router.getAccountSummary();
        expect(summary.data.coins).toBe(10000);
        expect(summary.data.balance).toBe(10000);

        // Place a paper trade (Phase 5: official brokerage + statutory charges are deducted from coins)
        await router.placeOrder({ tradingsymbol: 'SBIN-EQ', ordertype: 'MARKET', quantity: 10, price: 500 });
        const summary2 = await router.getAccountSummary();
        expect(summary2.data.chargesPaid).toBeGreaterThan(20);
        expect(summary2.data.coins).toBeCloseTo(10000 - summary2.data.chargesPaid, 2);

        // Reset account back to 10,000 coins
        const resetRes = await router.resetPaper(10000);
        expect(resetRes.data.coins).toBe(10000);
        expect(resetRes.data.chargesPaid).toBe(0);
        expect(paperBroker.positions).toHaveLength(0);
        expect(paperBroker.orders).toHaveLength(0);
    });

    it('tracks option position details and closed position history', async () => {
        const paperBroker = new PaperBroker();
        const router = new BrokerRouter({ paperBroker });

        await router.placeOrder({
            tradingsymbol: 'NIFTY24DEC25000CE',
            name: 'NIFTY',
            instrumentType: 'OPTIDX',
            strikePrice: 25000,
            expiryDate: '24DEC2026',
            optionType: 'CE',
            transactiontype: 'BUY',
            ordertype: 'MARKET',
            producttype: 'INTRADAY',
            quantity: 25,
            price: 120
        });

        const open = await router.getPositions();
        expect(open.data).toHaveLength(1);
        expect(open.data[0]).toMatchObject({
            stockName: 'NIFTY',
            strikePrice: 25000,
            expiryDate: '24DEC2026',
            optionType: 'CE',
            status: 'Open'
        });

        await router.placeOrder({
            tradingsymbol: 'NIFTY24DEC25000CE',
            name: 'NIFTY',
            instrumentType: 'OPTIDX',
            strikePrice: 25000,
            expiryDate: '24DEC2026',
            optionType: 'CE',
            transactiontype: 'SELL',
            ordertype: 'MARKET',
            producttype: 'INTRADAY',
            quantity: 25,
            price: 130
        });

        const closed = await paperBroker.getClosedPositions();
        expect(closed.data).toHaveLength(1);
        expect(closed.data[0].status).toBe('Closed');
        expect(closed.data[0].pnl).toBe(250);
        expect(closed.data[0].exitPrice).toBe(130);
    });

    it('rejects invalid paper orders and fills LIMIT orders on matching ticks', async () => {
        const paperBroker = new PaperBroker();

        await expect(paperBroker.placeOrder({
            tradingsymbol: 'SBIN-EQ', transactiontype: 'BUY', ordertype: 'MARKET', quantity: 0
        })).rejects.toThrow('positive integer');
        await expect(paperBroker.placeOrder({
            tradingsymbol: '', transactiontype: 'BUY', ordertype: 'MARKET', quantity: 1
        })).rejects.toThrow('symbol is required');

        await paperBroker.placeOrder({
            tradingsymbol: 'SBIN-EQ', transactiontype: 'BUY', ordertype: 'LIMIT', quantity: 5, price: 510
        });
        expect((await paperBroker.getOrderBook()).data[0].status).toBe('trigger pending');

        paperBroker.updateLtp('SBIN-EQ', 505);
        expect((await paperBroker.getOrderBook()).data[0].status).toBe('complete');
        expect((await paperBroker.getPositions()).data[0]).toMatchObject({
            tradingsymbol: 'SBIN-EQ', buyavgprice: 510, netqty: 5
        });

        await paperBroker.placeOrder({
            tradingsymbol: 'SBIN-EQ', transactiontype: 'SELL', ordertype: 'LIMIT', quantity: 5, price: 520
        });
        paperBroker.updateLtp('SBIN-EQ', 525);
        const positions = (await paperBroker.getPositions()).data;
        expect(positions).toHaveLength(0);
        expect((await paperBroker.getClosedPositions()).data).toHaveLength(1);
    });
});
