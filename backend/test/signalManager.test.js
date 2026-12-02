import { describe, expect, it } from 'vitest';
import { CentralSignalManager } from '../src/accounts/signalManager.js';

function createHarness() {
    const account = {
        id: 'ACC-1', label: 'Paper Account', enabled: true, quantity: 2, lotSize: 25,
        lastError: null,
        sessionManager: { getValidSession: async () => ({}) },
        brokerRouter: {
            isPaperMode: () => true,
            placeOrder: async (params) => ({ status: true, data: { orderid: 'PAPER-1' }, params })
        }
    };
    const accountManager = { accounts: new Map([[account.id, account]]) };
    const instrumentService = { getBySymbol: (symbol) => ({ symbol, token: '123', exchange: 'NFO' }) };
    const manager = new CentralSignalManager({ accountManager, instrumentService, getLatestTicks: () => ({}) });
    return { manager, account };
}

describe('CentralSignalManager', () => {
    it('distributes BUY quantity and lot size to enabled accounts', async () => {
        const { manager } = createHarness();
        const result = await manager.executeSignal({ signalId: 'signal-1', symbol: 'NIFTY25DEC25000CE', side: 'BUY', quantity: 2 });
        expect(result.results).toHaveLength(1);
        expect(result.results[0].quantity).toBe(50);
        expect(result.results[0].status).toBe('SUBMITTED');
    });

    it('blocks signals while stop all is active', async () => {
        const { manager } = createHarness();
        manager.setStopAll(true);
        await expect(manager.executeSignal({ signalId: 'signal-2', symbol: 'NIFTY25DEC25000CE', side: 'SELL' })).rejects.toThrow('stop');
    });

    it('deduplicates an identical signal id', async () => {
        const { manager } = createHarness();
        const first = await manager.executeSignal({ signalId: 'duplicate-1', symbol: 'NIFTY25DEC25000CE', side: 'EXIT' });
        const second = await manager.executeSignal({ signalId: 'duplicate-1', symbol: 'NIFTY25DEC25000CE', side: 'EXIT' });
        expect(first.duplicate).toBe(false);
        expect(second.duplicate).toBe(true);
    });
});
