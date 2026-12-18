// STEP 2.6 / 2.7: one colour definition for chart, entry and exit; no repaint of closed bars.
import { describe, expect, it } from 'vitest';
import { candleDirection, isNoWickBar } from '../../shared/indicators/candleColor.js';
import { heikinAshiBars, renkoBars } from '../../shared/indicators/chartTypes.js';
import { CentralSignalManager } from '../src/accounts/signalManager.js';

const bar = (open, high, low, close, time = 60) => ({ time, open, high, low, close });

describe('candle colour (single definition)', () => {
    it('color_green_red_neutral_with_buffer', () => {
        expect(candleDirection(bar(100, 101, 99, 100.5))).toBe('green');
        expect(candleDirection(bar(100, 101, 99, 99.5))).toBe('red');
        expect(candleDirection(bar(100, 101, 99, 100))).toBe('neutral');
        // Buffer: green needs close > open + buffer, red close < open - buffer, otherwise neutral.
        expect(candleDirection(bar(100, 102, 99, 101), { buffer: 1 })).toBe('neutral');
        expect(candleDirection(bar(100, 102, 99, 101.05), { buffer: 1 })).toBe('green');
        expect(candleDirection(bar(100, 101, 98, 99), { buffer: 1 })).toBe('neutral');
        expect(candleDirection(bar(100, 101, 98, 98.95), { buffer: 1 })).toBe('red');
    });

    it('color_line_charts_compare_with_previous_close', () => {
        const prev = bar(90, 100, 90, 100);
        expect(candleDirection(bar(105, 105, 99, 101), { chartType: 'line', prevBar: prev })).toBe('green');
        expect(candleDirection(bar(95, 101, 95, 99), { chartType: 'area', prevBar: prev })).toBe('red');
        expect(candleDirection(bar(95, 101, 95, 100), { chartType: 'step', prevBar: prev })).toBe('neutral');
    });

    it('color_no_wick_both_sides_within_tolerance', () => {
        expect(isNoWickBar(bar(100, 105, 100, 105), 'green')).toBe(true);
        expect(isNoWickBar(bar(100, 105.1, 100, 105), 'green')).toBe(false);
        expect(isNoWickBar(bar(100, 105.1, 99.95, 105), 'green', 0.1)).toBe(true);
        expect(isNoWickBar(bar(105, 105, 100, 100), 'red')).toBe(true);
        expect(isNoWickBar(bar(105, 105, 99.9, 100), 'red')).toBe(false);
    });

    it('color_entry_buffer_is_strict_greater_than', () => {
        const m = new CentralSignalManager({ accountManager: { accounts: new Map() }, instrumentService: {}, getLatestTicks: () => ({}) });
        // close == open + buffer is not green; close == open - buffer is not red.
        expect(m.isBullishBar('candle', bar(100, 101, 100, 101), null, 1)).toBe(false);
        expect(m.isBearishBar('candle', bar(100, 100, 99, 99), null, 1)).toBe(false);
        expect(m.isBullishBar('candle', bar(100, 100, 100, 100), null, 0)).toBe(false);
        expect(m.isBearishBar('candle', bar(100, 100, 100, 100), null, 0)).toBe(false);
    });
});

describe('derived chart types do not repaint closed bars', () => {
    it('heikin_closed_bars_do_not_change_while_the_forming_bar_moves', () => {
        const closed = [bar(100, 102, 99, 101, 60), bar(101, 103, 100, 102, 120), bar(102, 102, 98, 99, 180)];
        const a = heikinAshiBars([...closed, bar(99, 100, 99, 100, 240)]);
        const b = heikinAshiBars([...closed, bar(99, 107, 95, 96, 240)]);
        expect(a.slice(0, 3)).toEqual(b.slice(0, 3));
    });

    it('heikin_signal_side_matches_chart_side', () => {
        const m = new CentralSignalManager({ accountManager: { accounts: new Map() }, instrumentService: {}, getLatestTicks: () => ({}) });
        const rows = [bar(100, 102, 99, 101, 60), bar(101, 103, 100, 102, 120), bar(102, 102, 98, 99, 180)];
        expect(m.toHeikinAshiSeries(rows)).toEqual(heikinAshiBars(rows));
    });

    it('renko_auto_box_does_not_repaint_when_the_forming_close_crosses_a_box_step', () => {
        // Option premium around 141: 0.1% sits on the 0.1 / 0.2 box boundary (sqrt(2) = 1.414).
        const closed = [];
        let price = 145;
        for (let i = 0; i < 40; i += 1) {
            price += (i % 5 < 3 ? -0.3 : 0.2);
            closed.push(bar(price, price + 0.2, price - 0.2, price, 60 * (i + 1)));
        }
        const formingA = bar(price, price, price, 142, 60 * 41);
        const formingB = bar(price, price, price, 140.5, 60 * 41);
        const a = renkoBars([...closed, formingA], 0);
        const b = renkoBars([...closed, formingB], 0);
        // Bricks made by closed candles are identical whatever the forming candle does.
        const closedTime = 60 * 40;
        expect(a.filter((x) => x.time <= closedTime)).toEqual(b.filter((x) => x.time <= closedTime));
    });
});
