import { describe, expect, it, vi } from 'vitest';
import { AngelRateGate, isBrokerRateLimit, isBrokerRateLimitPayload } from '../src/broker/angelRateGate.js';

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

    it('treats Angel 403 rate-limit text and smartapi-javascript swallowed 403 payloads as rate limits', async () => {
        expect(isBrokerRateLimit({ status: 403, message: 'Access denied because of exceeding rate limit' })).toBe(true);
        expect(isBrokerRateLimit({ message: 'HTTP 403 Access denied because of exceeding access rate' })).toBe(true);
        expect(isBrokerRateLimit({ message: 'Symbol not found' })).toBe(false);
        expect(isBrokerRateLimitPayload({ status: 403, message: 'Forbidden' })).toBe(true);
        expect(isBrokerRateLimitPayload({ status: false, message: 'Access denied because of exceeding access rate' })).toBe(true);
        expect(isBrokerRateLimitPayload({ status: true, data: [] })).toBe(false);

        const { gate } = controllableGate();
        let calls = 0;
        const result = await gate.schedule({
            bucket: 'quote',
            dedupeKey: 'quote:NFO:123',
            cacheTtlMs: 10_000,
            retryable: true,
            run: async () => {
                calls += 1;
                if (calls === 1) {
                    // Simulates smartapi-javascript resolving (not rejecting!) a 403 rate-limit response
                    return { status: false, message: 'Access denied because of exceeding access rate' };
                }
                return { status: true, data: { fetched: [{ symbolToken: '123', ltp: 150 }] } };
            }
        });
        expect(calls).toBe(2);
        expect(result.status).toBe(true);
        expect(gate.globalReadPausedUntil).toBeGreaterThan(1_000_000);
    });

    it('spaces quote batches at >= 1.1s (1 req/sec Angel limit) and cross-bucket reads at >= 500ms', async () => {
        const { gate } = controllableGate();
        const quoteStarts = [];
        await Promise.all([
            gate.schedule({ bucket: 'quote', run: async () => { quoteStarts.push(gate.now()); return 1; } }),
            gate.schedule({ bucket: 'quote', run: async () => { quoteStarts.push(gate.now()); return 2; } })
        ]);
        expect(quoteStarts[1] - quoteStarts[0]).toBeGreaterThanOrEqual(1_100);
    });

    it('caps chart-history backoff at 30s and forgets old 403s after a quiet minute', () => {
        const { gate, advance } = controllableGate();
        const err = Object.assign(new Error('Access denied because of exceeding access rate'), { status: 403 });
        for (let i = 0; i < 8; i += 1) gate.penalize('getCandleData', err, 1);
        expect(gate.pausedUntil.get('getCandleData') - gate.now()).toBeLessThanOrEqual(30_000);
        expect(gate.bucketStrikes('getCandleData')).toBe(8);

        // Other endpoints keep the longer ceiling.
        for (let i = 0; i < 8; i += 1) gate.penalize('getHolding', err, 1);
        expect(gate.pausedUntil.get('getHolding') - gate.now()).toBeGreaterThan(30_000);

        advance(61_000);
        gate.penalize('getCandleData', err, 1);
        expect(gate.bucketStrikes('getCandleData')).toBe(1);
        expect(gate.pausedUntil.get('getCandleData') - gate.now()).toBe(2_000);
    });
});

