import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { angelRateGate } from '../src/broker/angelRateGate.js';
import { HistoricalCandleService, istDay } from '../src/services/historicalCandleService.js';

// Only the addresses and logins are in there; the real ones have no place in a test.
vi.mock('../src/config.js', () => ({ env: {}, allowedOrigins: [] }));

const DAY = '2099-12-24'; // a Thursday, after the start of this process
const at = (time, day = DAY) => Date.parse(`${day}T${time}:00+05:30`);
const bar = (ms) => ({ time: ms / 1000, open: 1, high: 1, low: 1, close: 1, volume: 1 });

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
    vi.useRealTimers();
    angelRateGate.pausedUntil.clear();
});

/** Is the broker asked again at `now`, when its last answer came at `fetchedAt` and ended with the candle of `last`? */
function asks({ now, fetchedAt, last, live = [] }) {
    vi.setSystemTime(now);
    const candles = last ? [bar(last)] : [];
    const cached = { brokerDay: istDay(new Date(now)), brokerFetchedAt: fetchedAt, candles };
    return new HistoricalCandleService(null).needsTodayRefresh('k', cached, [...candles, ...live], 'NFO', 'ONE_MINUTE', cached.brokerDay, now);
}

describe('requests for the candles of today', () => {
    it('on a holiday, for an expired contract or one without trades: not every 2 minutes', () => {
        const yesterday = at('15:29', '2099-12-23');
        expect(asks({ now: at('11:05'), fetchedAt: at('11:00'), last: yesterday })).toBe(false);
        expect(asks({ now: at('11:05'), fetchedAt: at('11:00'), last: 0 })).toBe(false);
        expect(asks({ now: at('11:16'), fetchedAt: at('11:00'), last: yesterday })).toBe(true);
    });

    it('a gap after an interruption of the feed is still filled at once', () => {
        expect(asks({ now: at('11:10'), fetchedAt: at('11:00'), last: at('10:59') })).toBe(true);
    });

    it('an answer from before the market opened does not count as "nothing traded"', () => {
        expect(asks({ now: at('09:21'), fetchedAt: at('09:10'), last: at('15:29', '2099-12-23') })).toBe(true);
    });

    it('none at the weekend', () => {
        expect(asks({ now: at('11:16', '2099-12-26'), fetchedAt: at('11:00', '2099-12-26'), last: 0 })).toBe(false);
    });
});

describe('after a refusal', () => {
    it('the saved candles are the answer until the wait is over, and the broker is not asked', async () => {
        vi.setSystemTime(at('11:00'));
        angelRateGate.pausedUntil.set('getCandleData', at('11:04'));
        const service = new HistoricalCandleService(null);
        service.readCache = async () => ({ brokerDay: '2099-12-23', candles: [bar(at('10:58'))] });
        service.fetchOnce = () => { throw new Error('asked'); };
        const result = await service.getCandles({ exchange: 'NFO', symboltoken: '1', interval: 'ONE_MINUTE' });
        expect(result).toMatchObject({ rateLimited: true, stale: true, retryAfterMs: 240_000 });
        expect(result.candles).toHaveLength(1);
    });
});
