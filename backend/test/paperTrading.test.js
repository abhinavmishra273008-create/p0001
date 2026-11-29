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
        await router.placeOrder({ tradingsymbol: 'SBIN-EQ', quantity: 1 });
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

        // Place a paper trade
        await router.placeOrder({ tradingsymbol: 'SBIN-EQ', ordertype: 'MARKET', quantity: 10, price: 500 });
        const summary2 = await router.getAccountSummary();
        expect(summary2.data.coins).toBe(10000);

        // Reset account back to 10,000 coins
        const resetRes = await router.resetPaper(10000);
        expect(resetRes.data.coins).toBe(10000);
        expect(paperBroker.positions).toHaveLength(0);
        expect(paperBroker.orders).toHaveLength(0);
    });
});
