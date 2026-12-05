import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DurableOrderStore } from '../src/services/durableOrderStore.js';

const dirs = [];
afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('durable order lifecycle', () => {
    it('persists PENDING before broker call and turns timeout into UNKNOWN without resending', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'order-life-'));
        dirs.push(dir);
        const store = new DurableOrderStore({ filePath: path.join(dir, 'orders.json') });

        const placeOrder = vi.fn(async () => {
            throw new Error('network timeout');
        });
        const getOrderBook = vi.fn(async () => ({
            status: true,
            data: [{ orderid: 'BROKER-123', tradingsymbol: 'SBIN-EQ', status: 'open' }]
        }));

        const intent = await store.createIntent({
            intentId: 'intent-1',
            accountId: 'PRIMARY',
            params: { tradingsymbol: 'SBIN-EQ', quantity: '1', transactiontype: 'BUY' }
        });
        expect(intent.status).toBe('PENDING_SUBMISSION');

        let result;
        try {
            result = await placeOrder(intent.params);
        } catch (error) {
            result = await store.markUnknownAndReconcile(intent.intentId, getOrderBook, {
                brokerOrderId: 'BROKER-123'
            });
        }

        expect(placeOrder).toHaveBeenCalledTimes(1);
        expect(result.status).toBe('SUBMITTED');
        expect(result.brokerOrderId).toBe('BROKER-123');

        const restartedStore = new DurableOrderStore({ filePath: path.join(dir, 'orders.json') });
        const persisted = await restartedStore.getIntent('intent-1');
        expect(persisted.status).toBe('SUBMITTED');
        expect(persisted.brokerOrderId).toBe('BROKER-123');
    });

    it('keeps UNKNOWN and never resends when broker order book cannot find the order', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'order-life-'));
        dirs.push(dir);
        const store = new DurableOrderStore({ filePath: path.join(dir, 'orders.json') });

        const intent = await store.createIntent({
            intentId: 'intent-2',
            accountId: 'PRIMARY',
            params: { tradingsymbol: 'SBIN-EQ', quantity: '2', transactiontype: 'BUY' }
        });

        const placeOrder = vi.fn(async () => { throw new Error('timeout'); });
        try {
            await placeOrder(intent.params);
        } catch {
            await store.markUnknownAndReconcile(intent.intentId, async () => ({ status: true, data: [] }));
        }

        expect(placeOrder).toHaveBeenCalledTimes(1);
        const persisted = await store.getIntent('intent-2');
        expect(persisted.status).toBe('UNKNOWN');
        expect(persisted.reconcileRequired).toBe(true);
    });
});
