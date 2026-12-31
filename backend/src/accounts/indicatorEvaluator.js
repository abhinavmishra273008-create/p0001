// All indicator math lives in shared/indicators/studies.js, which the chart uses too,
// so a signal the chart shows is the signal the automation trades on. Live (per tick) states
// step the last bar with shared/indicators/studySteppers.js, which matches studies.js exactly.
import { createStudyStepper, studyValueAt } from '../../../shared/indicators/studySteppers.js';
import {
    atrValues,
    bollingerValues,
    emaValues,
    hmaValues,
    ichimokuValues,
    macdValues,
    obvValues,
    psarValues,
    rsiValues,
    smaOfValues,
    smaValues,
    stochasticValues,
    stochRsiValues,
    supertrendValues,
    temaValues,
    vwapValues
} from '../../../shared/indicators/studies.js';

// Indicators that can be used as entry filters ("trade only when ... agrees").
export const FILTER_INDICATORS = [
    'supertrend', 'psar', 'hma', 'tema', 'ema', 'sma', 'rsi', 'macd', 'stochRsi', 'obv',
    'bb', 'vwap', 'ichimoku', 'stoch', 'atr', 'volume'
];

// Indicators with a bullish and a bearish side, which INDICATOR_CANDLE_CONFIRM can read.
// ATR and volume have no direction, so they cannot confirm an entry or an exit.
export const CONFIRM_INDICATORS = [
    'supertrend', 'psar', 'hma', 'tema', 'sma', 'ema', 'bb', 'vwap',
    'rsi', 'macd', 'stoch', 'stochRsi', 'obv', 'ichimoku'
];
// Indicators built from volume: index (spot) candles have none, so they never get a value there.
export const VOLUME_INDICATORS = ['vwap', 'obv'];

function ichimokuFor(candles, settings) {
    const cfg = settings.ichimoku || {};
    return ichimokuValues(candles, cfg.tenkanPeriod || 9, cfg.kijunPeriod || 26, cfg.senkouPeriod || 52, cfg.displacement || 26);
}

function cloudEdges(ich, i) {
    const a = ich.cloudA[i];
    const b = ich.cloudB[i];
    if (a == null || b == null) return null;
    return { top: Math.max(a, b), bottom: Math.min(a, b) };
}

/**
 * The one definition of every directional indicator's state: which studies (studies.js
 * names and inputs, taken from the indicator settings) it reads, and how a reading is
 * built from their values on a bar. The full recompute (filters) and the incremental path
 * (INDICATOR_CANDLE_CONFIRM) both use it, then stateFromReading() decides the side.
 *   level: value vs ref (price vs line, fast vs slow, RSI vs 50, MACD vs signal, %K vs %D, OBV vs signal)
 *   trend: Supertrend / Parabolic SAR trend (1 up, -1 down)
 *   cloud: price vs the Ichimoku cloud over this bar
 * Returns null for an indicator without a direction (atr, volume) or an unknown one.
 */
export function indicatorSpec(indicator, settings = {}) {
    const cfg = settings[indicator] || {};
    const level = (value, ref) => ({ kind: 'level', value: value ?? null, ref: ref ?? null });
    switch (indicator) {
        case 'supertrend':
            return {
                studies: { st: ['supertrend', { atrPeriod: cfg.atrPeriod || 10, multiplier: cfg.multiplier || 3 }] },
                read: (v) => ({ kind: 'trend', trend: v.st?.trend ?? null, line: v.st?.value ?? null })
            };
        case 'psar':
            return {
                studies: { sar: ['psar', { start: cfg.start ?? 0.02, increment: cfg.increment ?? 0.02, maximum: cfg.maximum ?? 0.2 }] },
                read: (v) => ({ kind: 'trend', trend: v.sar?.trend ?? null, line: v.sar?.value ?? null })
            };
        case 'hma':
        case 'tema':
            return {
                studies: { line: [indicator, { period: cfg.period || 9, source: cfg.source || 'close' }] },
                read: (v, close) => level(close, v.line)
            };
        case 'sma':
        case 'ema': {
            const lines = Array.isArray(cfg.lines) ? cfg.lines : [];
            const fastPeriod = Number(lines[0]?.period || (indicator === 'sma' ? 20 : 21));
            const slowPeriod = Number(lines[1]?.period || 50);
            const source = cfg.source || 'close';
            // Fast vs slow when the second line is on (and different), else price vs the fast line.
            if (lines[1]?.enabled && slowPeriod !== fastPeriod) {
                return {
                    studies: { fast: [indicator, { period: fastPeriod, source }], slow: [indicator, { period: slowPeriod, source }] },
                    read: (v) => level(v.fast, v.slow)
                };
            }
            return { studies: { fast: [indicator, { period: fastPeriod, source }] }, read: (v, close) => level(close, v.fast) };
        }
        case 'rsi':
            return {
                studies: { rsi: ['rsi', { period: cfg.period || 14, source: cfg.source || 'close' }] },
                read: (v) => level(v.rsi, 50)
            };
        case 'macd':
            return {
                studies: { m: ['macd', { fast: cfg.fastPeriod || 12, slow: cfg.slowPeriod || 26, signal: cfg.signalPeriod || 9, source: cfg.source || 'close' }] },
                read: (v) => level(v.m?.macd, v.m?.signal)
            };
        case 'stochRsi':
            return {
                studies: {
                    s: ['stochRsi', {
                        rsiPeriod: cfg.rsiPeriod || 14,
                        stochPeriod: cfg.stochPeriod || 14,
                        kSmoothing: cfg.kSmoothing || 3,
                        dSmoothing: cfg.dSmoothing || 3,
                        source: cfg.source || 'close'
                    }]
                },
                read: (v) => level(v.s?.k, v.s?.d)
            };
        case 'obv':
            return { studies: { o: ['obv', { signalPeriod: cfg.signalPeriod || 20 }] }, read: (v) => level(v.o?.obv, v.o?.signal) };
        case 'bb':
            return {
                studies: { b: ['bb', { period: cfg.period || 20, multiplier: cfg.stdDevMult || 2 }] },
                read: (v, close) => level(close, v.b?.middle)
            };
        case 'vwap':
            return { studies: { vwap: ['vwap', {}] }, read: (v, close) => level(close, v.vwap) };
        case 'ichimoku':
            return {
                studies: {
                    ich: ['ichimoku', {
                        tenkanPeriod: cfg.tenkanPeriod || 9,
                        kijunPeriod: cfg.kijunPeriod || 26,
                        senkouPeriod: cfg.senkouPeriod || 52,
                        displacement: cfg.displacement || 26
                    }]
                },
                read: (v, close) => {
                    const a = v.ich?.cloudA;
                    const b = v.ich?.cloudB;
                    const cloud = a == null || b == null ? null : { top: Math.max(a, b), bottom: Math.min(a, b) };
                    return { kind: 'cloud', close, cloud };
                }
            };
        case 'stoch':
            return {
                studies: { s: ['stoch', { kPeriod: cfg.kPeriod || 14, dPeriod: cfg.dPeriod || 3 }] },
                read: (v) => level(v.s?.k, v.s?.d)
            };
        default:
            return null;
    }
}

/**
 * bullish / bearish / neutral from a reading. Bearish is the strict mirror of bullish.
 * Equal values (RSI exactly 50, close on the line) and no value yet (too little history)
 * are neutral: neither side. Inside the Ichimoku cloud is neutral.
 */
export function stateFromReading(reading) {
    if (!reading) return 'neutral';
    if (reading.kind === 'trend') {
        if (reading.trend === 1) return 'bullish';
        if (reading.trend === -1) return 'bearish';
        return 'neutral';
    }
    if (reading.kind === 'cloud') {
        if (!reading.cloud) return 'neutral';
        if (reading.close > reading.cloud.top) return 'bullish';
        if (reading.close < reading.cloud.bottom) return 'bearish';
        return 'neutral';
    }
    const { value: a, ref: b } = reading;
    if (a == null || b == null || !Number.isFinite(a) || !Number.isFinite(b)) return 'neutral';
    if (a > b) return 'bullish';
    if (a < b) return 'bearish';
    return 'neutral';
}

/** Copy a reading into a decision trace with the keys logs and replays already use. */
function traceReading(trace, reading, state) {
    if (!trace) return;
    trace.state = state;
    if (!reading) return;
    if (reading.kind === 'trend') Object.assign(trace, { trend: reading.trend, line: reading.line });
    else if (reading.kind === 'cloud') trace.cloud = reading.cloud;
    else Object.assign(trace, { value: reading.value, ref: reading.ref });
}

/** Reading on the last bar from a full recompute with studies.js. */
function readingFull(spec, candles) {
    const values = {};
    for (const [name, [study, params]] of Object.entries(spec.studies)) values[name] = studyValueAt(study, candles, params);
    return spec.read(values, Number(candles[candles.length - 1].close));
}

/**
 * State (bullish / bearish / neutral) of a directional indicator on the last bar, from a full
 * recompute. Fewer than 2 bars, or an indicator without a direction, is neutral.
 */
export function indicatorState({ indicator, candles = [], indicatorSettings = {}, trace = null }) {
    const spec = indicatorSpec(indicator, indicatorSettings);
    if (!spec || !Array.isArray(candles) || candles.length < 2) {
        if (trace) Object.assign(trace, { state: 'neutral', reason: spec ? 'TOO_FEW_BARS' : 'NO_DIRECTION' });
        return 'neutral';
    }
    const reading = readingFull(spec, candles);
    const state = stateFromReading(reading);
    traceReading(trace, reading, state);
    return state;
}

/** { state, reading } on the last bar from a full recompute (the check for IndicatorTracker). */
export function indicatorReading({ indicator, candles = [], indicatorSettings = {} }) {
    const spec = indicatorSpec(indicator, indicatorSettings);
    if (!spec || !Array.isArray(candles) || candles.length < 2) return { state: 'neutral', reading: null };
    const reading = readingFull(spec, candles);
    return { state: stateFromReading(reading), reading };
}

/** Two readings hold exactly the same numbers. */
export function sameReading(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return Object.is(a, b);
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) if (!sameReading(a[key], b[key])) return false;
    return true;
}

const barKey = (bar) => [bar.time, Number(bar.open), Number(bar.high), Number(bar.low), Number(bar.close), Number(bar.volume) || 0];
function sameKey(a, b) {
    if (!a || !b) return false;
    for (let i = 0; i < a.length; i += 1) if (!Object.is(a[i], b[i])) return false;
    return true;
}

/**
 * Live state of one indicator on one series, updated incrementally. The studies keep their
 * state after the closed bars (everything but the last bar of the series); each evaluation
 * only steps the last bar. A new closed bar is added with one step; anything else (history
 * reloaded or trimmed, a different series, `revision` changed) rebuilds from the series, so
 * the result is always what a full recompute of the same series gives.
 */
export class IndicatorTracker {
    constructor(indicator, settings = {}) {
        this.indicator = indicator;
        this.spec = indicatorSpec(indicator, settings);
        if (!this.spec) throw new Error(`Indicator '${indicator}' has no bullish / bearish state`);
        this.reset();
    }

    reset() {
        this.steppers = Object.entries(this.spec.studies).map(([name, [study, params]]) => [name, createStudyStepper(study, params)]);
        this.count = 0;
        this.firstTime = null;
        this.lastKey = null;
        this.revision = undefined;
        this.rebuilds = 0;
    }

    commit(bar) {
        for (const [, stepper] of this.steppers) stepper.push(bar);
        if (this.count === 0) this.firstTime = bar.time;
        this.count += 1;
        this.lastKey = barKey(bar);
    }

    /** The tracker holds exactly series[0 .. k-1]. */
    holds(series, k) {
        if (this.count !== k) return false;
        if (k === 0) return true;
        return series[0].time === this.firstTime && sameKey(this.lastKey, barKey(series[k - 1]));
    }

    /** { state, reading, rebuilt } on the last bar of `series` (the bars before it are closed). */
    evaluate(series, revision = null) {
        const n = series.length;
        if (n < 2) return { state: 'neutral', reading: null, rebuilt: false, reason: 'TOO_FEW_BARS' };
        const k = n - 1;
        let rebuilt = false;
        const sameRevision = this.revision === revision;
        if (!(sameRevision && this.holds(series, k))) {
            if (sameRevision && this.holds(series, k - 1)) {
                this.commit(series[k - 1]); // the bar that just closed
            } else {
                const rebuilds = this.rebuilds + 1;
                this.reset();
                for (let i = 0; i < k; i += 1) this.commit(series[i]);
                this.revision = revision;
                this.rebuilds = rebuilds;
                rebuilt = true;
            }
        }
        const values = {};
        for (const [name, stepper] of this.steppers) values[name] = stepper.peek(series[k]);
        const reading = this.spec.read(values, Number(series[k].close));
        return { state: stateFromReading(reading), reading, rebuilt };
    }
}

/**
 * Is the indicator currently on the side of `direction` on the latest bar?
 * BULLISH: Supertrend green, SAR below price, price above HMA/TEMA, fast MA above slow
 * (or price above the MA), RSI above 50, MACD above signal, Stoch RSI %K above %D,
 * OBV above its signal. BEARISH is the mirror image. No value yet (too little history)
 * or equal values mean "not confirmed", so the trade is not taken. The sides come from
 * indicatorSpec() / stateFromReading(), the same definition INDICATOR_CANDLE_CONFIRM uses.
 *
 * formingBar: the last candle is still forming (a tick event). Only the volume filter cares:
 * a forming candle's volume is still growing, so it then judges the last completed candle;
 * on a candle close (formingBar false) it judges the candle that just closed.
 * trace (optional object): filled with the values the decision used, for logs / replays.
 */
export function evaluateIndicatorState({ indicator, candles = [], indicatorSettings = {}, direction = 'BULLISH', formingBar = true, trace = null }) {
    if (!Array.isArray(candles) || candles.length < 2) {
        if (trace) trace.reason = 'TOO_FEW_BARS';
        return false;
    }
    const last = candles.length - 1;
    const bull = direction !== 'BEARISH';
    const close = Number(candles[last].close);
    if (trace) Object.assign(trace, { barTime: candles[last].time ?? null, close });

    const spec = indicatorSpec(indicator, indicatorSettings);
    if (spec) {
        const reading = readingFull(spec, candles);
        const state = stateFromReading(reading);
        traceReading(trace, reading, state);
        return state === (bull ? 'bullish' : 'bearish');
    }

    switch (indicator) {
        // ATR and volume have no direction: they gate both sides the same way.
        case 'atr': {
            const cfg = indicatorSettings.atr || {};
            const value = atrValues(candles, cfg.period || 14)[last];
            if (trace) Object.assign(trace, { value: value ?? null, ref: Number(cfg.minValue || 0) });
            return value != null && value >= Number(cfg.minValue || 0);
        }
        case 'volume': {
            // A forming candle's volume is still growing, so judge the last completed one;
            // on a close the last candle is complete and is the one judged.
            const cfg = indicatorSettings.volume || {};
            const volumes = candles.map((c) => Number(c.volume) || 0);
            const avg = smaOfValues(volumes, cfg.avgPeriod || 20);
            const judged = formingBar ? last - 1 : last;
            if (trace) Object.assign(trace, { value: volumes[judged], ref: avg[judged] ?? null, judgedTime: candles[judged]?.time ?? null });
            return avg[judged] != null && volumes[judged] > 0 && volumes[judged] > avg[judged];
        }
        default:
            return false;
    }
}

function crossedAboveRaw(prevA, currA, prevB, currB) {
    return prevA != null && currA != null && prevB != null && currB != null
        && prevA <= prevB && currA > currB;
}

function crossedBelowRaw(prevA, currA, prevB, currB) {
    return prevA != null && currA != null && prevB != null && currB != null
        && prevA >= prevB && currA < currB;
}

/**
 * Evaluates a structured technical indicator condition on an ascending candle series.
 * Returns true only when the configured condition holds on the latest bar.
 * trace (optional object): filled with the condition, bar time and the two lines' values at
 * the previous and latest bar (a = the line that crosses, b = the line it crosses).
 */
export function evaluateIndicatorCondition({ condition, candles = [], indicatorSettings = {}, mode = 'ENTRY', trace = null }) {
    if (!Array.isArray(candles) || candles.length < 2) {
        if (trace) trace.reason = 'TOO_FEW_BARS';
        return false;
    }
    const normalized = String(condition || (mode === 'ENTRY' ? 'SMA_CROSS_UP' : 'SMA_CROSS_DOWN')).toUpperCase();
    const last = candles.length - 1;
    const prev = last - 1;
    if (trace) {
        Object.assign(trace, {
            condition: normalized, bars: candles.length, barTime: candles[last].time ?? null,
            close: [Number(candles[prev].close), Number(candles[last].close)]
        });
    }
    const record = (a0, a1, b0, b1, above) => {
        if (trace) Object.assign(trace, { a: [a0 ?? null, a1 ?? null], b: [b0 ?? null, b1 ?? null], above });
    };
    const crossedAbove = (a0, a1, b0, b1) => { record(a0, a1, b0, b1, true); return crossedAboveRaw(a0, a1, b0, b1); };
    const crossedBelow = (a0, a1, b0, b1) => { record(a0, a1, b0, b1, false); return crossedBelowRaw(a0, a1, b0, b1); };

    if (normalized === 'SMA_CROSS_UP' || normalized === 'SMA_CROSS_DOWN') {
        const smaCfg = indicatorSettings.sma || {};
        const lines = Array.isArray(smaCfg.lines) ? smaCfg.lines : [];
        const fastPeriod = Number(lines[0]?.period || 20);
        const slowPeriod = Number(lines[1]?.period || 50);
        const useTwoLines = Boolean(lines[1]?.enabled && slowPeriod !== fastPeriod);
        const fast = smaValues(candles, fastPeriod, smaCfg.source || 'close');
        const ref = useTwoLines
            ? smaValues(candles, slowPeriod, smaCfg.source || 'close')
            : candles.map((c) => Number(c.close));
        if (useTwoLines) {
            return normalized === 'SMA_CROSS_UP'
                ? crossedAbove(fast[prev], fast[last], ref[prev], ref[last])
                : crossedBelow(fast[prev], fast[last], ref[prev], ref[last]);
        }
        return normalized === 'SMA_CROSS_UP'
            ? crossedAbove(ref[prev], ref[last], fast[prev], fast[last])
            : crossedBelow(ref[prev], ref[last], fast[prev], fast[last]);
    }

    if (normalized === 'EMA_CROSS_UP' || normalized === 'EMA_CROSS_DOWN') {
        const emaCfg = indicatorSettings.ema || {};
        const lines = Array.isArray(emaCfg.lines) ? emaCfg.lines : [];
        const fastPeriod = Number(lines[0]?.period || 21);
        const slowPeriod = Number(lines[1]?.period || 50);
        const useTwoLines = Boolean(lines[1]?.enabled && slowPeriod !== fastPeriod);
        const fast = emaValues(candles, fastPeriod, emaCfg.source || 'close');
        const ref = useTwoLines
            ? emaValues(candles, slowPeriod, emaCfg.source || 'close')
            : candles.map((c) => Number(c.close));
        if (useTwoLines) {
            return normalized === 'EMA_CROSS_UP'
                ? crossedAbove(fast[prev], fast[last], ref[prev], ref[last])
                : crossedBelow(fast[prev], fast[last], ref[prev], ref[last]);
        }
        return normalized === 'EMA_CROSS_UP'
            ? crossedAbove(ref[prev], ref[last], fast[prev], fast[last])
            : crossedBelow(ref[prev], ref[last], fast[prev], fast[last]);
    }

    if (normalized === 'SUPERTREND_BUY' || normalized === 'SUPERTREND_SELL') {
        const stCfg = indicatorSettings.supertrend || {};
        const st = supertrendValues(candles, stCfg.atrPeriod || 10, stCfg.multiplier || 3);
        const prevPt = st[prev];
        const currPt = st[last];
        if (trace) trace.trend = [prevPt?.trend ?? null, currPt?.trend ?? null];
        if (!prevPt || !currPt) return false;
        return normalized === 'SUPERTREND_BUY'
            ? (prevPt.trend === -1 && currPt.trend === 1)
            : (prevPt.trend === 1 && currPt.trend === -1);
    }

    if (normalized === 'RSI_OVERSOLD_CROSS_UP' || normalized === 'RSI_OVERBOUGHT_CROSS_DOWN') {
        const rsiCfg = indicatorSettings.rsi || {};
        const period = Number(rsiCfg.period || 14);
        const oversold = Number(rsiCfg.oversold || 30);
        const overbought = Number(rsiCfg.overbought || 70);
        const series = rsiValues(candles, period, rsiCfg.source || 'close');
        return normalized === 'RSI_OVERSOLD_CROSS_UP'
            ? crossedAbove(series[prev], series[last], oversold, oversold)
            : crossedBelow(series[prev], series[last], overbought, overbought);
    }

    const closes = () => candles.map((c) => Number(c.close));

    // Price (close) crossing the Hull MA / Triple EMA line.
    if (normalized === 'HMA_CROSS_UP' || normalized === 'HMA_CROSS_DOWN') {
        const cfg = indicatorSettings.hma || {};
        const line = hmaValues(candles, cfg.period || 9, cfg.source || 'close');
        const price = closes();
        return normalized === 'HMA_CROSS_UP'
            ? crossedAbove(price[prev], price[last], line[prev], line[last])
            : crossedBelow(price[prev], price[last], line[prev], line[last]);
    }

    if (normalized === 'TEMA_CROSS_UP' || normalized === 'TEMA_CROSS_DOWN') {
        const cfg = indicatorSettings.tema || {};
        const line = temaValues(candles, cfg.period || 9, cfg.source || 'close');
        const price = closes();
        return normalized === 'TEMA_CROSS_UP'
            ? crossedAbove(price[prev], price[last], line[prev], line[last])
            : crossedBelow(price[prev], price[last], line[prev], line[last]);
    }

    // OBV crossing its EMA signal line (needs volume; index spot candles have none).
    if (normalized === 'OBV_CROSS_UP' || normalized === 'OBV_CROSS_DOWN') {
        const cfg = indicatorSettings.obv || {};
        const { obv, signal } = obvValues(candles, cfg.signalPeriod || 20);
        return normalized === 'OBV_CROSS_UP'
            ? crossedAbove(obv[prev], obv[last], signal[prev], signal[last])
            : crossedBelow(obv[prev], obv[last], signal[prev], signal[last]);
    }

    if (
        normalized === 'STOCHRSI_K_CROSS_UP' || normalized === 'STOCHRSI_K_CROSS_DOWN'
        || normalized === 'STOCHRSI_OVERSOLD_CROSS_UP' || normalized === 'STOCHRSI_OVERBOUGHT_CROSS_DOWN'
    ) {
        const cfg = indicatorSettings.stochRsi || {};
        const { k, d } = stochRsiValues(candles, {
            rsiPeriod: cfg.rsiPeriod || 14,
            stochPeriod: cfg.stochPeriod || 14,
            kSmoothing: cfg.kSmoothing || 3,
            dSmoothing: cfg.dSmoothing || 3,
            source: cfg.source || 'close'
        });
        const oversold = Number(cfg.oversold || 20);
        const overbought = Number(cfg.overbought || 80);
        if (normalized === 'STOCHRSI_K_CROSS_UP') return crossedAbove(k[prev], k[last], d[prev], d[last]);
        if (normalized === 'STOCHRSI_K_CROSS_DOWN') return crossedBelow(k[prev], k[last], d[prev], d[last]);
        if (normalized === 'STOCHRSI_OVERSOLD_CROSS_UP') return crossedAbove(k[prev], k[last], oversold, oversold);
        return crossedBelow(k[prev], k[last], overbought, overbought);
    }

    // Parabolic SAR flipping from above price to below (buy) or the reverse (sell).
    if (normalized === 'PSAR_BUY' || normalized === 'PSAR_SELL') {
        const cfg = indicatorSettings.psar || {};
        const sar = psarValues(candles, cfg.start ?? 0.02, cfg.increment ?? 0.02, cfg.maximum ?? 0.2);
        const prevPt = sar[prev];
        const currPt = sar[last];
        if (trace) trace.trend = [prevPt?.trend ?? null, currPt?.trend ?? null];
        if (!prevPt || !currPt) return false;
        return normalized === 'PSAR_BUY'
            ? (prevPt.trend === -1 && currPt.trend === 1)
            : (prevPt.trend === 1 && currPt.trend === -1);
    }

    if (normalized.startsWith('BB_')) {
        const cfg = indicatorSettings.bb || {};
        const { upper, middle, lower } = bollingerValues(candles, cfg.period || 20, cfg.stdDevMult || 2);
        const price = closes();
        const up = (line) => crossedAbove(price[prev], price[last], line[prev], line[last]);
        const down = (line) => crossedBelow(price[prev], price[last], line[prev], line[last]);
        if (normalized === 'BB_LOWER_CROSS_UP') return up(lower);
        if (normalized === 'BB_MIDDLE_CROSS_UP') return up(middle);
        if (normalized === 'BB_UPPER_BREAKOUT') return up(upper);
        if (normalized === 'BB_UPPER_CROSS_DOWN') return down(upper);
        if (normalized === 'BB_MIDDLE_CROSS_DOWN') return down(middle);
        if (normalized === 'BB_LOWER_BREAKDOWN') return down(lower);
        return false;
    }

    if (normalized === 'VWAP_CROSS_UP' || normalized === 'VWAP_CROSS_DOWN') {
        const line = vwapValues(candles);
        const price = closes();
        return normalized === 'VWAP_CROSS_UP'
            ? crossedAbove(price[prev], price[last], line[prev], line[last])
            : crossedBelow(price[prev], price[last], line[prev], line[last]);
    }

    if (normalized.startsWith('ICHIMOKU_')) {
        const ich = ichimokuFor(candles, indicatorSettings);
        if (normalized === 'ICHIMOKU_TK_CROSS_UP') return crossedAbove(ich.tenkan[prev], ich.tenkan[last], ich.kijun[prev], ich.kijun[last]);
        if (normalized === 'ICHIMOKU_TK_CROSS_DOWN') return crossedBelow(ich.tenkan[prev], ich.tenkan[last], ich.kijun[prev], ich.kijun[last]);
        const before = cloudEdges(ich, prev);
        const now = cloudEdges(ich, last);
        if (!before || !now) return false;
        const price = closes();
        if (normalized === 'ICHIMOKU_CLOUD_BREAKOUT') return crossedAbove(price[prev], price[last], before.top, now.top);
        if (normalized === 'ICHIMOKU_CLOUD_BREAKDOWN') return crossedBelow(price[prev], price[last], before.bottom, now.bottom);
        return false;
    }

    if (normalized.startsWith('STOCH_')) {
        const cfg = indicatorSettings.stoch || {};
        const { k, d } = stochasticValues(candles, cfg.kPeriod || 14, cfg.dPeriod || 3);
        const oversold = Number(cfg.oversold || 20);
        const overbought = Number(cfg.overbought || 80);
        if (normalized === 'STOCH_K_CROSS_UP') return crossedAbove(k[prev], k[last], d[prev], d[last]);
        if (normalized === 'STOCH_K_CROSS_DOWN') return crossedBelow(k[prev], k[last], d[prev], d[last]);
        if (normalized === 'STOCH_OVERSOLD_CROSS_UP') return crossedAbove(k[prev], k[last], oversold, oversold);
        if (normalized === 'STOCH_OVERBOUGHT_CROSS_DOWN') return crossedBelow(k[prev], k[last], overbought, overbought);
        return false;
    }

    if (normalized === 'MACD_CROSS_UP' || normalized === 'MACD_CROSS_DOWN') {
        const macdCfg = indicatorSettings.macd || {};
        const { macd, signal: signalLine } = macdValues(
            candles,
            macdCfg.fastPeriod || 12,
            macdCfg.slowPeriod || 26,
            macdCfg.signalPeriod || 9,
            macdCfg.source || 'close'
        );
        return normalized === 'MACD_CROSS_UP'
            ? crossedAbove(macd[prev], macd[last], signalLine[prev], signalLine[last])
            : crossedBelow(macd[prev], macd[last], signalLine[prev], signalLine[last]);
    }

    return false;
}

/**
 * Is the indicator on the side of this condition? E.g. SUPERTREND_BUY: green now, whenever it turned;
 * SMA_CROSS_UP: above the line now. `now` is the last bar, `before` the bar in front of it: true,
 * false, or null without a value (too little history). The condition itself (evaluateIndicatorCondition)
 * is the step from before = false to now = true. `trace` holds the values both were read from.
 */
export function conditionSides(options) {
    const trace = {};
    evaluateIndicatorCondition({ ...options, trace });
    const wanted = String(trace.condition).endsWith('_BUY') ? 1 : -1;
    const sideAt = (i) => {
        if (trace.trend) return trace.trend[i] == null ? null : trace.trend[i] === wanted;
        const a = trace.a?.[i];
        const b = trace.b?.[i];
        if (a == null || b == null) return null;
        return trace.above ? a > b : a < b;
    };
    return { before: sideAt(0), now: sideAt(1), trace };
}
