/** Pure OHLCV chart transforms. Times are unix seconds, strictly ascending. */

import { hmaValues, obvValues, psarValues, stochRsiValues, temaValues } from '../../../shared/indicators/studies.js';

export const INTERVAL_SECONDS = {
    ONE_MINUTE: 60,
    TWO_MINUTE: 120,
    THREE_MINUTE: 180,
    FIVE_MINUTE: 300,
    TEN_MINUTE: 600,
    FIFTEEN_MINUTE: 900,
    THIRTY_MINUTE: 1800,
    ONE_HOUR: 3600,
    ONE_DAY: 86400
};

// Arrays produced by sanitizeCandles / mergeLiveCandle: already valid, deduped
// and sorted. mergeLiveCandle runs on every tick for every chart, so it reuses
// these instead of re-validating and re-sorting the whole history each time.
const SANITIZED = new WeakSet();

export function sanitizeCandles(rows) {
    if (!Array.isArray(rows)) return [];
    const result = sanitizeRows(rows);
    SANITIZED.add(result);
    return result;
}

function sanitizeRows(rows) {
    const seen = new Set();
    const valid = [];

    for (const item of rows) {
        if (!item) continue;
        let time;
        let open;
        let high;
        let low;
        let close;
        let volume = 0;

        if (Array.isArray(item)) {
            if (item.length < 5) continue;
            time = Math.floor(new Date(item[0]).getTime() / 1000);
            open = item[1];
            high = item[2];
            low = item[3];
            close = item[4];
            volume = item[5] ?? 0;
        } else {
            time = item.time;
            open = item.open;
            high = item.high;
            low = item.low;
            close = item.close;
            volume = item.volume ?? 0;
        }

        time = Number(time);
        open = Number(open);
        high = Number(high);
        low = Number(low);
        close = Number(close);
        volume = Number(volume);

        if (!Number.isFinite(time) || time <= 0) continue;
        if (![open, high, low, close].every(Number.isFinite)) continue;
        if (seen.has(time)) continue;
        seen.add(time);

        valid.push({
            time,
            open,
            high: Math.max(high, open, close, low),
            low: Math.min(low, open, close, high),
            close,
            volume: Number.isFinite(volume) && volume > 0 ? volume : 0
        });
    }

    valid.sort((a, b) => a.time - b.time);
    return valid;
}

export function normalizeEpochMs(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    if (n < 1e11) return Math.floor(n * 1000);
    if (n > 1e14) return Math.floor(n / 1000);
    return Math.floor(n);
}

export function bucketTime(timestampMs, interval = 'ONE_MINUTE') {
    const ms = normalizeEpochMs(timestampMs) || Date.now();
    const timestampSec = Math.floor(ms / 1000);
    const duration = INTERVAL_SECONDS[interval] || 60;

    if (interval === 'ONE_DAY' || interval === 'ONE_HOUR') {
        const istOffsetSec = 5.5 * 3600;
        const sessionStart = 9 * 3600 + 15 * 60;
        const ist = timestampSec + istOffsetSec;
        const open = Math.floor(ist / 86400) * 86400 + sessionStart;
        if (interval === 'ONE_DAY' || ist < open) return open - istOffsetSec;
        return open - istOffsetSec + Math.floor((ist - open) / duration) * duration;
    }

    return Math.floor(timestampSec / duration) * duration;
}

export function applyTickToBar(prev, price, timeSec) {
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(timeSec)) return prev;
    if (!prev || timeSec > prev.time) {
        return {
            time: timeSec,
            open: price,
            high: price,
            low: price,
            close: price,
            volume: 0,
            status: 'tick'
        };
    }
    if (timeSec < prev.time) return prev;
    const high = Math.max(prev.high, price);
    const low = Math.min(prev.low, price);
    if (high === prev.high && low === prev.low && prev.close === price) return prev;
    return {
        ...prev,
        high,
        low,
        close: price,
        status: prev.status === 'provisional' || prev.status === 'finalized' ? prev.status : 'tick'
    };
}

/** True when two bars would draw identically (same bucket, OHLC and volume). */
export function sameBar(prev, next) {
    return Boolean(prev && next)
        && prev.time === next.time
        && prev.open === next.open
        && prev.high === next.high
        && prev.low === next.low
        && prev.close === next.close
        && prev.volume === next.volume;
}

export function mergeLiveCandle(candles, live, intervalSeconds = 60) {
    // Bars are never mutated in place below (the last one is replaced), so a
    // shallow copy of an already-sanitized history is safe to share.
    const base = SANITIZED.has(candles) ? candles.slice() : sanitizeCandles(candles);
    SANITIZED.add(base);
    if (!live) return base;
    const bar = sanitizeCandles([live])[0];
    if (!bar) return base;
    if (live.status) bar.status = live.status;
    if (Number.isFinite(Number(live.volume))) bar.volume = Number(live.volume);

    const last = base[base.length - 1];
    if (!last) {
        base.push(bar);
        return base;
    }

    const sameBucket = last.time === bar.time
        || (bar.time > last.time && bar.time - last.time < intervalSeconds);
    if (sameBucket) {
        const tickOnly = bar.status === 'tick';
        base[base.length - 1] = {
            ...last,
            open: tickOnly ? last.open : (last.open ?? bar.open),
            high: Math.max(last.high, bar.high),
            low: Math.min(last.low, bar.low),
            close: bar.close,
            volume: Math.max(last.volume || 0, bar.volume || 0),
            status: bar.status || last.status
        };
        return base;
    }

    if (bar.time > last.time) base.push(bar);
    return base;
}

export function heikinAshi(candles) {
    const out = [];
    let prevOpen = 0;
    let prevClose = 0;
    candles.forEach((candle, index) => {
        const close = (candle.open + candle.high + candle.low + candle.close) / 4;
        const open = index === 0 ? (candle.open + candle.close) / 2 : (prevOpen + prevClose) / 2;
        out.push({
            time: candle.time,
            open,
            high: Math.max(candle.high, open, close),
            low: Math.min(candle.low, open, close),
            close,
            volume: candle.volume
        });
        prevOpen = open;
        prevClose = close;
    });
    return out;
}

export function sma(candles, period) {
    const length = clampPeriod(period);
    const out = [];
    let sum = 0;
    for (let i = 0; i < candles.length; i += 1) {
        sum += candles[i].close;
        if (i >= length) sum -= candles[i - length].close;
        if (i >= length - 1) out.push({ time: candles[i].time, value: sum / length });
    }
    return out;
}

export function ema(candles, period) {
    return pointsFromArray(candles, emaArray(candles, period));
}

export function bollinger(candles, period, multiplier = 2) {
    const length = clampPeriod(period);
    const mult = Number.isFinite(Number(multiplier)) ? Number(multiplier) : 2;
    const upper = [];
    const middle = [];
    const lower = [];
    for (let i = length - 1; i < candles.length; i += 1) {
        let sum = 0;
        for (let j = i - length + 1; j <= i; j += 1) sum += candles[j].close;
        const mean = sum / length;
        let variance = 0;
        for (let j = i - length + 1; j <= i; j += 1) {
            const delta = candles[j].close - mean;
            variance += delta * delta;
        }
        const deviation = Math.sqrt(variance / length);
        const time = candles[i].time;
        middle.push({ time, value: mean });
        upper.push({ time, value: mean + mult * deviation });
        lower.push({ time, value: mean - mult * deviation });
    }
    return { upper, middle, lower };
}

export function vwap(candles) {
    const out = [];
    let cumPv = 0;
    let cumVolume = 0;
    let day = null;
    for (const candle of candles) {
        const key = istDay(candle.time);
        if (key !== day) {
            day = key;
            cumPv = 0;
            cumVolume = 0;
        }
        if (!(candle.volume > 0)) continue;
        const typical = (candle.high + candle.low + candle.close) / 3;
        cumPv += typical * candle.volume;
        cumVolume += candle.volume;
        out.push({ time: candle.time, value: cumPv / cumVolume });
    }
    return out;
}

export function rsi(candles, period) {
    const length = clampPeriod(period);
    const out = [];
    if (candles.length <= length) return out;

    let gain = 0;
    let loss = 0;
    for (let i = 1; i <= length; i += 1) {
        const diff = candles[i].close - candles[i - 1].close;
        if (diff >= 0) gain += diff;
        else loss -= diff;
    }
    let avgGain = gain / length;
    let avgLoss = loss / length;

    const push = (index) => {
        const value = avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss));
        out.push({ time: candles[index].time, value });
    };
    push(length);

    for (let i = length + 1; i < candles.length; i += 1) {
        const diff = candles[i].close - candles[i - 1].close;
        const up = diff > 0 ? diff : 0;
        const down = diff < 0 ? -diff : 0;
        avgGain = ((avgGain * (length - 1)) + up) / length;
        avgLoss = ((avgLoss * (length - 1)) + down) / length;
        push(i);
    }
    return out;
}

export function macd(candles, fast = 12, slow = 26, signal = 9) {
    const fastPeriod = clampPeriod(fast);
    const slowPeriod = clampPeriod(slow);
    const signalPeriod = clampPeriod(signal);
    const fastEma = emaArray(candles, fastPeriod);
    const slowEma = emaArray(candles, slowPeriod);
    const macdPoints = [];

    for (let i = 0; i < candles.length; i += 1) {
        if (fastEma[i] == null || slowEma[i] == null) continue;
        macdPoints.push({ time: candles[i].time, value: fastEma[i] - slowEma[i] });
    }

    const signalValues = emaOnPoints(macdPoints, signalPeriod);
    const line = [];
    const signalLine = [];
    const histogram = [];
    macdPoints.forEach((point, index) => {
        line.push(point);
        const signalValue = signalValues[index];
        if (signalValue == null) return;
        signalLine.push({ time: point.time, value: signalValue });
        const hist = point.value - signalValue;
        const prev = histogram[histogram.length - 1]?.value ?? hist;
        histogram.push({
            time: point.time,
            value: hist,
            color: hist >= 0
                ? (hist >= prev ? '#10b981' : '#059669')
                : (hist <= prev ? '#ef4444' : '#b91c1c')
        });
    });
    return { line, signal: signalLine, histogram };
}

export function stochastic(candles, kPeriod = 14, dPeriod = 3) {
    const length = clampPeriod(kPeriod);
    const smooth = clampPeriod(dPeriod);
    const k = [];
    for (let i = length - 1; i < candles.length; i += 1) {
        let highest = -Infinity;
        let lowest = Infinity;
        for (let j = i - length + 1; j <= i; j += 1) {
            highest = Math.max(highest, candles[j].high);
            lowest = Math.min(lowest, candles[j].low);
        }
        const range = highest - lowest;
        k.push({
            time: candles[i].time,
            value: range === 0 ? 50 : ((candles[i].close - lowest) / range) * 100
        });
    }
    return { k, d: smaPoints(k, smooth) };
}

export function atr(candles, period) {
    return pointsFromArray(candles, atrArray(candles, period));
}

export function supertrend(candles, period = 10, multiplier = 3) {
    const length = clampPeriod(period);
    const mult = Number.isFinite(Number(multiplier)) ? Number(multiplier) : 3;
    const atrs = atrArray(candles, length);
    const line = [];
    let prevUpper = 0;
    let prevLower = 0;
    let prevTrend = 1;
    let started = false;

    for (let i = 0; i < candles.length; i += 1) {
        const time = candles[i].time;
        if (atrs[i] == null) {
            line.push({ time });
            continue;
        }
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

        line.push({
            time,
            value: trend === 1 ? finalLower : finalUpper,
            trend
        });
        prevUpper = finalUpper;
        prevLower = finalLower;
        prevTrend = trend;
        started = true;
    }
    return line;
}

export function volumeBars(candles) {
    return candles.map((candle) => ({
        time: candle.time,
        value: candle.volume,
        color: candle.close >= candle.open ? 'rgba(16,185,129,0.75)' : 'rgba(239,68,68,0.75)'
    }));
}

export function hasVolume(candles) {
    return candles.some((candle) => candle.volume > 0);
}

export function lastValue(points) {
    if (!points?.length) return null;
    for (let i = points.length - 1; i >= 0; i -= 1) {
        if (Number.isFinite(points[i].value)) return points[i].value;
    }
    return null;
}

// Hull MA, Triple EMA, Parabolic SAR, Stochastic RSI and the OBV signal use the same
// math as the automation (shared/indicators/studies.js).
export function hma(candles, period) {
    return pointsFromArray(candles, hmaValues(candles, period));
}

export function tema(candles, period) {
    return pointsFromArray(candles, temaValues(candles, period));
}

export function psar(candles, start = 0.02, increment = 0.02, maximum = 0.2) {
    const out = [];
    psarValues(candles, start, increment, maximum).forEach((pt, index) => {
        if (pt && Number.isFinite(pt.value)) out.push({ time: candles[index].time, value: pt.value, trend: pt.trend });
    });
    return out;
}

export function stochRsi(candles, options = {}) {
    const { k, d } = stochRsiValues(candles, options);
    return { k: pointsFromArray(candles, k), d: pointsFromArray(candles, d) };
}

export function obvSignal(candles, period = 20) {
    return pointsFromArray(candles, obvValues(candles, period).signal);
}

export function obv(candles) {
    let value = 0;
    return candles.map((candle, index) => {
        if (index > 0) {
            if (candle.close > candles[index - 1].close) value += candle.volume;
            else if (candle.close < candles[index - 1].close) value -= candle.volume;
        }
        return { time: candle.time, value };
    });
}

export function ichimoku(candles, tenkanPeriod = 9, kijunPeriod = 26, senkouPeriod = 52, displacement = 26) {
    const span = candles.length > 1 ? Math.max(60, candles[1].time - candles[0].time) : 60;
    const shift = clampPeriod(displacement);
    const tenkan = [];
    const kijun = [];
    const spanA = [];
    const spanB = [];
    const chikou = [];

    candles.forEach((candle, index) => {
        const conversion = midpoint(candles, index, tenkanPeriod);
        const base = midpoint(candles, index, kijunPeriod);
        const cloud = midpoint(candles, index, senkouPeriod);
        if (conversion != null) tenkan.push({ time: candle.time, value: conversion });
        if (base != null) kijun.push({ time: candle.time, value: base });
        if (conversion != null && base != null) {
            spanA.push({ time: candle.time + (shift * span), value: (conversion + base) / 2 });
        }
        if (cloud != null) spanB.push({ time: candle.time + (shift * span), value: cloud });
        if (index >= shift) chikou.push({ time: candles[index - shift].time, value: candle.close });
    });

    return {
        tenkan: uniqueSorted(tenkan),
        kijun: uniqueSorted(kijun),
        spanA: uniqueSorted(spanA),
        spanB: uniqueSorted(spanB),
        chikou: uniqueSorted(chikou)
    };
}

function clampPeriod(period) {
    const value = Math.round(Number(period));
    if (!Number.isFinite(value)) return 14;
    return Math.min(400, Math.max(1, value));
}

function emaArray(candles, period) {
    const length = clampPeriod(period);
    const out = new Array(candles.length).fill(null);
    if (candles.length < length) return out;
    let sum = 0;
    for (let i = 0; i < length; i += 1) sum += candles[i].close;
    let prev = sum / length;
    out[length - 1] = prev;
    const k = 2 / (length + 1);
    for (let i = length; i < candles.length; i += 1) {
        prev = (candles[i].close * k) + (prev * (1 - k));
        out[i] = prev;
    }
    return out;
}

function emaOnPoints(points, period) {
    const length = clampPeriod(period);
    const out = new Array(points.length).fill(null);
    if (points.length < length) return out;
    let sum = 0;
    for (let i = 0; i < length; i += 1) sum += points[i].value;
    let prev = sum / length;
    out[length - 1] = prev;
    const k = 2 / (length + 1);
    for (let i = length; i < points.length; i += 1) {
        prev = (points[i].value * k) + (prev * (1 - k));
        out[i] = prev;
    }
    return out;
}

function atrArray(candles, period) {
    const length = clampPeriod(period);
    const out = new Array(candles.length).fill(null);
    if (!candles.length) return out;
    const trs = candles.map((candle, index) => {
        if (index === 0) return candle.high - candle.low;
        const prevClose = candles[index - 1].close;
        return Math.max(
            candle.high - candle.low,
            Math.abs(candle.high - prevClose),
            Math.abs(candle.low - prevClose)
        );
    });
    if (candles.length < length) return out;
    let sum = 0;
    for (let i = 0; i < length; i += 1) sum += trs[i];
    let prev = sum / length;
    out[length - 1] = prev;
    for (let i = length; i < candles.length; i += 1) {
        prev = ((prev * (length - 1)) + trs[i]) / length;
        out[i] = prev;
    }
    return out;
}

function pointsFromArray(candles, values) {
    const out = [];
    values.forEach((value, index) => {
        if (value == null || !Number.isFinite(value)) return;
        out.push({ time: candles[index].time, value });
    });
    return out;
}

function smaPoints(points, period) {
    const length = clampPeriod(period);
    const out = [];
    let sum = 0;
    for (let i = 0; i < points.length; i += 1) {
        sum += points[i].value;
        if (i >= length) sum -= points[i - length].value;
        if (i >= length - 1) out.push({ time: points[i].time, value: sum / length });
    }
    return out;
}

function istDay(unixSeconds) {
    return new Date((unixSeconds + 19800) * 1000).toISOString().slice(0, 10);
}

function midpoint(candles, index, period) {
    const length = clampPeriod(period);
    if (index < length - 1) return null;
    let highest = -Infinity;
    let lowest = Infinity;
    for (let i = index - length + 1; i <= index; i += 1) {
        highest = Math.max(highest, candles[i].high);
        lowest = Math.min(lowest, candles[i].low);
    }
    return (highest + lowest) / 2;
}

function uniqueSorted(points) {
    const byTime = new Map();
    for (const point of points) {
        if (!Number.isFinite(point.time) || !Number.isFinite(point.value)) continue;
        byTime.set(point.time, point);
    }
    return [...byTime.values()].sort((a, b) => a.time - b.time);
}
