// The incremental (last-bar) studies must give exactly the values studies.js gives, bar for
// bar, on any series: the automation trades on them while the chart draws studies.js.
import { describe, expect, it } from 'vitest';
import { createStudyStepper, studyValuesFull, STEPPER_STUDIES } from '../../shared/indicators/studySteppers.js';

/** Small seeded PRNG so a failure is reproducible. */
function rng(seed) {
    let s = seed >>> 0;
    return () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 2 ** 32;
    };
}

/** A random walk with the awkward cases: flat runs, zero-volume bars, a gap, a new IST day. */
function series(seed, n = 400) {
    const r = rng(seed);
    const out = [];
    let price = 100 + r() * 50;
    let time = Date.UTC(2026, 11, 15, 3, 45) / 1000; // 09:15 IST
    for (let i = 0; i < n; i += 1) {
        const flat = i % 97 > 80; // runs of identical bars
        const move = flat ? 0 : (r() - 0.5) * 4;
        const open = flat ? price : price + (r() - 0.5);
        const close = flat ? price : price + move;
        const high = flat ? price : Math.max(open, close) + r() * 2;
        const low = flat ? price : Math.min(open, close) - r() * 2;
        const volume = i % 53 === 7 ? 0 : Math.round(r() * 1000);
        out.push({ time, open, high, low, close, volume });
        price = close;
        time += i === 200 ? 18 * 3600 : 60; // next IST day after bar 200
    }
    return out;
}

const PARAMS = {
    sma: [{}, { period: 1 }, { period: 5, source: 'hl2' }, { period: 50, source: 'ohlc4' }, { period: 'x' }],
    ema: [{}, { period: 1 }, { period: 9, source: 'hlc3' }, { period: 50 }],
    macd: [{}, { fast: 3, slow: 10, signal: 4 }, { fast: 12, slow: 26, signal: 9, source: 'hl2' }],
    atr: [{}, { period: 1 }, { period: 7 }],
    supertrend: [{}, { atrPeriod: 3, multiplier: 1 }, { atrPeriod: 14, multiplier: 2.5 }, { atrPeriod: 1, multiplier: 0.5 }],
    hma: [{}, { period: 2 }, { period: 16, source: 'hl2' }, { period: 21 }],
    tema: [{}, { period: 1 }, { period: 20, source: 'ohlc4' }],
    obv: [{}, { signalPeriod: 5 }],
    rsi: [{}, { period: 2 }, { period: 14, source: 'hlc3' }],
    stochRsi: [{}, { rsiPeriod: 5, stochPeriod: 5, kSmoothing: 2, dSmoothing: 2 }, { rsiPeriod: 14, stochPeriod: 14, kSmoothing: 1, dSmoothing: 1, source: 'hl2' }],
    psar: [{}, { start: 0.01, increment: 0.01, maximum: 0.1 }, { start: 0.05, increment: 0.05, maximum: 0.05 }],
    bb: [{}, { period: 5, multiplier: 1 }, { period: 30, multiplier: 3 }],
    vwap: [{}],
    ichimoku: [{}, { tenkanPeriod: 3, kijunPeriod: 5, senkouPeriod: 8, displacement: 4 }, { tenkanPeriod: 9, kijunPeriod: 26, senkouPeriod: 52, displacement: 1 }],
    stoch: [{}, { kPeriod: 5, dPeriod: 2 }, { kPeriod: 1, dPeriod: 1 }]
};

/** Exact equality (Object.is per number, so 0.1+0.2 vs 0.3 differences fail). */
function same(a, b) {
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return Object.is(a, b);
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) if (!Object.is(a[k], b[k])) return false;
    return true;
}

describe('incremental studies equal studies.js bit for bit', () => {
    it('covers every incremental study', () => {
        expect(STEPPER_STUDIES.sort()).toEqual(Object.keys(PARAMS).sort());
    });

    for (const study of Object.keys(PARAMS)) {
        it(`stepper_${study}_matches_studies_js_on_every_bar`, () => {
            for (const params of PARAMS[study]) {
                for (const seed of [1, 2, 3]) {
                    const bars = series(seed);
                    const full = studyValuesFull(study, bars, params);
                    const stepper = createStudyStepper(study, params);
                    for (let i = 0; i < bars.length; i += 1) {
                        // A forming bar first (some other price), which must leave no trace...
                        stepper.peek({ ...bars[i], close: bars[i].close + 7, high: bars[i].high + 9, low: bars[i].low - 9, volume: 5 });
                        const peeked = stepper.peek(bars[i]);
                        const pushed = stepper.push(bars[i]);
                        if (!same(peeked, full[i]) || !same(pushed, full[i])) {
                            throw new Error(`${study} ${JSON.stringify(params)} seed ${seed} bar ${i}: full ${JSON.stringify(full[i])} peek ${JSON.stringify(peeked)} push ${JSON.stringify(pushed)}`);
                        }
                    }
                }
            }
        });
    }
});
