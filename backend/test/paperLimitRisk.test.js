import { describe, expect, it, vi } from 'vitest';
import { BrokerRouter } from '../src/broker/brokerAdapter.js';
import { PaperBroker } from '../src/broker/paperBroker.js';
import { MultiAccountManager } from '../src/accounts/multiAccountManager.js';

function setup() {
    const paperBroker = new PaperBroker(100000);
    const router = new BrokerRouter({ paperBroker, liveBroker: {} });
    const riskService = { canTrade: () => true, registerEntry: vi.fn() };
    const manager = new MultiAccountManager({ store: { load: async () => [], save: async () => {} } });
    const order = (overrides = {}) => manager.executeOrder({
        riskService,
        primaryRouter: router,
        params: {
            tradingsymbol: 'NIFTYTEST',
            symboltoken: '1',
            exchange: 'NFO',
            transactiontype: 'BUY',
            producttype: 'INTRADAY',
            quantity: 75,
            ...overrides
        }
    });
    return { paperBroker, riskService, order };
}

describe('Paper LIMIT orders and risk exposure', () => {
    it('registers a paper MARKET order with risk immediately', async () => {
        const { riskService, order } = setup();
        await order({ ordertype: 'MARKET', price: 100 });
        expect(riskService.registerEntry).toHaveBeenCalledTimes(1);
    });

    it('registers a paper LIMIT order only when it fills, at the fill price', async () => {
        const { paperBroker, riskService, order } = setup();
        await order({ ordertype: 'LIMIT', price: 90 });
        expect(riskService.registerEntry).not.toHaveBeenCalled();

        paperBroker.updateLtp('NIFTYTEST', 95);
        expect(riskService.registerEntry).not.toHaveBeenCalled();

        paperBroker.updateLtp('NIFTYTEST', 89);
        expect(riskService.registerEntry).toHaveBeenCalledTimes(1);
        expect(riskService.registerEntry.mock.calls[0][0]).toMatchObject({ symbol: 'NIFTYTEST', entryPrice: 90, quantity: 75 });

        paperBroker.updateLtp('NIFTYTEST', 85);
        expect(riskService.registerEntry).toHaveBeenCalledTimes(1);
    });

    it('never registers a cancelled paper LIMIT order', async () => {
        const { paperBroker, riskService, order } = setup();
        const result = await order({ ordertype: 'LIMIT', price: 90 });
        await paperBroker.cancelOrder({ orderid: result.orderId });
        paperBroker.updateLtp('NIFTYTEST', 80);
        expect(riskService.registerEntry).not.toHaveBeenCalled();
    });
});
