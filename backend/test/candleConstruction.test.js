// STEP 2: candle construction, driven by hand-built tick sequences.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CandleAggregator, getBucketTimestamp } from '../src/stream/candleAggregator.js';
import { istMs } from './helpers/automationRig.js';

function aggregator() {
    const agg = new CandleAggregator('unused');
    agg.persistLiveCandle = async () => {};
    const finals = [];
    agg.on('candle:final', (e) => { if (e.interval === 'ONE_MINUTE') finals.push({ ...e.candle }); });
    return { agg, finals };
}

function feed(agg, ltp, exchangeMs, { receivedMs = exchangeMs, ...extra } = {}) {
    vi.setSystemTime(receivedMs);
    agg.processTick({ symbol: 'SBIN-EQ' }, { ltp, exchangeTimestamp: exchangeMs, ...extra });
}

const ohlc = (c) => c && { time: c.time, open: c.open, high: c.high, low: c.low, close: c.close };

describe('candle bucketing (exchange time, IST minutes)', () => {
    afterEach(() => vi.useRealTimers());

    it('candle_bucket_uses_exchange_time_not_receive_time', () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const { agg } = aggregator();
        // Traded at 09:30:59.900 IST, received 0.4s later (already 09:31 on the server clock).
        feed(agg, 100, istMs('09:30', 59, 900), { receivedMs: istMs('09:31', 0, 300) });
        expect(agg.getActiveCandle('SBIN-EQ', 'ONE_MINUTE').time).toBe(istMs('09:30') / 1000);
    });

    it('candle_bucket_starts_on_the_ist_minute', () => {
        expect(getBucketTimestamp(istMs('09:30', 30, 500), 'ONE_MINUTE')).toBe(istMs('09:30') / 1000);
        expect(getBucketTimestamp(istMs('09:34', 59, 999), 'FIVE_MINUTE')).toBe(istMs('09:30') / 1000);
        expect(getBucketTimestamp(istMs('09:44', 0), 'FIFTEEN_MINUTE')).toBe(istMs('09:30') / 1000);
    });

    it('late_tick_after_clock_close_does_not_change_the_closed_candle', () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const { agg, finals } = aggregator();
        feed(agg, 100, istMs('09:30', 10));
        feed(agg, 104, istMs('09:30', 50));
        agg.flushDueCandles(istMs('09:31', 0, 300));
        expect(finals).toHaveLength(1);
        const closed = ohlc(agg.getHistory('SBIN-EQ', 'ONE_MINUTE').at(-1));
        // Stamped 09:30:59.950, arrives after the close.
        feed(agg, 90, istMs('09:30', 59, 950), { receivedMs: istMs('09:31', 0, 400) });
        expect(ohlc(agg.getHistory('SBIN-EQ', 'ONE_MINUTE').at(-1))).toEqual(closed);
        expect(finals).toHaveLength(1);
    });

    it('late_tick_after_tick_close_does_not_change_the_closed_candle', () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const { agg } = aggregator();
        feed(agg, 100, istMs('09:30', 10));
        feed(agg, 101, istMs('09:31', 5)); // closes 09:30 by tick
        agg.flushDueCandles(istMs('09:32', 0, 300)); // clock closes 09:31
        const before = ohlc(agg.getHistory('SBIN-EQ', 'ONE_MINUTE').find((c) => c.time === istMs('09:30') / 1000));
        feed(agg, 80, istMs('09:30', 58), { receivedMs: istMs('09:32', 1) });
        const after = ohlc(agg.getHistory('SBIN-EQ', 'ONE_MINUTE').find((c) => c.time === istMs('09:30') / 1000));
        expect(after).toEqual(before);
    });
});

describe('candle closing on the clock', () => {
    afterEach(() => vi.useRealTimers());

    it('candle_closes_on_clock_without_a_next_tick', () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const { agg, finals } = aggregator();
        feed(agg, 100, istMs('09:30', 5));
        agg.flushDueCandles(istMs('09:30', 59, 900));
        expect(finals).toHaveLength(0);
        agg.flushDueCandles(istMs('09:31', 0, 300));
        expect(finals).toHaveLength(1);
        expect(agg.getActiveCandle('SBIN-EQ', 'ONE_MINUTE')).toBeNull();
    });

    it('empty_minute_makes_no_candle', () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const { agg, finals } = aggregator();
        feed(agg, 100, istMs('09:30', 5));
        agg.flushDueCandles(istMs('09:31', 0, 300));
        agg.flushDueCandles(istMs('09:32', 0, 300)); // no tick at all in 09:31
        feed(agg, 102, istMs('09:32', 3));
        agg.flushDueCandles(istMs('09:33', 0, 300));
        expect(finals.map((c) => c.time)).toEqual([istMs('09:30') / 1000, istMs('09:32') / 1000]);
    });

    it('open_is_first_tick_and_hlc_follow_every_tick', () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const { agg, finals } = aggregator();
        [[100, 1], [103, 10], [98, 20], [101, 40]].forEach(([p, s]) => feed(agg, p, istMs('09:30', s)));
        agg.flushDueCandles(istMs('09:31', 0, 300));
        expect(ohlc(finals[0])).toEqual({ time: istMs('09:30') / 1000, open: 100, high: 103, low: 98, close: 101 });
    });
});

describe('candle volume', () => {
    afterEach(() => vi.useRealTimers());

    it('volume_is_cumulative_delta_not_last_traded_qty', () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const { agg } = aggregator();
        feed(agg, 100, istMs('09:30', 1), { volume: 10_000, lastTradedQty: 5 }); // baseline
        feed(agg, 101, istMs('09:30', 2), { volume: 10_500, lastTradedQty: 10 }); // 500 traded since
        feed(agg, 102, istMs('09:30', 3), { volume: 10_800, lastTradedQty: 25 }); // 300 traded since
        expect(agg.getActiveCandle('SBIN-EQ', 'ONE_MINUTE').volume).toBe(800);
    });

    it('volume_ignores_an_out_of_order_cumulative_snapshot', () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const { agg } = aggregator();
        feed(agg, 100, istMs('09:30', 1), { volume: 1_000 });
        feed(agg, 101, istMs('09:30', 2), { volume: 1_100 });
        feed(agg, 102, istMs('09:30', 3), { volume: 1_050 }); // stale packet
        feed(agg, 103, istMs('09:30', 4), { volume: 1_200 });
        expect(agg.getActiveCandle('SBIN-EQ', 'ONE_MINUTE').volume).toBe(200);
    });
});

describe('broker history / live seam', () => {
    afterEach(() => vi.useRealTimers());

    it('seam_live_bar_wins_over_a_stale_broker_snapshot_of_the_same_minute', () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const { agg } = aggregator();
        feed(agg, 100, istMs('09:30', 1));
        feed(agg, 105, istMs('09:30', 30));
        feed(agg, 103, istMs('09:30', 58));
        agg.flushDueCandles(istMs('09:31', 0, 300));
        feed(agg, 104, istMs('09:31', 2));
        agg.flushDueCandles(istMs('09:32', 0, 300));
        feed(agg, 106, istMs('09:32', 2));
        const live = ohlc(agg.getHistory('SBIN-EQ', 'ONE_MINUTE').find((c) => c.time === istMs('09:30') / 1000));
        // History fetched at 09:30:05 (cached): its 09:30 bar is a partial snapshot.
        const broker = [
            { time: istMs('09:29') / 1000, open: 99, high: 100, low: 98, close: 100, volume: 10 },
            { time: istMs('09:30') / 1000, open: 100, high: 101, low: 100, close: 101, volume: 3 }
        ];
        agg.reconcileWithBroker('SBIN-EQ', 'ONE_MINUTE', broker);
        agg.seedFromHistory('SBIN-EQ', 'ONE_MINUTE', broker);
        const history = agg.getHistory('SBIN-EQ', 'ONE_MINUTE');
        expect(ohlc(history.find((c) => c.time === istMs('09:30') / 1000))).toEqual(live);
        // The older broker bar fills the gap, nothing is duplicated.
        expect(history.filter((c) => c.time === istMs('09:30') / 1000)).toHaveLength(1);
        expect(history.find((c) => c.time === istMs('09:29') / 1000)).toMatchObject({ open: 99, close: 100 });
    });

    it('seam_forming_broker_bar_is_never_appended_as_history', () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const { agg } = aggregator();
        vi.setSystemTime(istMs('09:30', 20));
        agg.seedFromHistory('SBIN-EQ', 'ONE_MINUTE', [
            { time: istMs('09:29') / 1000, open: 99, high: 100, low: 98, close: 100, volume: 10 },
            { time: istMs('09:30') / 1000, open: 100, high: 101, low: 100, close: 101, volume: 3 }
        ]);
        expect(agg.getHistory('SBIN-EQ', 'ONE_MINUTE').map((c) => c.time)).toEqual([istMs('09:29') / 1000]);
        feed(agg, 102, istMs('09:30', 25));
        expect(ohlc(agg.getActiveCandle('SBIN-EQ', 'ONE_MINUTE'))).toEqual({ time: istMs('09:30') / 1000, open: 100, high: 102, low: 100, close: 102 });
    });
});
