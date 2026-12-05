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
});
