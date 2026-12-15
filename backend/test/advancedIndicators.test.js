import { describe, expect, it } from 'vitest';
import { hmaValues, obvValues, psarValues, rsiValues, stochRsiValues, temaValues } from '../../shared/indicators/studies.js';
import { evaluateIndicatorCondition } from '../src/accounts/indicatorEvaluator.js';
import { sanitizeIndicatorSettings } from '../../shared/indicators/defaults.js';

const bar = (close, i, extra = {}) => ({ time: i * 60, open: close, high: close + 1, low: close - 1, close, volume: 100, ...extra });
const series = (closes) => closes.map((c, i) => bar(c, i));

describe('Hull MA / Triple EMA', () => {
    it('track a straight-line trend with no lag', () => {
        const candles = series(Array.from({ length: 80 }, (_, i) => 100 + i));
        const hma = hmaValues(candles, 9);
        const tema = temaValues(candles, 9);
        expect(hma[79]).toBeCloseTo(179, 6);
        expect(tema[79]).toBeCloseTo(179, 6);
        expect(hma[0]).toBeNull();
    });

    it('fires price-cross signals on the bar that crosses', () => {
        const candles = series([...Array(40).fill(100), 110]);
        expect(evaluateIndicatorCondition({ condition: 'HMA_CROSS_UP', candles, indicatorSettings: { hma: { period: 9 } } })).toBe(true);
        expect(evaluateIndicatorCondition({ condition: 'TEMA_CROSS_UP', candles, indicatorSettings: { tema: { period: 9 } } })).toBe(true);
        const down = series([...Array(40).fill(100), 90]);
        expect(evaluateIndicatorCondition({ condition: 'HMA_CROSS_DOWN', candles: down, indicatorSettings: { hma: { period: 9 } } })).toBe(true);
        expect(evaluateIndicatorCondition({ condition: 'HMA_CROSS_UP', candles: down, indicatorSettings: { hma: { period: 9 } } })).toBe(false);
    });
});

describe('Parabolic SAR', () => {
    it('sits below price in an uptrend and flips above when price breaks it', () => {
        const up = Array.from({ length: 20 }, (_, i) => 100 + i * 2);
        const candles = series([...up, 120]);
        const sar = psarValues(candles, 0.02, 0.02, 0.2);
        expect(sar[19].trend).toBe(1);
        expect(sar[19].value).toBeLessThan(candles[19].low);
        expect(sar[20].trend).toBe(-1);
        expect(evaluateIndicatorCondition({ condition: 'PSAR_SELL', candles, indicatorSettings: {} })).toBe(true);
        expect(evaluateIndicatorCondition({ condition: 'PSAR_BUY', candles, indicatorSettings: {} })).toBe(false);
    });
});

describe('Stochastic RSI', () => {
    it('stays within 0-100 and %D is the moving average of %K', () => {
        const closes = Array.from({ length: 120 }, (_, i) => 100 + Math.sin(i / 4) * 10 + (i % 3));
        const candles = series(closes);
        const { k, d } = stochRsiValues(candles, { rsiPeriod: 14, stochPeriod: 14, kSmoothing: 3, dSmoothing: 3 });
        const ks = k.filter((v) => v != null);
        expect(ks.length).toBeGreaterThan(50);
        expect(Math.min(...ks)).toBeGreaterThanOrEqual(0);
        expect(Math.max(...ks)).toBeLessThanOrEqual(100);
        expect(d[119]).toBeCloseTo((k[117] + k[118] + k[119]) / 3, 9);
        expect(rsiValues(candles, 14)[119]).toBeGreaterThan(0);
    });
});

describe('On Balance Volume', () => {
    it('adds volume on up closes, subtracts on down closes, and signals a cross', () => {
        const candles = series([100, 101, 100, 100, 102]);
        expect(obvValues(candles, 2).obv).toEqual([0, 100, 0, 0, 100]);
        const flatThenUp = series([...Array(30).fill(100).map((c, i) => c + (i % 2 ? 0.5 : 0)), 105]);
        const { obv, signal } = obvValues(flatThenUp, 20);
        expect(obv[30]).toBeGreaterThan(signal[30]);
    });
});

describe('Bollinger / VWAP / Ichimoku / Stochastic signals', () => {
    const flat = (n, value = 100) => Array.from({ length: n }, (_, i) => ({
        time: 1700000000 + i * 60, open: value, high: value + (i % 2 ? 0.5 : 0.3), low: value - (i % 2 ? 0.5 : 0.3), close: value + (i % 2 ? 0.1 : -0.1), volume: 100
    }));
    const withLast = (rows, close) => {
        const last = rows[rows.length - 1];
        return [...rows.slice(0, -1), { ...last, close, high: Math.max(last.high, close), low: Math.min(last.low, close) }];
    };

    it('breakouts above the upper band and below the lower band', () => {
        const up = withLast(flat(40), 110);
        const down = withLast(flat(40), 90);
        expect(evaluateIndicatorCondition({ condition: 'BB_UPPER_BREAKOUT', candles: up })).toBe(true);
        expect(evaluateIndicatorCondition({ condition: 'BB_MIDDLE_CROSS_UP', candles: up })).toBe(true);
        expect(evaluateIndicatorCondition({ condition: 'BB_LOWER_BREAKDOWN', candles: down })).toBe(true);
        expect(evaluateIndicatorCondition({ condition: 'BB_UPPER_BREAKOUT', candles: down })).toBe(false);
    });

    it('VWAP cross on a jump', () => {
        expect(evaluateIndicatorCondition({ condition: 'VWAP_CROSS_UP', candles: withLast(flat(30), 105) })).toBe(true);
        expect(evaluateIndicatorCondition({ condition: 'VWAP_CROSS_DOWN', candles: withLast(flat(31), 95) })).toBe(true);
    });

    it('Ichimoku cloud breakout and Stochastic crosses', () => {
        const up = withLast(flat(100), 120);
        expect(evaluateIndicatorCondition({ condition: 'ICHIMOKU_CLOUD_BREAKOUT', candles: up })).toBe(true);
        expect(evaluateIndicatorCondition({ condition: 'ICHIMOKU_CLOUD_BREAKDOWN', candles: withLast(flat(101), 80) })).toBe(true);
        expect(evaluateIndicatorCondition({ condition: 'STOCH_K_CROSS_UP', candles: up })).toBe(true);
        expect(evaluateIndicatorCondition({ condition: 'STOCH_K_CROSS_DOWN', candles: withLast(flat(101), 80) })).toBe(true);
    });
});

describe('settings', () => {
    it('fills defaults for the new indicators and rejects bad values', () => {
        const { settings, warnings } = sanitizeIndicatorSettings({
            hma: { period: 1 },
            psar: { start: 0.02, increment: 0.02, maximum: 0.01 },
            stochRsi: { kSmoothing: 0, overbought: 85 }
        });
        expect(settings.hma.period).toBe(9);
        expect(settings.tema.period).toBe(9);
        expect(settings.obv.signalPeriod).toBe(20);
        expect(settings.psar.maximum).toBe(0.02);
        expect(settings.stochRsi.kSmoothing).toBe(3);
        expect(settings.stochRsi.overbought).toBe(85);
        expect(settings.rsi.period).toBe(14);
        expect(warnings.length).toBeGreaterThanOrEqual(3);
    });
});
