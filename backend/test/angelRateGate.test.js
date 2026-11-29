import { describe, expect, it, vi } from 'vitest';
import { AngelRateGate, isBrokerRateLimit } from '../src/broker/angelRateGate.js';

function controllableGate() {
    let now = 1_000_000;
    const gate = new AngelRateGate({
        now: () => now,
        sleep: async (ms) => {
            now += ms;
        }
    });
    return {
        gate,
        advance: (ms) => {
            now += ms;
        }
    };
}

describe('AngelRateGate', () => {
    it('does not start a second candle request inside the same per-second window', async () => {
        const { gate } = controllableGate();
        const starts = [];
        const first = gate.schedule({
            bucket: 'getCandleData',
            run: async () => {
                starts.push(gate.now());
                return 'a';
            }
        });
        const second = gate.schedule({
            bucket: 'getCandleData',
            run: async () => {
                starts.push(gate.now());
                return 'b';
            }
        });
        await expect(first).resolves.toBe('a');
        await expect(second).resolves.toBe('b');
        expect(starts).toHaveLength(2);
        expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(1_100);
    });

    it('shares one in-flight call for the same dedupe key', async () => {
        const { gate } = controllableGate();
        const run = vi.fn(async () => 'shared');
        const [a, b] = await Promise.all([
            gate.schedule({ bucket: 'quote', dedupeKey: 'nifty', run }),
            gate.schedule({ bucket: 'quote', dedupeKey: 'nifty', run })
        ]);
        expect(a).toBe('shared');
        expect(b).toBe('shared');
        expect(run).toHaveBeenCalledTimes(1);
    });

    it('retries a read after 403 and does not retry an order', async () => {
        const { gate } = controllableGate();
        let reads = 0;
        const read = gate.schedule({
            bucket: 'getPosition',
            retryable: true,
            run: async () => {
                reads += 1;
                if (reads === 1) {
                    const error = new Error('Access denied because of exceeding rate limit');
                    error.status = 403;
                    error.rateLimited = true;
                    throw error;
                }
                return 'ok';
            }
        });
        await expect(read).resolves.toBe('ok');
        expect(reads).toBe(2);

        const order = vi.fn(async () => {
            const error = new Error('Access denied because of exceeding rate limit');
            error.status = 403;
            throw error;
        });
        await expect(gate.schedule({
            bucket: 'orderMutations',
            retryable: false,
            run: order
        })).rejects.toThrow(/access denied/i);
        expect(order).toHaveBeenCalledTimes(1);
    });

    it('treats Angel 403 rate-limit text as a limit, not a success', () => {
        expect(isBrokerRateLimit({ status: 403, message: 'Access denied because of exceeding rate limit' })).toBe(true);
        expect(isBrokerRateLimit({ message: 'Symbol not found' })).toBe(false);
    });
});
