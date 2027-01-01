import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChartSession, PAINT_MS } from './chartSession';

const T = Date.UTC(2027, 0, 1, 5, 0) / 1000; // 10:30 IST
const bar = (n, close = 100 + n, extra = {}) => ({ time: T + n * 60, open: close, high: close, low: close, close, volume: 10, ...extra });
const live = (n, close, extra) => ({ type: 'chart:update', candle: bar(n, close, { status: 'live', ...extra }) });
const final = (n, close) => ({ type: 'candle:final', candle: bar(n, close, { status: 'finalized' }) });
const init = (bars, extra) => ({ type: 'chart:init', candles: bars, ...extra });

function open(kept = null) {
    const views = [];
    const session = new ChartSession({ symbol: 'X', interval: 'ONE_MINUTE', kept, onView: (view) => views.push(view) });
    session.paint();
    return { session, views, last: () => views[views.length - 1], closes: () => views[views.length - 1].candles.map(({ close }) => close) };
}

beforeEach(() => vi.useFakeTimers({ now: T * 1000 }));
afterEach(() => vi.useRealTimers());

describe('one chart', () => {
    it('keeps live candles that come while the history loads, and adds them to it', () => {
        const { session, last, closes } = open();
        session.onEvent(live(2, 200));
        session.onEvent(final(2, 222));
        session.onEvent(live(3, 300));
        expect(last().candles).toEqual([]);
        expect(last().liveCandle).toBeNull();
        session.onEvent(init([bar(0), bar(1), bar(2, 201)]));
        expect(closes()).toEqual([100, 101, 222]);
        expect(last().liveCandle.close).toBe(300);
        expect(last().notice).toBe('');
    });

    it('never makes a candle out of a price alone', () => {
        const { session, last } = open();
        session.onEvent(init([bar(0)]));
        session.onTick({ ltp: 555, exchangeTimestamp: (T + 60) * 1000 });
        vi.advanceTimersByTime(1_000);
        expect(last().liveCandle).toBeNull();
        expect(last().candles).toHaveLength(1);
    });

    it('moves the forming candle with prices, and not a closed one', () => {
        const { session, last } = open();
        session.onEvent(init([bar(0)]));
        session.onEvent(live(1, 110));
        session.onTick({ ltp: 120, exchangeTimestamp: (T + 70) * 1000 });
        vi.advanceTimersByTime(PAINT_MS);
        expect(last().liveCandle).toMatchObject({ open: 110, high: 120, close: 120 });
        session.onEvent(final(1, 115));
        vi.advanceTimersByTime(PAINT_MS);
        session.onTick({ ltp: 999, exchangeTimestamp: (T + 80) * 1000 });
        vi.advanceTimersByTime(1_000);
        expect(last().liveCandle.close).toBe(115);
        expect(last().candles[1].close).toBe(115);
    });

    it('paints at most 4 times a second, always with the newest price', () => {
        const { session, views, last } = open();
        session.onEvent(init([bar(0)]));
        const before = views.length;
        for (let i = 0; i < 1_000; i += 1) {
            session.onEvent(live(1, 100 + i));
            vi.advanceTimersByTime(10); // 10 seconds in all
        }
        vi.advanceTimersByTime(PAINT_MS);
        expect(views.length - before).toBeLessThanOrEqual(42);
        expect(last().liveCandle.close).toBe(1_099);
    });

    it('shows saved candles first and keeps the older ones when a shorter list comes', () => {
        const { session, last, closes } = open();
        session.showSaved([bar(0), bar(1), bar(2)]);
        expect(closes()).toEqual([100, 101, 102]);
        expect(last().notice).toMatch(/^Updating/);
        session.onEvent(init([bar(2, 202), bar(3)]));
        expect(closes()).toEqual([100, 101, 202, 103]);
        session.showSaved([bar(0)]);
        expect(closes()).toHaveLength(4);
    });

    it('shows live candles when the history never comes', () => {
        const { session, last, closes } = open();
        session.onEvent(final(1, 111));
        session.onEvent(live(2, 120));
        session.stopWaiting();
        expect(closes()).toEqual([111]);
        expect(last().liveCandle.close).toBe(120);
        session.onEvent(init([], { stale: true, message: 'HTTP 403, retrying' }));
        vi.advanceTimersByTime(PAINT_MS);
        expect(closes()).toEqual([111]);
        expect(last().notice).toMatch('403');
    });

    it('fills the gap of a lost connection from the next list', () => {
        const { session, last, closes } = open();
        session.onEvent(init([bar(0), bar(1)]));
        session.onEvent(live(2, 200));
        session.onEvent(init([bar(0), bar(1), bar(2), bar(3), bar(4)]));
        vi.advanceTimersByTime(PAINT_MS);
        expect(closes()).toEqual([100, 101, 102, 103, 104]);
        expect(last().liveCandle).toBeNull();
    });

    it('reports no difference when the history had the forming candle as it was earlier', () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const { session, closes } = open();
        session.onEvent(init([bar(0), bar(1, 105)]));
        session.onEvent(live(1, 150));
        session.onEvent(final(1, 150));
        vi.advanceTimersByTime(PAINT_MS);
        expect(closes()).toEqual([100, 150]);
        expect(error).not.toHaveBeenCalled();
        session.onEvent(live(2, 160));
        session.onEvent(final(2, 161));
        expect(error).toHaveBeenCalledTimes(1); // a real difference still is
        error.mockRestore();
    });

    it('a minute that closes, its next one and a correction are one painting', () => {
        const { session, views } = open();
        session.onEvent(init([bar(0)]));
        session.onEvent(live(1, 110));
        vi.advanceTimersByTime(PAINT_MS * 2);
        const before = views.length;
        session.onEvent(live(1, 111));
        session.onEvent(final(1, 111));
        session.onEvent(live(2, 112));
        session.onEvent(init([bar(0), bar(1, 111)]));
        vi.advanceTimersByTime(PAINT_MS);
        expect(views.length - before).toBe(2);
    });

    it('says nothing any more once it is closed', () => {
        const { session, views } = open();
        session.onEvent(init([bar(0)]));
        session.onEvent(live(1, 110));
        session.onEvent(live(1, 111));
        const before = views.length;
        session.stop();
        session.onEvent(init([bar(5)]));
        vi.advanceTimersByTime(1_000);
        expect(views).toHaveLength(before);
    });
});
