// Last-bar (incremental) versions of the studies in studies.js.
//
// The array functions in studies.js recompute every bar on every call. A live rule only
// needs the newest bar, and every bar before it is already closed, so a stepper keeps the
// state after the closed bars: push(bar) adds a closed bar, peek(bar) returns the value for
// a bar that is still forming without changing the state. One tick then costs one step,
// not a pass over 200+ bars.
//
// Each step does the same arithmetic in the same order as its array function, so a value
// here is bit-for-bit the value studies.js gives at that bar (test/studySteppers.test.js
// checks every study against studies.js). Change a study in studies.js -> change it here.
//
// Steppers copy the numbers they need from a bar: they never keep a bar object, which the
// candle builder may change later.
import {
    atrValues,
    bollingerValues,
    emaValues,
    hmaValues,
    ichimokuValues,
    istDayKey,
    macdValues,
    obvValues,
    psarValues,
    rsiValues,
    smaValues,
    sourceValue,
    stochasticValues,
    stochRsiValues,
    supertrendValues,
    temaValues,
    toLength,
    toNumber,
    vwapValues
} from './studies.js';

/** A copy of `win` with `value` appended, keeping the newest `max` entries. */
function pushWindow(win, value, max) {
    const out = win.length >= max ? win.slice(win.length - max + 1) : win.slice();
    out.push(value);
    return out;
}

// ---------------------------------------------------------------- value-array steps

/** smaOfValues: a fresh window sum each bar; a missing value restarts the run. */
function smaOfValuesStart(period) {
    return { length: toLength(period, 3), run: 0, win: [] };
}
function smaOfValuesStep(s, v) {
    if (v == null || !Number.isFinite(v)) return [null, { length: s.length, run: 0, win: [] }];
    const run = s.run + 1;
    const win = pushWindow(s.win, v, s.length);
    const next = { length: s.length, run, win };
    if (run < s.length) return [null, next];
    let sum = 0;
    for (let j = 0; j < win.length; j += 1) sum += win[j];
    return [sum / s.length, next];
}

/** emaOfValues: seeded with the SMA of the first `period` values; missing values are skipped. */
function emaStart(period) {
    const length = toLength(period, 9);
    return { length, k: 2 / (length + 1), prev: null, seed: [] };
}
function emaStep(s, v) {
    if (v == null || !Number.isFinite(v)) return [null, s];
    if (s.prev == null) {
        const seed = s.seed.concat([v]);
        if (seed.length === s.length) {
            const prev = seed.reduce((a, b) => a + b, 0) / s.length;
            return [prev, { ...s, prev, seed: [] }];
        }
        return [null, { ...s, seed }];
    }
    const prev = (v * s.k) + (s.prev * (1 - s.k));
    return [prev, { ...s, prev }];
}

/** wmaOfValues: newest value weighs the most; any missing value in the window gives none. */
function wmaStart(period) {
    const length = toLength(period, 9);
    return { length, denom: (length * (length + 1)) / 2, n: 0, win: [] };
}
function wmaStep(s, v) {
    const win = pushWindow(s.win, v, s.length);
    const next = { ...s, n: s.n + 1, win };
    if (next.n < s.length) return [null, next];
    let sum = 0;
    for (let j = 0; j < s.length; j += 1) {
        const x = win[win.length - 1 - j];
        if (x == null || !Number.isFinite(x)) return [null, next];
        sum += x * (s.length - j);
    }
    return [sum / s.denom, next];
}

/** atrValues: Wilder ATR seeded with the mean true range of the first `period` bars. */
function atrStart(period) {
    return { length: toLength(period, 14, 1), i: 0, prevClose: null, seed: [], prev: null };
}
function atrStep(s, bar) {
    const tr = s.i === 0
        ? bar.high - bar.low
        : Math.max(bar.high - bar.low, Math.abs(bar.high - s.prevClose), Math.abs(bar.low - s.prevClose));
    const base = { ...s, i: s.i + 1, prevClose: bar.close };
    if (s.prev == null) {
        const seed = s.seed.concat([tr]);
        if (seed.length === s.length) {
            const prev = seed.reduce((a, b) => a + b, 0) / s.length;
            return [prev, { ...base, seed: [], prev }];
        }
        return [null, { ...base, seed }];
    }
    const prev = ((s.prev * (s.length - 1)) + tr) / s.length;
    return [prev, { ...base, prev }];
}

/** rsiValues: Wilder RSI. */
function rsiStart(period, source) {
    return { length: toLength(period, 14, 1), source, i: 0, last: null, gain: 0, loss: 0, avgGain: null, avgLoss: null };
}
function rsiStep(s, bar) {
    const v = sourceValue(bar, s.source);
    const i = s.i;
    if (i === 0) return [null, { ...s, i: 1, last: v }];
    const diff = v - s.last;
    if (i <= s.length) {
        let { gain, loss } = s;
        if (diff >= 0) gain += diff;
        else loss -= diff;
        if (i < s.length) return [null, { ...s, i: i + 1, last: v, gain, loss }];
        const avgGain = gain / s.length;
        const avgLoss = loss / s.length;
        const value = avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss));
        return [value, { ...s, i: i + 1, last: v, gain, loss, avgGain, avgLoss }];
    }
    const avgGain = ((s.avgGain * (s.length - 1)) + (diff > 0 ? diff : 0)) / s.length;
    const avgLoss = ((s.avgLoss * (s.length - 1)) + (diff < 0 ? -diff : 0)) / s.length;
    const value = avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss));
    return [value, { ...s, i: i + 1, last: v, avgGain, avgLoss }];
}

// ---------------------------------------------------------------- studies (same names / params as studies.js)

const STUDIES = {
    sma: {
        // smaValues keeps a running sum: same additions and subtractions, same order.
        start: ({ period = 20, source = 'close' } = {}) => ({ length: toLength(period, 20, 1), source, i: 0, sum: 0, win: [] }),
        step(s, bar) {
            const v = sourceValue(bar, s.source);
            let sum = s.sum;
            sum += v;
            if (s.i >= s.length) sum -= s.win[0];
            const win = pushWindow(s.win, v, s.length);
            return [s.i >= s.length - 1 ? sum / s.length : null, { ...s, i: s.i + 1, sum, win }];
        },
        compute: ({ period = 20, source = 'close' } = {}, candles) => smaValues(candles, period, source)
    },
    ema: {
        start: ({ period = 21, source = 'close' } = {}) => ({ source, ema: emaStart(toLength(period, 21, 1)) }),
        step(s, bar) {
            const [value, ema] = emaStep(s.ema, sourceValue(bar, s.source));
            return [value, { ...s, ema }];
        },
        compute: ({ period = 21, source = 'close' } = {}, candles) => emaValues(candles, period, source)
    },
    macd: {
        start: ({ fast = 12, slow = 26, signal = 9, source = 'close' } = {}) => ({
            source,
            fast: emaStart(toLength(toLength(fast, 12, 1), 21, 1)),
            slow: emaStart(toLength(toLength(slow, 26, 1), 21, 1)),
            signal: emaStart(toLength(signal, 9, 1))
        }),
        step(s, bar) {
            const v = sourceValue(bar, s.source);
            const [f, fast] = emaStep(s.fast, v);
            const [sl, slow] = emaStep(s.slow, v);
            const macd = f != null && sl != null ? f - sl : null;
            const [sig, signal] = emaStep(s.signal, macd);
            return [{ macd, signal: sig }, { ...s, fast, slow, signal }];
        },
        compute: ({ fast = 12, slow = 26, signal = 9, source = 'close' } = {}, candles) => macdValues(candles, fast, slow, signal, source),
        pick: (r, i) => ({ macd: r.macd[i], signal: r.signal[i] })
    },
    atr: {
        start: ({ period = 14 } = {}) => atrStart(period),
        step: atrStep,
        compute: ({ period = 14 } = {}, candles) => atrValues(candles, period)
    },
    supertrend: {
        start: ({ atrPeriod = 10, multiplier = 3 } = {}) => ({
            atr: atrStart(toLength(atrPeriod, 10, 1)),
            mult: toNumber(multiplier, 3),
            prevUpper: 0,
            prevLower: 0,
            prevTrend: 1,
            started: false,
            lastClose: null
        }),
        step(s, bar) {
            const [atr, atrState] = atrStep(s.atr, bar);
            if (atr == null) return [null, { ...s, atr: atrState, lastClose: bar.close }];
            const mid = (bar.high + bar.low) / 2;
            const basicUpper = mid + (s.mult * atr);
            const basicLower = mid - (s.mult * atr);
            let finalUpper = basicUpper;
            let finalLower = basicLower;
            if (s.started) {
                const prevClose = s.lastClose;
                finalUpper = basicUpper < s.prevUpper || prevClose > s.prevUpper ? basicUpper : s.prevUpper;
                finalLower = basicLower > s.prevLower || prevClose < s.prevLower ? basicLower : s.prevLower;
            }
            let trend = s.prevTrend;
            if (s.started && s.prevTrend === 1 && bar.close < finalLower) trend = -1;
            else if (s.started && s.prevTrend === -1 && bar.close > finalUpper) trend = 1;
            return [
                { value: trend === 1 ? finalLower : finalUpper, trend },
                { ...s, atr: atrState, prevUpper: finalUpper, prevLower: finalLower, prevTrend: trend, started: true, lastClose: bar.close }
            ];
        },
        compute: ({ atrPeriod = 10, multiplier = 3 } = {}, candles) => supertrendValues(candles, atrPeriod, multiplier)
    },
    hma: {
        start: ({ period = 9, source = 'close' } = {}) => {
            const length = toLength(period, 9, 1);
            return {
                source,
                half: wmaStart(Math.max(1, Math.floor(length / 2))),
                full: wmaStart(length),
                out: wmaStart(Math.max(1, Math.round(Math.sqrt(length))))
            };
        },
        step(s, bar) {
            const v = sourceValue(bar, s.source);
            const [h, half] = wmaStep(s.half, v);
            const [f, full] = wmaStep(s.full, v);
            const diff = h != null && f != null ? (2 * h) - f : null;
            const [value, out] = wmaStep(s.out, diff);
            return [value, { ...s, half, full, out }];
        },
        compute: ({ period = 9, source = 'close' } = {}, candles) => hmaValues(candles, period, source)
    },
    tema: {
        start: ({ period = 9, source = 'close' } = {}) => {
            const length = toLength(period, 9, 1);
            return { source, e1: emaStart(length), e2: emaStart(length), e3: emaStart(length) };
        },
        step(s, bar) {
            const [a, e1] = emaStep(s.e1, sourceValue(bar, s.source));
            const [b, e2] = emaStep(s.e2, a);
            const [c, e3] = emaStep(s.e3, b);
            const value = a != null && b != null && c != null ? (3 * a) - (3 * b) + c : null;
            return [value, { ...s, e1, e2, e3 }];
        },
        compute: ({ period = 9, source = 'close' } = {}, candles) => temaValues(candles, period, source)
    },
    obv: {
        start: ({ signalPeriod = 20 } = {}) => ({ i: 0, value: 0, lastClose: null, signal: emaStart(toLength(signalPeriod, 20, 1)) }),
        step(s, bar) {
            let value = s.value;
            if (s.i > 0) {
                const volume = Number(bar.volume) || 0;
                if (bar.close > s.lastClose) value += volume;
                else if (bar.close < s.lastClose) value -= volume;
            }
            const [sig, signal] = emaStep(s.signal, value);
            return [{ obv: value, signal: sig }, { i: s.i + 1, value, lastClose: bar.close, signal }];
        },
        compute: ({ signalPeriod = 20 } = {}, candles) => obvValues(candles, signalPeriod),
        pick: (r, i) => ({ obv: r.obv[i], signal: r.signal[i] })
    },
    rsi: {
        start: ({ period = 14, source = 'close' } = {}) => rsiStart(period, source),
        step: rsiStep,
        compute: ({ period = 14, source = 'close' } = {}, candles) => rsiValues(candles, period, source)
    },
    stochRsi: {
        start: ({ rsiPeriod = 14, stochPeriod = 14, kSmoothing = 3, dSmoothing = 3, source = 'close' } = {}) => ({
            rsi: rsiStart(rsiPeriod, source),
            window: toLength(stochPeriod, 14, 1),
            i: 0,
            rwin: [],
            prevRaw: null,
            k: smaOfValuesStart(toLength(kSmoothing, 3, 1)),
            d: smaOfValuesStart(toLength(dSmoothing, 3, 1))
        }),
        step(s, bar) {
            const [r, rsi] = rsiStep(s.rsi, bar);
            const rwin = pushWindow(s.rwin, r, s.window);
            let raw = null;
            if (s.i >= s.window - 1) {
                let lo = Infinity;
                let hi = -Infinity;
                let ok = true;
                for (let j = 0; j < rwin.length; j += 1) {
                    if (rwin[j] == null) {
                        ok = false;
                        break;
                    }
                    lo = Math.min(lo, rwin[j]);
                    hi = Math.max(hi, rwin[j]);
                }
                if (ok) raw = hi === lo ? (s.prevRaw ?? 50) : ((r - lo) / (hi - lo)) * 100;
            }
            const [k, kState] = smaOfValuesStep(s.k, raw);
            const [d, dState] = smaOfValuesStep(s.d, k);
            return [{ k, d }, { ...s, rsi, i: s.i + 1, rwin, prevRaw: raw, k: kState, d: dState }];
        },
        compute: (params = {}, candles) => stochRsiValues(candles, params),
        pick: (r, i) => ({ k: r.k[i], d: r.d[i] })
    },
    psar: {
        start: ({ start = 0.02, increment = 0.02, maximum = 0.2 } = {}) => {
            const afStart = toNumber(start, 0.02);
            return {
                afStart,
                afStep: toNumber(increment, 0.02),
                afMax: Math.max(afStart, toNumber(maximum, 0.2)),
                i: 0, b1: null, b2: null, trend: null, sar: null, ep: null, af: null
            };
        },
        step(s, bar) {
            const b = { high: bar.high, low: bar.low, close: bar.close };
            if (s.i === 0) return [null, { ...s, i: 1, b1: b }];
            if (s.i === 1) {
                const c0 = s.b1;
                const trend = b.close >= c0.close ? 1 : -1;
                const sar = trend === 1 ? Math.min(c0.low, b.low) : Math.max(c0.high, b.high);
                const ep = trend === 1 ? Math.max(c0.high, b.high) : Math.min(c0.low, b.low);
                return [{ value: sar, trend }, { ...s, i: 2, b2: c0, b1: b, trend, sar, ep, af: s.afStart }];
            }
            let { trend, ep, af } = s;
            let next = s.sar + (af * (ep - s.sar));
            if (trend === 1) {
                next = Math.min(next, s.b1.low, s.b2.low);
                if (b.low < next) {
                    trend = -1;
                    next = ep;
                    ep = b.low;
                    af = s.afStart;
                } else if (b.high > ep) {
                    ep = b.high;
                    af = Math.min(af + s.afStep, s.afMax);
                }
            } else {
                next = Math.max(next, s.b1.high, s.b2.high);
                if (b.high > next) {
                    trend = 1;
                    next = ep;
                    ep = b.high;
                    af = s.afStart;
                } else if (b.low < ep) {
                    ep = b.low;
                    af = Math.min(af + s.afStep, s.afMax);
                }
            }
            return [{ value: next, trend }, { ...s, i: s.i + 1, b2: s.b1, b1: b, trend, sar: next, ep, af }];
        },
        compute: ({ start = 0.02, increment = 0.02, maximum = 0.2 } = {}, candles) => psarValues(candles, start, increment, maximum)
    },
    bb: {
        start: ({ period = 20, multiplier = 2 } = {}) => ({ length: toLength(period, 20, 1), mult: toNumber(multiplier, 2), n: 0, win: [] }),
        step(s, bar) {
            const win = pushWindow(s.win, bar.close, s.length);
            const next = { ...s, n: s.n + 1, win };
            if (next.n < s.length) return [{ upper: null, middle: null, lower: null }, next];
            let sum = 0;
            for (let j = 0; j < win.length; j += 1) sum += win[j];
            const mean = sum / s.length;
            let variance = 0;
            for (let j = 0; j < win.length; j += 1) variance += (win[j] - mean) ** 2;
            const deviation = Math.sqrt(variance / s.length);
            return [{ upper: mean + (s.mult * deviation), middle: mean, lower: mean - (s.mult * deviation) }, next];
        },
        compute: ({ period = 20, multiplier = 2 } = {}, candles) => bollingerValues(candles, period, multiplier),
        pick: (r, i) => ({ upper: r.upper[i], middle: r.middle[i], lower: r.lower[i] })
    },
    vwap: {
        start: () => ({ day: null, cumPv: 0, cumVolume: 0 }),
        step(s, bar) {
            const key = istDayKey(bar.time);
            let { day, cumPv, cumVolume } = s;
            if (key !== day) {
                day = key;
                cumPv = 0;
                cumVolume = 0;
            }
            if (!(bar.volume > 0)) return [null, { day, cumPv, cumVolume }];
            cumPv += ((bar.high + bar.low + bar.close) / 3) * bar.volume;
            cumVolume += bar.volume;
            return [cumPv / cumVolume, { day, cumPv, cumVolume }];
        },
        compute: (_params, candles) => vwapValues(candles)
    },
    ichimoku: {
        start: ({ tenkanPeriod = 9, kijunPeriod = 26, senkouPeriod = 52, displacement = 26 } = {}) => {
            const tl = toLength(tenkanPeriod, 9, 1);
            const kl = toLength(kijunPeriod, 9, 1);
            const sl = toLength(senkouPeriod, 9, 1);
            return { tl, kl, sl, shift: toLength(displacement, 26, 1), maxLen: Math.max(tl, kl, sl), n: 0, hl: [], mids: [] };
        },
        step(s, bar) {
            const hl = pushWindow(s.hl, { high: bar.high, low: bar.low }, s.maxLen);
            const i = s.n;
            const midpoint = (length) => {
                if (i < length - 1) return null;
                let highest = -Infinity;
                let lowest = Infinity;
                for (let j = hl.length - length; j < hl.length; j += 1) {
                    highest = Math.max(highest, hl[j].high);
                    lowest = Math.min(lowest, hl[j].low);
                }
                return (highest + lowest) / 2;
            };
            const tenkan = midpoint(s.tl);
            const kijun = midpoint(s.kl);
            const spanB = midpoint(s.sl);
            // The cloud over this bar was computed `shift` bars earlier (always a closed bar).
            let cloudA = null;
            let cloudB = null;
            if (i >= s.shift) {
                const m = s.mids[0];
                if (m.tenkan != null && m.kijun != null) cloudA = (m.tenkan + m.kijun) / 2;
                cloudB = m.spanB;
            }
            const mids = pushWindow(s.mids, { tenkan, kijun, spanB }, s.shift);
            return [{ tenkan, kijun, cloudA, cloudB }, { ...s, n: i + 1, hl, mids }];
        },
        compute: ({ tenkanPeriod = 9, kijunPeriod = 26, senkouPeriod = 52, displacement = 26 } = {}, candles) => (
            ichimokuValues(candles, tenkanPeriod, kijunPeriod, senkouPeriod, displacement)
        ),
        pick: (r, i) => ({ tenkan: r.tenkan[i], kijun: r.kijun[i], cloudA: r.cloudA[i], cloudB: r.cloudB[i] })
    },
    stoch: {
        start: ({ kPeriod = 14, dPeriod = 3 } = {}) => ({ length: toLength(kPeriod, 14, 1), n: 0, hl: [], d: smaOfValuesStart(toLength(dPeriod, 3, 1)) }),
        step(s, bar) {
            const hl = pushWindow(s.hl, { high: bar.high, low: bar.low }, s.length);
            const i = s.n;
            let k = null;
            if (i >= s.length - 1) {
                let highest = -Infinity;
                let lowest = Infinity;
                for (let j = 0; j < hl.length; j += 1) {
                    highest = Math.max(highest, hl[j].high);
                    lowest = Math.min(lowest, hl[j].low);
                }
                const range = highest - lowest;
                k = range === 0 ? 50 : ((bar.close - lowest) / range) * 100;
            }
            const [d, dState] = smaOfValuesStep(s.d, k);
            return [{ k, d }, { ...s, n: i + 1, hl, d: dState }];
        },
        compute: ({ kPeriod = 14, dPeriod = 3 } = {}, candles) => stochasticValues(candles, kPeriod, dPeriod),
        pick: (r, i) => ({ k: r.k[i], d: r.d[i] })
    }
};

export const STEPPER_STUDIES = Object.keys(STUDIES);

/**
 * Incremental study. push(bar) adds a closed bar and returns its value; peek(bar) returns
 * the value a still-forming bar would have, leaving the state as it was.
 */
export function createStudyStepper(study, params = {}) {
    const def = STUDIES[study];
    if (!def) throw new Error(`No incremental version of study '${study}'`);
    let state = def.start(params);
    let count = 0;
    return {
        study,
        get count() { return count; },
        push(bar) {
            const [value, next] = def.step(state, bar);
            state = next;
            count += 1;
            return value;
        },
        peek(bar) {
            return def.step(state, bar)[0];
        }
    };
}

const pickAt = (def) => def.pick || ((r, i) => r[i]);

/** The same study from studies.js (full recompute), one value per bar in the stepper's shape. */
export function studyValuesFull(study, candles, params = {}) {
    const def = STUDIES[study];
    if (!def) throw new Error(`Unknown study '${study}'`);
    const raw = def.compute(params, candles);
    const pick = pickAt(def);
    return candles.map((_, i) => pick(raw, i));
}

/** The study's value at one bar (default: the last) from a full recompute with studies.js. */
export function studyValueAt(study, candles, params = {}, index = candles.length - 1) {
    const def = STUDIES[study];
    if (!def) throw new Error(`Unknown study '${study}'`);
    return pickAt(def)(def.compute(params, candles), index);
}
