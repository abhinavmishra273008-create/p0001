/** Pure OHLCV chart transforms. Times are unix seconds, strictly ascending. */

// Indicator values come from shared/indicators/studies.js, the same code the automation
// evaluates, so the chart always shows exactly what the rules trade on.
import {
    atrValues,
    bollingerValues,
    emaValues,
    hmaValues,
    macdValues,
    obvValues,
    psarValues,
    rsiValues,
    smaValues,
    stochasticValues,
    stochRsiValues,
    supertrendValues,
    temaValues,
    vwapValues
} from '../../../shared/indicators/studies.js';
import { heikinAshiBars } from '../../../shared/indicators/chartTypes.js';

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

/**
 * A candle the server closed replaces the chart's bar of that minute exactly (no max/min
 * merging with the bar the browser built from throttled ticks): the chart then shows the
 * closed candle the automation judged. Returns { rows, mismatch } where mismatch lists
 * the fields in which the browser's bar differed (null when it matched or was absent).
 */
export function applyClosedCandle(candles, closed) {
    const base = SANITIZED.has(candles) ? candles.slice() : sanitizeCandles(candles);
    SANITIZED.add(base);
    const bar = closed ? sanitizeCandles([closed])[0] : null;
    if (!bar) return { rows: base, mismatch: null };
    bar.volume = Number(closed.volume) || 0;
    bar.status = 'finalized';
    let index = -1;
    for (let i = base.length - 1; i >= 0 && i >= base.length - 5; i -= 1) {
        if (base[i].time === bar.time) {
            index = i;
            break;
        }
    }
    let mismatch = null;
    if (index >= 0) {
        const prev = base[index];
        const fields = ['open', 'high', 'low', 'close'].filter((f) => Math.abs(Number(prev[f]) - Number(bar[f])) > 1e-6);
        if (fields.length) mismatch = { time: bar.time, fields, browser: prev, server: bar };
        base[index] = bar;
    } else if (!base.length || bar.time > base[base.length - 1].time) {
        base.push(bar);
    } else {
        base.push(bar);
        base.sort((a, b) => a.time - b.time);
    }
    return { rows: base, mismatch };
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

/** Heikin Ashi: the shared implementation the automation uses, so both read the same bars. */
export function heikinAshi(candles) {
    return heikinAshiBars(candles);
}

export function sma(candles, period) {
    return pointsFromArray(candles, smaValues(candles, period));
}

export function ema(candles, period) {
    return pointsFromArray(candles, emaValues(candles, period));
}

export function bollinger(candles, period, multiplier = 2) {
    const bands = bollingerValues(candles, period, multiplier);
    return {
        upper: pointsFromArray(candles, bands.upper),
        middle: pointsFromArray(candles, bands.middle),
        lower: pointsFromArray(candles, bands.lower)
    };
}

export function vwap(candles) {
    return pointsFromArray(candles, vwapValues(candles));
}

export function rsi(candles, period) {
    return pointsFromArray(candles, rsiValues(candles, period));
}

export function macd(candles, fast = 12, slow = 26, signal = 9) {
    const values = macdValues(candles, fast, slow, signal);
    const line = pointsFromArray(candles, values.macd);
    const signalLine = [];
    const histogram = [];
    candles.forEach((candle, index) => {
        const m = values.macd[index];
        const s = values.signal[index];
        if (m == null || s == null) return;
        signalLine.push({ time: candle.time, value: s });
        const hist = m - s;
        const prev = histogram[histogram.length - 1]?.value ?? hist;
        histogram.push({
            time: candle.time,
            value: hist,
            color: hist >= 0
                ? (hist >= prev ? '#10b981' : '#059669')
                : (hist <= prev ? '#ef4444' : '#b91c1c')
        });
    });
    return { line, signal: signalLine, histogram };
}

export function stochastic(candles, kPeriod = 14, dPeriod = 3) {
    const { k, d } = stochasticValues(candles, kPeriod, dPeriod);
    return { k: pointsFromArray(candles, k), d: pointsFromArray(candles, d) };
}

export function atr(candles, period) {
    return pointsFromArray(candles, atrValues(candles, period));
}

/** One point per candle: { time } while there is no value yet, else { time, value, trend }. */
export function supertrend(candles, period = 10, multiplier = 3) {
    return supertrendValues(candles, period, multiplier).map((pt, index) => (
        pt ? { time: candles[index].time, value: pt.value, trend: pt.trend } : { time: candles[index].time }
    ));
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
    return pointsFromArray(candles, obvValues(candles).obv);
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

function pointsFromArray(candles, values) {
    const out = [];
    values.forEach((value, index) => {
        if (value == null || !Number.isFinite(value)) return;
        out.push({ time: candles[index].time, value });
    });
    return out;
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
