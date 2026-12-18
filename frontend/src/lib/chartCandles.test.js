// The chart must show the closed candles the automation judged, coloured by the same rule.
import { describe, expect, it } from 'vitest';
import { applyClosedCandle, heikinAshi, mergeLiveCandle } from './indicators';
import { heikinAshiBars } from '../../../shared/indicators/chartTypes.js';
import { candleColor, CANDLE_COLORS } from '../../../shared/indicators/candleColor.js';

const T = 1_797_400_000 - (1_797_400_000 % 60);

describe('closed candles on the chart', () => {
    it('chart_closed_candle_replaces_the_browser_bar_exactly', () => {
        // The browser built this minute from throttled ticks: it missed the first tick (open 100)
        // and saw a late tick (high 101.5) the server dropped.
        const browser = [{ time: T, open: 100.2, high: 101.5, low: 99.8, close: 100.6, volume: 10, status: 'tick' }];
        const server = { time: T, open: 100, high: 101, low: 99.8, close: 100.6, volume: 40, status: 'finalized' };
        const { rows, mismatch } = applyClosedCandle(browser, server);
        expect(rows[rows.length - 1]).toMatchObject({ open: 100, high: 101, low: 99.8, close: 100.6, volume: 40 });
        expect(mismatch.fields).toEqual(['open', 'high']);
        // The old max/min merge kept the browser's open and high.
        const old = mergeLiveCandle(browser, server, 60);
        expect(old[old.length - 1].open).not.toBe(100);
    });

    it('chart_closed_candle_is_appended_when_the_chart_had_no_bar', () => {
        const { rows, mismatch } = applyClosedCandle([], { time: T, open: 1, high: 2, low: 1, close: 2, volume: 0 });
        expect(rows).toHaveLength(1);
        expect(mismatch).toBeNull();
    });

    it('chart_doji_is_drawn_neutral_not_green', () => {
        expect(candleColor({ open: 100, close: 100 })).toBe(CANDLE_COLORS.neutral);
        expect(candleColor({ open: 100, close: 100.05 })).toBe(CANDLE_COLORS.green);
        expect(candleColor({ open: 100, close: 99.95 })).toBe(CANDLE_COLORS.red);
    });

    it('chart_heikin_ashi_is_the_shared_implementation', () => {
        const rows = Array.from({ length: 30 }, (_, i) => ({ time: T + i * 60, open: 100 + i, high: 102 + i, low: 99 + i, close: 101 + (i % 3), volume: i }));
        expect(heikinAshi(rows)).toEqual(heikinAshiBars(rows));
    });
});
