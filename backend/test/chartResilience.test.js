import { describe, expect, it } from 'vitest';
import { AngelRateGate, BROKER_PRIORITY } from '../src/broker/angelRateGate.js';
import { HistoricalCandleService, isMarketOpen, pendingHistoryChunks } from '../src/services/historicalCandleService.js';

function controllableGate() {
    let now = 1_000_000;
    const gate = new AngelRateGate({ now: () => now, sleep: async (ms) => { now += ms; } });
    return { gate, now: () => now };
}

function rateLimitError() {
    const error = new Error('Access denied because of exceeding access rate');
    error.status = 403;
    error.rateLimited = true;
    return error;
}

describe('chart resilience against Angel 403s', () => {
    it('a 403 on getHolding does not hold chart history back for its full backoff', async () => {
        const { gate, now } = controllableGate();
        await expect(gate.schedule({ bucket: 'getHolding', run: async () => { throw rateLimitError(); } })).rejects.toThrow();
        const holdingPausedUntil = gate.pausedUntil.get('getHolding');
        const started = now();
        let candleAt = 0;
        await gate.schedule({ bucket: 'getCandleData', run: async () => { candleAt = now(); return 'ok'; } });
        expect(candleAt - started).toBeLessThanOrEqual(1_100);
        expect(holdingPausedUntil).toBeGreaterThan(started);
    });

    it('escalates the backoff of an endpoint that keeps returning 403 and resets on success', async () => {
        const { gate } = controllableGate();
        await expect(gate.schedule({ bucket: 'getHolding', run: async () => { throw rateLimitError(); } })).rejects.toThrow();
        await expect(gate.schedule({ bucket: 'getHolding', run: async () => { throw rateLimitError(); } })).rejects.toThrow();
        expect(gate.bucketStrikes('getHolding')).toBe(2);
        await gate.schedule({ bucket: 'getHolding', run: async () => 'ok' });
        expect(gate.bucketStrikes('getHolding')).toBe(0);
    });

    it('serves chart history before queued background polls', async () => {
        const { gate } = controllableGate();
        const order = [];
        const jobs = [
            gate.schedule({ bucket: 'getPosition', run: async () => { order.push('position'); } }),
            gate.schedule({ bucket: 'getRMS', run: async () => { order.push('rms'); } }),
            gate.schedule({ bucket: 'getCandleData', priority: BROKER_PRIORITY.chart, run: async () => { order.push('candles'); } })
        ];
        await Promise.all(jobs);
        // The first poll was already dispatched synchronously; candles must beat the second.
        expect(order.indexOf('candles')).toBeLessThan(order.indexOf('rms'));
    });

    it('retries a chunk that failed for a non rate-limit reason after a short wait', () => {
        const now = new Date('2026-12-02T05:00:00.000Z');
        const cache = {
            brokerDay: '2026-12-02',
            complete: false,
            fetchedDays: [],
            failedDays: ['2026-11-28'],
            failedAt: { '2026-11-28': now.getTime() - 10_000 },
            candles: [{ time: 1 }]
        };
        expect(pendingHistoryChunks('ONE_MINUTE', cache, now)).toHaveLength(0);
        cache.failedAt['2026-11-28'] = now.getTime() - 5 * 60_000;
        expect(pendingHistoryChunks('ONE_MINUTE', cache, now)).toHaveLength(1);
    });

    it('knows NSE market hours in IST', () => {
        expect(isMarketOpen('NFO', new Date('2026-12-02T05:00:00.000Z'))).toBe(true); // 10:30 IST Wed
        expect(isMarketOpen('NFO', new Date('2026-12-02T11:00:00.000Z'))).toBe(false); // 16:30 IST
        expect(isMarketOpen('NFO', new Date('2026-12-05T05:00:00.000Z'))).toBe(false); // Saturday
    });

    it('builds TWO_MINUTE from the ONE_MINUTE history instead of a second broker call', async () => {
        const service = new HistoricalCandleService({ getValidSession: async () => ({}), getSdk: () => ({}) });
        const calls = [];
        const original = service.getCandles.bind(service);
        service.getCandles = async (args) => {
            calls.push(args.interval);
            if (args.interval === 'ONE_MINUTE') {
                return {
                    ok: true,
                    source: 'disk',
                    candles: [
                        { time: 120, open: 1, high: 2, low: 1, close: 2, volume: 1 },
                        { time: 180, open: 2, high: 3, low: 2, close: 3, volume: 1 }
                    ]
                };
            }
            return original(args);
        };
        const result = await service.getCandles({ exchange: 'NFO', symboltoken: '1', interval: 'TWO_MINUTE', symbol: 'X' });
        expect(calls).toEqual(['TWO_MINUTE', 'ONE_MINUTE']);
        expect(result.candles).toHaveLength(1);
        expect(result.candles[0]).toMatchObject({ time: 120, open: 1, high: 3, close: 3 });
    });
});
