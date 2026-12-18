// Indicator math shared by the chart (frontend) and the automation (backend), so
// what you see on the chart is exactly what the automation trades on.
// Every function takes ascending candles { open, high, low, close, volume } and returns
// an array aligned with them (null where the indicator has no value yet).

export function sourceValue(candle, source = 'close') {
    const open = Number(candle?.open || 0);
    const high = Number(candle?.high || 0);
    const low = Number(candle?.low || 0);
    const close = Number(candle?.close || 0);
    if (source === 'open') return open;
    if (source === 'high') return high;
    if (source === 'low') return low;
    if (source === 'hl2') return (high + low) / 2;
    if (source === 'hlc3') return (high + low + close) / 3;
    if (source === 'ohlc4') return (open + high + low + close) / 4;
    return close;
}

export function toLength(period, fallback, min = 1) {
    const value = Math.round(Number(period));
    if (!Number.isFinite(value)) return fallback;
    return Math.min(400, Math.max(min, value));
}

export function toNumber(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Simple moving average of a value array; null until `period` consecutive values exist. */
export function smaOfValues(values, period) {
    const length = toLength(period, 3);
    const out = new Array(values.length).fill(null);
    let run = 0;
    for (let i = 0; i < values.length; i += 1) {
        const v = values[i];
        if (v == null || !Number.isFinite(v)) {
            run = 0;
            continue;
        }
        run += 1;
        if (run < length) continue;
        // Sum the window fresh each bar: no running-sum drift (keeps 0-100 oscillators in range).
        let sum = 0;
        for (let j = i - length + 1; j <= i; j += 1) sum += values[j];
        out[i] = sum / length;
    }
    return out;
}

/** EMA of a value array, seeded with the SMA of the first `period` values. */
export function emaOfValues(values, period) {
    const length = toLength(period, 9);
    const out = new Array(values.length).fill(null);
    const k = 2 / (length + 1);
    let prev = null;
    let seed = [];
    for (let i = 0; i < values.length; i += 1) {
        const v = values[i];
        if (v == null || !Number.isFinite(v)) continue;
        if (prev == null) {
            seed.push(v);
            if (seed.length === length) {
                prev = seed.reduce((a, b) => a + b, 0) / length;
                out[i] = prev;
                seed = [];
            }
            continue;
        }
        prev = (v * k) + (prev * (1 - k));
        out[i] = prev;
    }
    return out;
}

/** Simple moving average of a candle source (close by default). */
export function smaValues(candles, period = 20, source = 'close') {
    const length = toLength(period, 20, 1);
    const out = new Array(candles.length).fill(null);
    let sum = 0;
    for (let i = 0; i < candles.length; i += 1) {
        sum += sourceValue(candles[i], source);
        if (i >= length) sum -= sourceValue(candles[i - length], source);
        if (i >= length - 1) out[i] = sum / length;
    }
    return out;
}

/** Exponential moving average of a candle source, seeded with the SMA of the first `period` bars. */
export function emaValues(candles, period = 21, source = 'close') {
    return emaOfValues(candles.map((c) => sourceValue(c, source)), toLength(period, 21, 1));
}

/** MACD line (fast EMA - slow EMA) and its EMA signal line. */
export function macdValues(candles, fast = 12, slow = 26, signal = 9, source = 'close') {
    const fastEma = emaValues(candles, toLength(fast, 12, 1), source);
    const slowEma = emaValues(candles, toLength(slow, 26, 1), source);
    const macd = candles.map((_, i) => (fastEma[i] != null && slowEma[i] != null ? fastEma[i] - slowEma[i] : null));
    return { macd, signal: emaOfValues(macd, toLength(signal, 9, 1)) };
}

/**
 * Supertrend on Wilder ATR. Each point is { value, trend } (trend 1 = up / green, -1 = down / red);
 * null until the ATR has `atrPeriod` bars.
 */
export function supertrendValues(candles, atrPeriod = 10, multiplier = 3) {
    const atrs = atrValues(candles, toLength(atrPeriod, 10, 1));
    const mult = toNumber(multiplier, 3);
    const out = new Array(candles.length).fill(null);
    let prevUpper = 0;
    let prevLower = 0;
    let prevTrend = 1;
    let started = false;
    for (let i = 0; i < candles.length; i += 1) {
        if (atrs[i] == null) continue;
        const mid = (candles[i].high + candles[i].low) / 2;
        const basicUpper = mid + (mult * atrs[i]);
        const basicLower = mid - (mult * atrs[i]);
        let finalUpper = basicUpper;
        let finalLower = basicLower;
        if (started) {
            const prevClose = candles[i - 1].close;
            finalUpper = basicUpper < prevUpper || prevClose > prevUpper ? basicUpper : prevUpper;
            finalLower = basicLower > prevLower || prevClose < prevLower ? basicLower : prevLower;
        }
        let trend = prevTrend;
        if (started && prevTrend === 1 && candles[i].close < finalLower) trend = -1;
        else if (started && prevTrend === -1 && candles[i].close > finalUpper) trend = 1;
        out[i] = { value: trend === 1 ? finalLower : finalUpper, trend };
        prevUpper = finalUpper;
        prevLower = finalLower;
        prevTrend = trend;
        started = true;
    }
    return out;
}

/** Linearly weighted moving average (newest value weighs the most). */
export function wmaOfValues(values, period) {
    const length = toLength(period, 9);
    const out = new Array(values.length).fill(null);
    const denom = (length * (length + 1)) / 2;
    for (let i = length - 1; i < values.length; i += 1) {
        let sum = 0;
        let ok = true;
        for (let j = 0; j < length; j += 1) {
            const v = values[i - j];
            if (v == null || !Number.isFinite(v)) {
                ok = false;
                break;
            }
            sum += v * (length - j);
        }
        if (ok) out[i] = sum / denom;
    }
    return out;
}

/** Hull Moving Average: WMA(2 * WMA(n/2) - WMA(n), sqrt(n)). */
export function hmaValues(candles, period = 9, source = 'close') {
    const length = toLength(period, 9, 1);
    const src = candles.map((c) => sourceValue(c, source));
    const half = wmaOfValues(src, Math.max(1, Math.floor(length / 2)));
    const full = wmaOfValues(src, length);
    const diff = src.map((_, i) => (half[i] != null && full[i] != null ? (2 * half[i]) - full[i] : null));
    return wmaOfValues(diff, Math.max(1, Math.round(Math.sqrt(length))));
}

/** Triple EMA: 3*EMA1 - 3*EMA2 + EMA3 (less lag than a plain EMA). */
export function temaValues(candles, period = 9, source = 'close') {
    const length = toLength(period, 9, 1);
    const src = candles.map((c) => sourceValue(c, source));
    const e1 = emaOfValues(src, length);
    const e2 = emaOfValues(e1, length);
    const e3 = emaOfValues(e2, length);
    return src.map((_, i) => (
        e1[i] != null && e2[i] != null && e3[i] != null ? (3 * e1[i]) - (3 * e2[i]) + e3[i] : null
    ));
}

/** On Balance Volume plus an EMA signal line. */
export function obvValues(candles, signalPeriod = 20) {
    const obv = new Array(candles.length).fill(null);
    let value = 0;
    for (let i = 0; i < candles.length; i += 1) {
        if (i > 0) {
            const volume = Number(candles[i].volume) || 0;
            if (candles[i].close > candles[i - 1].close) value += volume;
            else if (candles[i].close < candles[i - 1].close) value -= volume;
        }
        obv[i] = value;
    }
    return { obv, signal: emaOfValues(obv, toLength(signalPeriod, 20, 1)) };
}

/** Wilder RSI on any source. */
export function rsiValues(candles, period = 14, source = 'close') {
    const length = toLength(period, 14, 1);
    const out = new Array(candles.length).fill(null);
    if (candles.length <= length) return out;
    const src = candles.map((c) => sourceValue(c, source));
    let gain = 0;
    let loss = 0;
    for (let i = 1; i <= length; i += 1) {
        const diff = src[i] - src[i - 1];
        if (diff >= 0) gain += diff;
        else loss -= diff;
    }
    let avgGain = gain / length;
    let avgLoss = loss / length;
    out[length] = avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss));
    for (let i = length + 1; i < candles.length; i += 1) {
        const diff = src[i] - src[i - 1];
        avgGain = ((avgGain * (length - 1)) + (diff > 0 ? diff : 0)) / length;
        avgLoss = ((avgLoss * (length - 1)) + (diff < 0 ? -diff : 0)) / length;
        out[i] = avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss));
    }
    return out;
}

/** Stochastic RSI: %K = SMA(stoch(RSI), kSmoothing), %D = SMA(%K, dSmoothing), 0-100. */
export function stochRsiValues(candles, {
    rsiPeriod = 14,
    stochPeriod = 14,
    kSmoothing = 3,
    dSmoothing = 3,
    source = 'close'
} = {}) {
    const rsi = rsiValues(candles, rsiPeriod, source);
    const window = toLength(stochPeriod, 14, 1);
    const raw = new Array(candles.length).fill(null);
    for (let i = 0; i < rsi.length; i += 1) {
        if (i < window - 1) continue;
        let lo = Infinity;
        let hi = -Infinity;
        let ok = true;
        for (let j = i - window + 1; j <= i; j += 1) {
            if (rsi[j] == null) {
                ok = false;
                break;
            }
            lo = Math.min(lo, rsi[j]);
            hi = Math.max(hi, rsi[j]);
        }
        if (!ok) continue;
        // A flat RSI window has no range; carry the last reading (or mid-scale).
        raw[i] = hi === lo ? (raw[i - 1] ?? 50) : ((rsi[i] - lo) / (hi - lo)) * 100;
    }
    const k = smaOfValues(raw, toLength(kSmoothing, 3, 1));
    const d = smaOfValues(k, toLength(dSmoothing, 3, 1));
    return { k, d };
}

/**
 * Parabolic SAR (Wilder). Each point is { value, trend } where trend 1 = SAR below price
 * (bullish) and -1 = SAR above price (bearish).
 */
export function psarValues(candles, start = 0.02, increment = 0.02, maximum = 0.2) {
    const out = new Array(candles.length).fill(null);
    if (candles.length < 2) return out;
    const afStart = toNumber(start, 0.02);
    const afStep = toNumber(increment, 0.02);
    const afMax = Math.max(afStart, toNumber(maximum, 0.2));

    let trend = candles[1].close >= candles[0].close ? 1 : -1;
    let sar = trend === 1 ? Math.min(candles[0].low, candles[1].low) : Math.max(candles[0].high, candles[1].high);
    let ep = trend === 1 ? Math.max(candles[0].high, candles[1].high) : Math.min(candles[0].low, candles[1].low);
    let af = afStart;
    out[1] = { value: sar, trend };

    for (let i = 2; i < candles.length; i += 1) {
        const bar = candles[i];
        let next = sar + (af * (ep - sar));
        if (trend === 1) {
            next = Math.min(next, candles[i - 1].low, candles[i - 2].low);
            if (bar.low < next) {
                trend = -1;
                next = ep;
                ep = bar.low;
                af = afStart;
            } else if (bar.high > ep) {
                ep = bar.high;
                af = Math.min(af + afStep, afMax);
            }
        } else {
            next = Math.max(next, candles[i - 1].high, candles[i - 2].high);
            if (bar.high > next) {
                trend = 1;
                next = ep;
                ep = bar.high;
                af = afStart;
            } else if (bar.low < ep) {
                ep = bar.low;
                af = Math.min(af + afStep, afMax);
            }
        }
        sar = next;
        out[i] = { value: sar, trend };
    }
    return out;
}

/** Bollinger Bands on close: SMA middle, population standard deviation (matches the chart). */
export function bollingerValues(candles, period = 20, multiplier = 2) {
    const length = toLength(period, 20, 1);
    const mult = toNumber(multiplier, 2);
    const upper = new Array(candles.length).fill(null);
    const middle = new Array(candles.length).fill(null);
    const lower = new Array(candles.length).fill(null);
    for (let i = length - 1; i < candles.length; i += 1) {
        let sum = 0;
        for (let j = i - length + 1; j <= i; j += 1) sum += candles[j].close;
        const mean = sum / length;
        let variance = 0;
        for (let j = i - length + 1; j <= i; j += 1) variance += (candles[j].close - mean) ** 2;
        const deviation = Math.sqrt(variance / length);
        middle[i] = mean;
        upper[i] = mean + (mult * deviation);
        lower[i] = mean - (mult * deviation);
    }
    return { upper, middle, lower };
}

export function istDayKey(unixSeconds) {
    return new Date((Number(unixSeconds) + 19800) * 1000).toISOString().slice(0, 10);
}

/** Session VWAP (resets each IST day; bars without volume have no value). */
export function vwapValues(candles) {
    const out = new Array(candles.length).fill(null);
    let cumPv = 0;
    let cumVolume = 0;
    let day = null;
    for (let i = 0; i < candles.length; i += 1) {
        const candle = candles[i];
        const key = istDayKey(candle.time);
        if (key !== day) {
            day = key;
            cumPv = 0;
            cumVolume = 0;
        }
        if (!(candle.volume > 0)) continue;
        cumPv += ((candle.high + candle.low + candle.close) / 3) * candle.volume;
        cumVolume += candle.volume;
        out[i] = cumPv / cumVolume;
    }
    return out;
}

function midpointAt(candles, index, period) {
    const length = toLength(period, 9, 1);
    if (index < length - 1) return null;
    let highest = -Infinity;
    let lowest = Infinity;
    for (let i = index - length + 1; i <= index; i += 1) {
        highest = Math.max(highest, candles[i].high);
        lowest = Math.min(lowest, candles[i].low);
    }
    return (highest + lowest) / 2;
}

/**
 * Ichimoku. `cloudA` / `cloudB` are the Senkou spans that sit over each bar (computed
 * `displacement` bars earlier and projected forward), i.e. the cloud you see at that bar.
 */
export function ichimokuValues(candles, tenkanPeriod = 9, kijunPeriod = 26, senkouPeriod = 52, displacement = 26) {
    const shift = toLength(displacement, 26, 1);
    const tenkan = candles.map((_, i) => midpointAt(candles, i, tenkanPeriod));
    const kijun = candles.map((_, i) => midpointAt(candles, i, kijunPeriod));
    const spanB = candles.map((_, i) => midpointAt(candles, i, senkouPeriod));
    const cloudA = new Array(candles.length).fill(null);
    const cloudB = new Array(candles.length).fill(null);
    for (let i = shift; i < candles.length; i += 1) {
        const j = i - shift;
        if (tenkan[j] != null && kijun[j] != null) cloudA[i] = (tenkan[j] + kijun[j]) / 2;
        cloudB[i] = spanB[j];
    }
    return { tenkan, kijun, cloudA, cloudB };
}

/** Stochastic oscillator: %K over kPeriod (flat range = 50), %D = SMA(%K, dPeriod). */
export function stochasticValues(candles, kPeriod = 14, dPeriod = 3) {
    const length = toLength(kPeriod, 14, 1);
    const k = new Array(candles.length).fill(null);
    for (let i = length - 1; i < candles.length; i += 1) {
        let highest = -Infinity;
        let lowest = Infinity;
        for (let j = i - length + 1; j <= i; j += 1) {
            highest = Math.max(highest, candles[j].high);
            lowest = Math.min(lowest, candles[j].low);
        }
        const range = highest - lowest;
        k[i] = range === 0 ? 50 : ((candles[i].close - lowest) / range) * 100;
    }
    return { k, d: smaOfValues(k, toLength(dPeriod, 3, 1)) };
}

/** Wilder ATR. */
export function atrValues(candles, period = 14) {
    const length = toLength(period, 14, 1);
    const out = new Array(candles.length).fill(null);
    if (candles.length < length) return out;
    const trs = candles.map((candle, index) => {
        if (index === 0) return candle.high - candle.low;
        const prevClose = candles[index - 1].close;
        return Math.max(candle.high - candle.low, Math.abs(candle.high - prevClose), Math.abs(candle.low - prevClose));
    });
    let prev = trs.slice(0, length).reduce((a, b) => a + b, 0) / length;
    out[length - 1] = prev;
    for (let i = length; i < candles.length; i += 1) {
        prev = ((prev * (length - 1)) + trs[i]) / length;
        out[i] = prev;
    }
    return out;
}
