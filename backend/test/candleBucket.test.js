import { describe, expect, it } from 'vitest';
import { getBucketTimestamp, toEpochMs } from '../src/stream/candleAggregator.js';

describe('live candle buckets', () => {
    it('treats second timestamps as milliseconds', () => {
        expect(toEpochMs(1_700_000_000)).toBe(1_700_000_000_000);
        expect(toEpochMs(1_700_000_000_000)).toBe(1_700_000_000_000);
    });

    it('aligns a one-hour candle to the 09:15 IST session', () => {
        const nineTwenty = Date.parse('2024-11-14T09:20:00+05:30');
        const nineFifteen = Math.floor(Date.parse('2024-11-14T09:15:00+05:30') / 1000);
        expect(getBucketTimestamp(nineTwenty, 'ONE_HOUR')).toBe(nineFifteen);
    });

    it('starts the next hourly candle at 10:15 IST', () => {
        const tenTwenty = Date.parse('2024-11-14T10:20:00+05:30');
        const tenFifteen = Math.floor(Date.parse('2024-11-14T10:15:00+05:30') / 1000);
        expect(getBucketTimestamp(tenTwenty, 'ONE_HOUR')).toBe(tenFifteen);
    });
});
