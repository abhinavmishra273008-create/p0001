import { describe, expect, it } from 'vitest';
import { AngelRateGate } from '../src/broker/angelRateGate.js';

describe('AngelRateGate order latency', () => {
    it('starts an order immediately even while the queue is sleeping on a throttled read', async () => {
        // Real clock: the pump genuinely sleeps between throttled reads.
        const gate = new AngelRateGate();
        const firstRead = gate.schedule({ bucket: 'getCandleData', run: async () => 'r1' });
        // Second read in the same bucket must wait ~1.1s, so the pump goes to sleep.
        const secondRead = gate.schedule({ bucket: 'getCandleData', run: async () => 'r2' });
        await firstRead;
        await new Promise((resolve) => setTimeout(resolve, 20));

        const queuedAt = Date.now();
        let startedAt = 0;
        await gate.schedule({
            bucket: 'orderMutations',
            run: async () => {
                startedAt = Date.now();
                return { status: true };
            }
        });
        // Before the wake-up fix the order waited for the pump's sleep (up to 250ms).
        expect(startedAt - queuedAt).toBeLessThan(60);
        await expect(secondRead).resolves.toBe('r2');
    });

    it('runs a ready order before ready background reads', async () => {
        let now = 1_000_000;
        const gate = new AngelRateGate({ now: () => now, sleep: async (ms) => { now += ms; } });
        const order = [];
        // Occupy the pump so the next items queue up together.
        const blocker = gate.schedule({ bucket: 'getRMS', run: async () => { order.push('rms'); } });
        const reads = [
            gate.schedule({ bucket: 'getPosition', run: async () => { order.push('positions'); } }),
            gate.schedule({ bucket: 'getOrderBook', run: async () => { order.push('book'); } })
        ];
        const placed = gate.schedule({ bucket: 'orderMutations', run: async () => { order.push('order'); } });
        await Promise.all([blocker, placed, ...reads]);
        expect(order.indexOf('order')).toBeLessThan(order.indexOf('positions'));
        expect(order.indexOf('order')).toBeLessThan(order.indexOf('book'));
    });
});
