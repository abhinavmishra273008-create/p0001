import { describe, expect, it } from 'vitest';
import { ema, macd, rsi, sma, supertrend } from './indicators';
import { emaValues, macdValues, rsiValues, smaValues, supertrendValues } from '../../../shared/indicators/studies.js';

// The chart and the automation must compute the same numbers: the chart's series are thin
// wrappers over the shared study functions the backend evaluator uses.
const candles = Array.from({ length: 80 }, (_, i) => {
    const close = 100 + Math.sin(i / 4) * 5 + i * 0.2;
    return { time: 1_700_000_000 + i * 60, open: close - 0.5, high: close + 1, low: close - 1, close, volume: 1000 + i };
});

const defined = (points) => points.filter((p) => p.value !== undefined && p.value !== null);

describe('chart indicators match the automation', () => {
    it('SMA / EMA / RSI', () => {
        const pairs = [[sma(candles, 20), smaValues(candles, 20)], [ema(candles, 21), emaValues(candles, 21)], [rsi(candles, 14), rsiValues(candles, 14)]];
        for (const [points, values] of pairs) {
            const last = defined(points).at(-1);
            expect(last.time).toBe(candles.at(-1).time);
            expect(last.value).toBeCloseTo(values.at(-1), 8);
        }
    });

    it('MACD line and signal', () => {
        const chart = macd(candles, 12, 26, 9);
        const shared = macdValues(candles, 12, 26, 9);
        expect(defined(chart.line).at(-1).value).toBeCloseTo(shared.macd.at(-1), 8);
        expect(defined(chart.signal).at(-1).value).toBeCloseTo(shared.signal.at(-1), 8);
    });

    it('Supertrend', () => {
        const chart = supertrend(candles, 10, 3);
        const shared = supertrendValues(candles, 10, 3);
        expect(chart).toHaveLength(candles.length);
        expect(chart.at(-1)).toEqual({ time: candles.at(-1).time, value: shared.at(-1).value, trend: shared.at(-1).trend });
        expect(chart[0]).toEqual({ time: candles[0].time });
    });
});
