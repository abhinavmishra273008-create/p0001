import { describe, expect, it, vi } from 'vitest';
import { LiveBroker } from '../src/broker/liveBroker.js';

describe('central live order safety', () => {
    function createBroker(feedState = 'LIVE') {
        const sdk = { placeOrder: vi.fn(async (params) => ({ status: true, data: { orderid: 'SAFE-1' }, params })) };
        const sessionManager = { getValidSession: vi.fn(async () => ({})), getSdk: () => sdk };
        const broker = new LiveBroker(
            sessionManager,
            () => false,
            () => true,
            () => ({ state: feedState, isStale: feedState !== 'LIVE' }),
            { maxQty: 50, maxValue: 500000 }
        );
        return { broker, sdk };
    }

    it('blocks quantity and value outside server limits on every direct LiveBroker path', async () => {
        const { broker, sdk } = createBroker();
        await expect(broker.placeOrder({ quantity: 51, price: 100 })).rejects.toThrow('ORDER_QTY_LIMIT');
        await expect(broker.placeOrder({ quantity: 5000, price: 100 })).rejects.toThrow('ORDER_QTY_LIMIT');
        await expect(broker.placeOrder({ quantity: 10, price: 60000 })).rejects.toThrow('ORDER_VALUE_LIMIT');
        expect(sdk.placeOrder).not.toHaveBeenCalled();
    });

    it('blocks automated MARKET and IOC orders while allowing LIMIT', async () => {
        const { broker, sdk } = createBroker();
        await expect(broker.placeOrder({ quantity: 1, price: 100, ordertype: 'MARKET', automated: true })).rejects.toThrow('AUTOMATED_ORDER_TYPE');
        await expect(broker.placeOrder({ quantity: 1, price: 100, variety: 'IOC', automated: true })).rejects.toThrow('AUTOMATED_ORDER_TYPE');
        await expect(broker.placeOrder({ quantity: 1, price: 100, ordertype: 'LIMIT', automated: true })).resolves.toMatchObject({ status: true });
        expect(sdk.placeOrder).toHaveBeenCalledTimes(1);
    });

    it('allows unlimited quantity and price when no upper limits are configured', async () => {
        const sdk = { placeOrder: vi.fn(async (params) => ({ status: true, data: { orderid: 'UNLIM-1' }, params })) };
        const sessionManager = { getValidSession: vi.fn(async () => ({})), getSdk: () => sdk };
        const broker = new LiveBroker(
            sessionManager,
            () => false,
            () => true,
            () => ({ state: 'LIVE', isStale: false })
        );
        await expect(broker.placeOrder({ quantity: 15000, price: 75000, ordertype: 'LIMIT', automated: true })).resolves.toMatchObject({ status: true });
        expect(sdk.placeOrder).toHaveBeenCalledTimes(1);
    });
});
