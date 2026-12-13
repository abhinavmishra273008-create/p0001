import { describe, expect, it, vi } from 'vitest';
import { LiveBroker } from '../src/broker/liveBroker.js';

describe('live trading feed safety', () => {
    it('blocks new live orders while feed is stale or disconnected but allows cancels', async () => {
        const sdk = {
            placeOrder: vi.fn(async () => ({ status: true, data: { orderid: '1' } })),
            cancelOrder: vi.fn(async () => ({ status: true, data: { orderid: '1' } }))
        };
        const sessionManager = { getValidSession: vi.fn(async () => ({})), getSdk: () => sdk };
        const broker = new LiveBroker(
            sessionManager,
            () => false,
            () => true,
            () => ({ state: 'STALE', lastTickTime: 0, isStale: true })
        );

        await expect(broker.placeOrder({ tradingsymbol: 'SBIN-EQ', quantity: 1 })).rejects.toThrow('MARKET_FEED_UNSAFE');
        expect(sdk.placeOrder).not.toHaveBeenCalled();

        await expect(broker.cancelOrder({ orderid: '1' })).resolves.toMatchObject({ status: true });
        expect(sdk.cancelOrder).toHaveBeenCalledTimes(1);
    });

    it('allows live placement only while feed is LIVE', async () => {
        const sdk = { placeOrder: vi.fn(async () => ({ status: true, data: { orderid: '2' } })) };
        const sessionManager = { getValidSession: vi.fn(async () => ({})), getSdk: () => sdk };
        const broker = new LiveBroker(
            sessionManager,
            () => false,
            () => true,
            () => ({ state: 'LIVE', lastTickTime: Date.now(), isStale: false })
        );

        await expect(broker.placeOrder({ tradingsymbol: 'SBIN-EQ', quantity: 1 })).resolves.toMatchObject({ status: true });
        expect(sdk.placeOrder).toHaveBeenCalledTimes(1);
    });
    it('lets exits through while the feed is stale, without sending the exit flag to the broker', async () => {
        const sdk = { placeOrder: vi.fn(async () => ({ status: true, data: { orderid: '3' } })) };
        const sessionManager = { getValidSession: vi.fn(async () => ({})), getSdk: () => sdk };
        const broker = new LiveBroker(
            sessionManager,
            () => false,
            () => true,
            () => ({ state: 'RECONNECTING', isStale: true })
        );
        const exit = { tradingsymbol: 'SBIN-EQ', transactiontype: 'SELL', ordertype: 'MARKET', quantity: 1 };

        await expect(broker.placeOrder(exit)).rejects.toThrow('MARKET_FEED_UNSAFE');
        await expect(broker.placeOrder(exit, { isExit: true })).resolves.toMatchObject({ status: true });
        expect(sdk.placeOrder).toHaveBeenCalledTimes(1);
        expect(sdk.placeOrder.mock.calls[0][0]).toEqual(exit);
    });

    it('still blocks exits when live trading is disabled', async () => {
        const sdk = { placeOrder: vi.fn() };
        const broker = new LiveBroker({ getValidSession: vi.fn(), getSdk: () => sdk }, () => false, () => false, () => ({ state: 'STALE' }));
        await expect(broker.placeOrder({ quantity: 1 }, { isExit: true })).rejects.toThrow('LIVE_TRADING_DISABLED');
        expect(sdk.placeOrder).not.toHaveBeenCalled();
    });
});
