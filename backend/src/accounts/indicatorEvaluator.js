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
