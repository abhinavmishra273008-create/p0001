import { describe, expect, it } from 'vitest';
import {
    aggregateCandles,
    historyChunks,
    mergeCandles,
    pendingHistoryChunks,
    safeCacheKey,
    shouldFetchBroker
} from '../src/services/historicalCandleService.js';

describe('historical candle cache policy', () => {
    it('fetches only when today has no saved broker candles', () => {
        expect(shouldFetchBroker(null, '2026-12-02')).toBe(true);
        expect(shouldFetchBroker({ brokerDay: '2026-12-01', candles: [{ time: 1 }] }, '2026-12-02')).toBe(true);
        expect(shouldFetchBroker({ brokerDay: '2026-12-02', candles: [{ time: 1 }] }, '2026-12-02')).toBe(false);
    });

    it('refetches only the days that are still missing', () => {
        const now = new Date('2026-12-02T09:30:00.000Z');
        const cache = {
            brokerDay: '2026-12-02',
            complete: false,
            fetchedDays: ['2026-12-02'],
            candles: [{ time: 1 }]
        };
        expect(shouldFetchBroker(cache, '2026-12-02', 'ONE_MINUTE', now)).toBe(true);
        expect(pendingHistoryChunks('ONE_MINUTE', cache, now).map((chunk) => chunk.id)).not.toContain('2026-12-02');
    });

    it('uses a Windows-safe cache filename', () => {
        const key = safeCacheKey('NSE', '759265', 'ONE_MINUTE');
        expect(key).toBe('NSE_759265_ONE_MINUTE');
        expect(key.includes(':')).toBe(false);
    });

    it('requests the newest session before older days', () => {
        const chunks = historyChunks('ONE_MINUTE', new Date('2026-12-02T09:30:00.000Z'));
        expect(chunks).toHaveLength(5);
        expect(chunks[0].id).toBe('2026-12-02');
        expect(chunks[0].fromdate.startsWith('2026-12-02')).toBe(true);
        expect(chunks[4].id).toBe('2026-11-28');
    });

    it('merges cached history with a newer live candle and keeps one row per time', () => {
        const merged = mergeCandles(
            [{ time: 100, open: 10, high: 12, low: 9, close: 11, volume: 5, status: 'finalized' }],
            [{ time: 100, open: 10, high: 13, low: 9, close: 12, volume: 8, status: 'finalized' }],
            [{ time: 160, open: 12, high: 12, low: 12, close: 12, volume: 1, status: 'provisional' }]
        );
        expect(merged).toEqual([
            { time: 100, open: 10, high: 13, low: 9, close: 12, volume: 8, status: 'finalized' },
            { time: 160, open: 12, high: 12, low: 12, close: 12, volume: 1, status: 'provisional' }
        ]);
    });

    it('aggregates broker one-minute rows into two-minute OHLC candles', () => {
        const rows = [
            { time: 120, open: 10, high: 11, low: 9, close: 10.5, volume: 5 },
            { time: 180, open: 10.5, high: 12, low: 10, close: 11.5, volume: 7 },
            { time: 240, open: 11.5, high: 13, low: 11, close: 12, volume: 9 }
        ];
        expect(aggregateCandles(rows, 'TWO_MINUTE')).toEqual([
            { time: 120, open: 10, high: 12, low: 9, close: 11.5, volume: 12, status: 'finalized' },
            { time: 240, open: 11.5, high: 13, low: 11, close: 12, volume: 9, status: 'finalized' }
        ]);
    });
});
