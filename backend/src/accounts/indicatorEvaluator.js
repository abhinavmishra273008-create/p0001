import {
    atrValues,
    bollingerValues,
    hmaValues,
    ichimokuValues,
    obvValues,
    psarValues,
    smaOfValues,
    stochasticValues,
    stochRsiValues,
    temaValues,
    vwapValues
} from '../../../shared/indicators/studies.js';

function clampPeriod(period, fallback = 14) {
    const value = Math.round(Number(period));
    if (!Number.isFinite(value)) return fallback;
    return Math.min(400, Math.max(2, value));
}

function getSourceValue(candle, source = 'close') {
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

export function computeSmaSeries(candles, period = 20, source = 'close') {
    const length = clampPeriod(period, 20);
    const out = new Array(candles.length).fill(null);
    let sum = 0;
    for (let i = 0; i < candles.length; i += 1) {
        sum += getSourceValue(candles[i], source);
        if (i >= length) sum -= getSourceValue(candles[i - length], source);
        if (i >= length - 1) out[i] = sum / length;
    }
    return out;
}

export function computeEmaSeries(candles, period = 21, source = 'close') {
    const length = clampPeriod(period, 21);
    const out = new Array(candles.length).fill(null);
    if (candles.length < length) return out;
    let sum = 0;
    for (let i = 0; i < length; i += 1) sum += getSourceValue(candles[i], source);
    let prev = sum / length;
    out[length - 1] = prev;
    const k = 2 / (length + 1);
    for (let i = length; i < candles.length; i += 1) {
        prev = (getSourceValue(candles[i], source) * k) + (prev * (1 - k));
        out[i] = prev;
    }
    return out;
}

export function computeRsiSeries(candles, period = 14, source = 'close') {
    const length = clampPeriod(period, 14);
    const out = new Array(candles.length).fill(null);
    if (candles.length <= length) return out;

    let gain = 0;
    let loss = 0;
    for (let i = 1; i <= length; i += 1) {
        const diff = getSourceValue(candles[i], source) - getSourceValue(candles[i - 1], source);
        if (diff >= 0) gain += diff;
        else loss -= diff;
    }
    let avgGain = gain / length;
    let avgLoss = loss / length;
    out[length] = avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss));

    for (let i = length + 1; i < candles.length; i += 1) {
        const diff = getSourceValue(candles[i], source) - getSourceValue(candles[i - 1], source);
        const up = diff > 0 ? diff : 0;
        const down = diff < 0 ? -diff : 0;
        avgGain = ((avgGain * (length - 1)) + up) / length;
        avgLoss = ((avgLoss * (length - 1)) + down) / length;
        out[i] = avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss));
    }
    return out;
}

export function computeMacdSeries(candles, fast = 12, slow = 26, signal = 9, source = 'close') {
    const fastEma = computeEmaSeries(candles, fast, source);
    const slowEma = computeEmaSeries(candles, slow, source);
    const macd = new Array(candles.length).fill(null);
    const signalLine = new Array(candles.length).fill(null);
    const macdIndices = [];

    for (let i = 0; i < candles.length; i += 1) {
        if (fastEma[i] != null && slowEma[i] != null) {
            macd[i] = fastEma[i] - slowEma[i];
            macdIndices.push(i);
        }
    }

    const sigLen = clampPeriod(signal, 9);
    if (macdIndices.length >= sigLen) {
        let sum = 0;
        for (let i = 0; i < sigLen; i += 1) sum += macd[macdIndices[i]];
        let prev = sum / sigLen;
        signalLine[macdIndices[sigLen - 1]] = prev;
        const k = 2 / (sigLen + 1);
        for (let i = sigLen; i < macdIndices.length; i += 1) {
            const idx = macdIndices[i];
            prev = (macd[idx] * k) + (prev * (1 - k));
            signalLine[idx] = prev;
        }
    }
    return { macd, signalLine };
}

export function computeSupertrendSeries(candles, atrPeriod = 10, multiplier = 3) {
    const length = clampPeriod(atrPeriod, 10);
    const mult = Number.isFinite(Number(multiplier)) && Number(multiplier) > 0 ? Number(multiplier) : 3;
    const trs = candles.map((candle, index) => {
        if (index === 0) return candle.high - candle.low;
        const prevClose = candles[index - 1].close;
        return Math.max(
            candle.high - candle.low,
            Math.abs(candle.high - prevClose),
            Math.abs(candle.low - prevClose)
        );
    });

    const atrs = new Array(candles.length).fill(null);
    if (candles.length >= length) {
        let sum = 0;
        for (let i = 0; i < length; i += 1) sum += trs[i];
        let prev = sum / length;
        atrs[length - 1] = prev;
        for (let i = length; i < candles.length; i += 1) {
            prev = ((prev * (length - 1)) + trs[i]) / length;
            atrs[i] = prev;
        }
    }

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

// Indicators that can be used as entry filters ("trade only when ... agrees").
export const FILTER_INDICATORS = [
    'supertrend', 'psar', 'hma', 'tema', 'ema', 'sma', 'rsi', 'macd', 'stochRsi', 'obv',
    'bb', 'vwap', 'ichimoku', 'stoch', 'atr', 'volume'
];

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
 * Is the indicator currently on the side of `direction` on the latest bar?
 * BULLISH: Supertrend green, SAR below price, price above HMA/TEMA, fast MA above slow
 * (or price above the MA), RSI above 50, MACD above signal, Stoch RSI %K above %D,
 * OBV above its signal. BEARISH is the mirror image. No value yet (too little history)
 * means "not confirmed", so the trade is not taken.
 */
export function evaluateIndicatorState({ indicator, candles = [], indicatorSettings = {}, direction = 'BULLISH' }) {
    if (!Array.isArray(candles) || candles.length < 2) return false;
    const last = candles.length - 1;
    const bull = direction !== 'BEARISH';
    const close = Number(candles[last].close);
    const beyond = (a, b) => a != null && b != null && Number.isFinite(a) && Number.isFinite(b) && (bull ? a > b : a < b);

    switch (indicator) {
        case 'supertrend': {
            const cfg = indicatorSettings.supertrend || {};
            const pt = computeSupertrendSeries(candles, cfg.atrPeriod || 10, cfg.multiplier || 3)[last];
            return Boolean(pt) && pt.trend === (bull ? 1 : -1);
        }
        case 'psar': {
            const cfg = indicatorSettings.psar || {};
            const pt = psarValues(candles, cfg.start ?? 0.02, cfg.increment ?? 0.02, cfg.maximum ?? 0.2)[last];
            return Boolean(pt) && pt.trend === (bull ? 1 : -1);
        }
        case 'hma': {
            const cfg = indicatorSettings.hma || {};
            return beyond(close, hmaValues(candles, cfg.period || 9, cfg.source || 'close')[last]);
        }
        case 'tema': {
            const cfg = indicatorSettings.tema || {};
            return beyond(close, temaValues(candles, cfg.period || 9, cfg.source || 'close')[last]);
        }
        case 'sma':
        case 'ema': {
            const cfg = indicatorSettings[indicator] || {};
            const lines = Array.isArray(cfg.lines) ? cfg.lines : [];
            const compute = indicator === 'sma' ? computeSmaSeries : computeEmaSeries;
            const fastPeriod = Number(lines[0]?.period || (indicator === 'sma' ? 20 : 21));
            const slowPeriod = Number(lines[1]?.period || 50);
            const fast = compute(candles, fastPeriod, cfg.source || 'close')[last];
            if (lines[1]?.enabled && slowPeriod !== fastPeriod) {
                return beyond(fast, compute(candles, slowPeriod, cfg.source || 'close')[last]);
            }
            return beyond(close, fast);
        }
        case 'rsi': {
            const cfg = indicatorSettings.rsi || {};
            return beyond(computeRsiSeries(candles, cfg.period || 14, cfg.source || 'close')[last], 50);
        }
        case 'macd': {
            const cfg = indicatorSettings.macd || {};
            const { macd, signalLine } = computeMacdSeries(candles, cfg.fastPeriod || 12, cfg.slowPeriod || 26, cfg.signalPeriod || 9, cfg.source || 'close');
            return beyond(macd[last], signalLine[last]);
        }
        case 'stochRsi': {
            const cfg = indicatorSettings.stochRsi || {};
            const { k, d } = stochRsiValues(candles, {
                rsiPeriod: cfg.rsiPeriod || 14,
                stochPeriod: cfg.stochPeriod || 14,
                kSmoothing: cfg.kSmoothing || 3,
                dSmoothing: cfg.dSmoothing || 3,
                source: cfg.source || 'close'
            });
            return beyond(k[last], d[last]);
        }
        case 'obv': {
            const cfg = indicatorSettings.obv || {};
            const { obv, signal } = obvValues(candles, cfg.signalPeriod || 20);
            return beyond(obv[last], signal[last]);
        }
        case 'bb': {
            const cfg = indicatorSettings.bb || {};
            return beyond(close, bollingerValues(candles, cfg.period || 20, cfg.stdDevMult || 2).middle[last]);
        }
        case 'vwap':
            return beyond(close, vwapValues(candles)[last]);
        case 'ichimoku': {
            const edges = cloudEdges(ichimokuFor(candles, indicatorSettings), last);
            if (!edges) return false;
            return bull ? close > edges.top : close < edges.bottom;
        }
        case 'stoch': {
            const cfg = indicatorSettings.stoch || {};
            const { k, d } = stochasticValues(candles, cfg.kPeriod || 14, cfg.dPeriod || 3);
            return beyond(k[last], d[last]);
        }
        // ATR and volume have no direction: they gate both sides the same way.
        case 'atr': {
            const cfg = indicatorSettings.atr || {};
            const value = atrValues(candles, cfg.period || 14)[last];
            return value != null && value >= Number(cfg.minValue || 0);
        }
        case 'volume': {
            // The forming candle's volume is still growing, so judge the last completed one.
            const cfg = indicatorSettings.volume || {};
            const volumes = candles.map((c) => Number(c.volume) || 0);
            const avg = smaOfValues(volumes, cfg.avgPeriod || 20);
            const prevBar = last - 1;
            return avg[prevBar] != null && volumes[prevBar] > 0 && volumes[prevBar] > avg[prevBar];
        }
        default:
            return false;
    }
}

function crossedAbove(prevA, currA, prevB, currB) {
    return prevA != null && currA != null && prevB != null && currB != null
        && prevA <= prevB && currA > currB;
}

function crossedBelow(prevA, currA, prevB, currB) {
    return prevA != null && currA != null && prevB != null && currB != null
        && prevA >= prevB && currA < currB;
}

/**
 * Evaluates a structured technical indicator condition on an ascending candle series.
 * Returns true only when the configured condition holds on the latest bar.
 */
export function evaluateIndicatorCondition({ condition, candles = [], indicatorSettings = {}, mode = 'ENTRY' }) {
    if (!Array.isArray(candles) || candles.length < 2) return false;
    const normalized = String(condition || (mode === 'ENTRY' ? 'SMA_CROSS_UP' : 'SMA_CROSS_DOWN')).toUpperCase();
    const last = candles.length - 1;
    const prev = last - 1;

    if (normalized === 'SMA_CROSS_UP' || normalized === 'SMA_CROSS_DOWN') {
        const smaCfg = indicatorSettings.sma || {};
        const lines = Array.isArray(smaCfg.lines) ? smaCfg.lines : [];
        const fastPeriod = Number(lines[0]?.period || 20);
        const slowPeriod = Number(lines[1]?.period || 50);
        const useTwoLines = Boolean(lines[1]?.enabled && slowPeriod !== fastPeriod);
        const fast = computeSmaSeries(candles, fastPeriod, smaCfg.source || 'close');
        const ref = useTwoLines
            ? computeSmaSeries(candles, slowPeriod, smaCfg.source || 'close')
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
        const fast = computeEmaSeries(candles, fastPeriod, emaCfg.source || 'close');
        const ref = useTwoLines
            ? computeEmaSeries(candles, slowPeriod, emaCfg.source || 'close')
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
        const st = computeSupertrendSeries(candles, stCfg.atrPeriod || 10, stCfg.multiplier || 3);
        const prevPt = st[prev];
        const currPt = st[last];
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
        const series = computeRsiSeries(candles, period, rsiCfg.source || 'close');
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
        const { macd, signalLine } = computeMacdSeries(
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
