// INDICATOR_CANDLE_CONFIRM reads each indicator's state (bullish / bearish / neutral) from the
// one definition entry filters use. Every confirm indicator is checked for all three states,
// on the full recompute and on the incremental (per tick) path, which must agree.
import { describe, expect, it } from 'vitest';
import {
    CONFIRM_INDICATORS,
    evaluateIndicatorState,
    IndicatorTracker,
    indicatorReading,
    indicatorState,
    stateFromReading
} from '../src/accounts/indicatorEvaluator.js';
import { cloneDefaultIndicatorSettings } from '../../shared/indicators/defaults.js';

const settings = cloneDefaultIndicatorSettings();
const T0 = Date.UTC(2026, 11, 16, 3, 45) / 1000; // 09:15 IST

/** Accelerating trend (a straight line sits exactly on zero-lag averages like TEMA). */
const trend = (from, step, n) => Array.from({ length: n }, (_, i) => {
    const close = from + step * i + Math.sign(step) * 0.02 * i * i;
    return { time: T0 + i * 60, open: close - step / 2, high: close + 1, low: close - 1, close, volume: 100 };
});
/** A slow wave: Stochastic RSI needs swings (in a smooth trend RSI is pinned and %K = %D). */
const wave = (phase, n = 120) => Array.from({ length: n }, (_, i) => {
    const close = 100 + 10 * Math.sin((i + phase) / 6) + i * 0.01;
    return { time: T0 + i * 60, open: close, high: close + 0.5, low: close - 0.5, close, volume: 100 };
});
const flatBars = (closes) => closes.map((c, i) => ({ time: T0 + i * 60, open: c, high: c, low: c, close: c, volume: 100 }));

const UP = trend(100, 1, 120);
const DOWN = trend(400, -1, 120);
const FLAT = flatBars(Array(120).fill(128));

const bullishSeries = (ind) => (ind === 'stochRsi' ? wave(25) : UP);
const bearishSeries = (ind) => (ind === 'stochRsi' ? wave(5) : DOWN);
/**
 * Neutral: equal values. A flat market puts price exactly on every line / band / VWAP, MACD on
 * its signal, %K on %D, OBV on its signal, price inside (on) the cloud. RSI of a flat market is
 * 100, so RSI uses 7 rises and 7 falls of the same size (RSI exactly 50). Supertrend and SAR
 * are always up or down once they have a value: neutral only before that (too little history).
 */
function neutralSeries(ind) {
    if (ind === 'supertrend') return UP.slice(0, 5); // ATR(10) not ready
    if (ind === 'psar') return UP.slice(0, 1);
    if (ind === 'rsi') return flatBars(Array.from({ length: 15 }, (_, i) => 128 + (i % 2)));
    return FLAT;
}

/** Same state from the full recompute and from the incremental tracker fed bar by bar. */
function bothPaths(indicator, candles) {
    const full = indicatorState({ indicator, candles, indicatorSettings: settings });
    const tracker = new IndicatorTracker(indicator, settings);
    let incremental = 'neutral';
    // As live: each bar first forms (evaluated while it is the last bar), then closes.
    for (let n = 1; n <= candles.length; n += 1) incremental = tracker.evaluate(candles.slice(0, n), 0).state;
    return { full, incremental };
}

describe('confirm indicator states', () => {
    it('confirm_indicators_are_the_directional_filters_only', () => {
        expect(CONFIRM_INDICATORS).toHaveLength(14);
        expect(CONFIRM_INDICATORS).not.toContain('atr');
        expect(CONFIRM_INDICATORS).not.toContain('volume');
    });

    it.each(CONFIRM_INDICATORS)('state_%s_bullish_bearish_neutral', (indicator) => {
        expect(bothPaths(indicator, bullishSeries(indicator))).toEqual({ full: 'bullish', incremental: 'bullish' });
        expect(bothPaths(indicator, bearishSeries(indicator))).toEqual({ full: 'bearish', incremental: 'bearish' });
        expect(bothPaths(indicator, neutralSeries(indicator))).toEqual({ full: 'neutral', incremental: 'neutral' });
    });

    it.each(CONFIRM_INDICATORS)('state_%s_matches_the_entry_filter_definition', (indicator) => {
        // Entry filters and the confirm mode share one definition: same answer on the same bars.
        for (const candles of [bullishSeries(indicator), bearishSeries(indicator), neutralSeries(indicator)]) {
            const state = indicatorState({ indicator, candles, indicatorSettings: settings });
            expect(evaluateIndicatorState({ indicator, candles, indicatorSettings: settings, direction: 'BULLISH' })).toBe(state === 'bullish');
            expect(evaluateIndicatorState({ indicator, candles, indicatorSettings: settings, direction: 'BEARISH' })).toBe(state === 'bearish');
        }
    });

    it('state_equal_values_and_missing_values_are_neutral', () => {
        expect(stateFromReading({ kind: 'level', value: 50, ref: 50 })).toBe('neutral');
        expect(stateFromReading({ kind: 'level', value: 50.0001, ref: 50 })).toBe('bullish');
        expect(stateFromReading({ kind: 'level', value: 49.9999, ref: 50 })).toBe('bearish');
        expect(stateFromReading({ kind: 'level', value: null, ref: 50 })).toBe('neutral');
        expect(stateFromReading({ kind: 'trend', trend: null })).toBe('neutral');
        expect(stateFromReading({ kind: 'cloud', close: 101, cloud: { top: 102, bottom: 100 } })).toBe('neutral'); // inside
        expect(stateFromReading({ kind: 'cloud', close: 102, cloud: { top: 102, bottom: 100 } })).toBe('neutral'); // on the edge
        expect(stateFromReading({ kind: 'cloud', close: 100, cloud: null })).toBe('neutral');
        expect(stateFromReading(null)).toBe('neutral');
    });
});

describe('incremental tracker', () => {
    it('tracker_steps_only_the_forming_bar_and_rebuilds_when_history_changes', () => {
        const tracker = new IndicatorTracker('supertrend', settings);
        const bars = UP.slice(0, 60);
        expect(tracker.evaluate(bars, 0).rebuilt).toBe(true); // first look: built from the series
        // Ticks on the same forming bar: no rebuild, the closed bars are not touched.
        const forming = { ...bars[59] };
        for (const close of [bars[59].close - 3, bars[59].close + 2, bars[59].close - 20]) {
            const series = [...bars.slice(0, 59), { ...forming, close, low: Math.min(forming.low, close), high: Math.max(forming.high, close) }];
            const res = tracker.evaluate(series, 0);
            expect(res.rebuilt).toBe(false);
            expect(res).toMatchObject(indicatorReading({ indicator: 'supertrend', candles: series, indicatorSettings: settings }));
        }
        // The bar closed and a new one forms: one step, no rebuild.
        expect(tracker.evaluate(UP.slice(0, 61), 0).rebuilt).toBe(false);
        expect(tracker.count).toBe(60);
        // History replaced (the candle builder's revision changed): rebuilt, still exact.
        expect(tracker.evaluate(UP.slice(0, 61), 1).rebuilt).toBe(true);
        // The last closed bar it holds differs from the series (e.g. another series): rebuilt.
        const edited = UP.slice(0, 61).map((b, i) => (i === 59 ? { ...b, close: b.close - 50, low: b.low - 50 } : b));
        const res = tracker.evaluate(edited, 1);
        expect(res.rebuilt).toBe(true);
        expect(res).toMatchObject(indicatorReading({ indicator: 'supertrend', candles: edited, indicatorSettings: settings }));
    });
});
