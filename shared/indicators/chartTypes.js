// Price-driven chart types (not time-driven): Renko, Line Break and Point & Figure.
// Shared by the chart and the automation so both see the same bars. Each builder takes
// ascending candles { time, open, high, low, close, volume } and returns OHLC bars:
// up bars have close > open (green), down bars close < open (red). Bars keep the time of
// the candle that formed them; several bars from one candle get +1s each so times stay
// unique and ascending (the chart spaces bars evenly, so this does not show).

export const PRICE_CHART_TYPES = ['renko', 'linebreak', 'pnf'];

export const DEFAULT_CHART_PARAMS = {
    renkoBoxSize: 0, // 0 = automatic (about 0.1% of price, rounded to a tidy step)
    lineBreakLines: 3,
    pnfBoxSize: 0, // 0 = automatic, same rule as Renko
    pnfReversal: 3
};

/** Clamp user chart-type settings into safe ranges. */
export function sanitizeChartParams(raw = {}) {
    const num = (value, fallback, min, max, integer = false) => {
        const n = Number(value);
        if (!Number.isFinite(n) || n < min || n > max) return fallback;
        return integer ? Math.round(n) : n;
    };
    return {
        renkoBoxSize: num(raw.renkoBoxSize, DEFAULT_CHART_PARAMS.renkoBoxSize, 0, 1000000),
        lineBreakLines: num(raw.lineBreakLines, DEFAULT_CHART_PARAMS.lineBreakLines, 1, 10, true),
        pnfBoxSize: num(raw.pnfBoxSize, DEFAULT_CHART_PARAMS.pnfBoxSize, 0, 1000000),
        pnfReversal: num(raw.pnfReversal, DEFAULT_CHART_PARAMS.pnfReversal, 1, 10, true)
    };
}

const IST_OFFSET_SEC = 19800;
const istDay = (unixSeconds) => Math.floor((Number(unixSeconds) + IST_OFFSET_SEC) / 86400);

/**
 * Price the automatic box size is taken from: the first close of the latest IST session in
 * the series. It stays fixed all day, so the box size (and with it every brick or column
 * already drawn) does not change when the forming candle's price moves. Taking it from the
 * last close made the whole Renko / P&F history repaint whenever price crossed a box-step
 * boundary (e.g. an option premium crossing 141.4 switched the box from 0.2 to 0.1).
 */
function autoBoxReference(candles) {
    if (!candles?.length) return 0;
    const lastDay = istDay(candles[candles.length - 1]?.time);
    let ref = 0;
    for (let i = candles.length - 1; i >= 0; i -= 1) {
        if (istDay(candles[i]?.time) !== lastDay) break;
        const close = Number(candles[i]?.close);
        if (Number.isFinite(close) && close !== 0) ref = close;
    }
    return ref || Number(candles[candles.length - 1]?.close) || 0;
}

/** Tidy box size near 0.1% of the price level: 1, 2, 2.5 or 5 x 10^n. */
export function autoBoxSize(candles) {
    const price = Math.abs(autoBoxReference(candles));
    if (!(price > 0)) return 1;
    const raw = price * 0.001;
    const exp = Math.floor(Math.log10(raw));
    const unit = 10 ** exp;
    // Pick the tidy step closest to the target (by ratio, so 0.2 vs 0.1 is judged fairly).
    const steps = [1, 2, 2.5, 5, 10];
    const step = steps.reduce((best, s) => (Math.abs(Math.log((s * unit) / raw)) < Math.abs(Math.log((best * unit) / raw)) ? s : best), 1);
    return Number((step * unit).toFixed(Math.max(0, -exp + 1)));
}

function resolveBox(candles, boxSize) {
    const n = Number(boxSize);
    return Number.isFinite(n) && n > 0 ? n : autoBoxSize(candles);
}

const round = (value, box) => Number(value.toFixed(Math.max(2, (String(box).split('.')[1] || '').length)));

function pushBar(out, candle, open, close, volume) {
    const prevTime = out.length ? out[out.length - 1].time : -Infinity;
    const time = Math.max(Number(candle.time), prevTime + 1);
    out.push({ time, open, high: Math.max(open, close), low: Math.min(open, close), close, volume });
}

/**
 * Classic close-based Renko. Bricks sit on a fixed grid (multiples of the box size), so
 * they do not depend on where the history starts. A new brick needs the close to move one
 * box beyond the last brick's top (up) or bottom (down); a reversal therefore needs two
 * boxes from the last brick's close.
 */
export function renkoBars(candles, boxSize = 0) {
    const out = [];
    if (!candles?.length) return out;
    const box = resolveBox(candles, boxSize);
    let top = Math.floor(candles[0].close / box) * box;
    let bottom = top;
    for (const candle of candles) {
        const close = Number(candle.close);
        if (!Number.isFinite(close)) continue;
        let volume = Number(candle.volume) || 0;
        // Guard against an absurdly small box producing millions of bricks.
        let guard = 0;
        while (close >= top + box && guard < 500) {
            pushBar(out, candle, round(top, box), round(top + box, box), volume);
            volume = 0;
            bottom = top;
            top += box;
            guard += 1;
        }
        while (close <= bottom - box && guard < 500) {
            pushBar(out, candle, round(bottom, box), round(bottom - box, box), volume);
            volume = 0;
            top = bottom;
            bottom -= box;
            guard += 1;
        }
    }
    return out;
}

/**
 * N-line break (default 3). A new line in the trend direction needs a close beyond the last
 * line; a reversal needs a close beyond the extreme of the last N lines.
 */
export function lineBreakBars(candles, lines = 3) {
    const out = [];
    if (!candles?.length) return out;
    const count = Math.max(1, Math.min(10, Math.round(Number(lines) || 3)));
    const first = candles[0];
    if (first.close !== first.open) pushBar(out, first, first.open, first.close, Number(first.volume) || 0);
    for (let i = out.length ? 1 : 0; i < candles.length; i += 1) {
        const candle = candles[i];
        const close = Number(candle.close);
        const volume = Number(candle.volume) || 0;
        if (!out.length) {
            if (close !== first.open) pushBar(out, candle, first.open, close, volume);
            continue;
        }
        const last = out[out.length - 1];
        const up = last.close > last.open;
        const recent = out.slice(-count);
        if (up) {
            if (close > last.close) pushBar(out, candle, last.close, close, volume);
            else if (close < Math.min(...recent.map((b) => b.low))) pushBar(out, candle, last.open, close, volume);
        } else if (close < last.close) {
            pushBar(out, candle, last.close, close, volume);
        } else if (close > Math.max(...recent.map((b) => b.high))) {
            pushBar(out, candle, last.open, close, volume);
        }
    }
    return out;
}

/**
 * Point & Figure (close method), drawn as one bar per column: an X column is a green bar
 * from its lowest to highest box, an O column a red bar from its highest to lowest box.
 * A new column needs a move of `reversal` boxes against the current one.
 */
export function pointFigureBars(candles, boxSize = 0, reversal = 3) {
    const out = [];
    if (!candles?.length) return out;
    const box = resolveBox(candles, boxSize);
    const rev = Math.max(1, Math.min(10, Math.round(Number(reversal) || 3)));
    // Small epsilon so a price exactly on a box line is not pushed into the next box.
    const grid = (value) => Math.floor((value / box) + 1e-9) * box;
    const gridUp = (value) => Math.ceil((value / box) - 1e-9) * box;
    let dir = 0;
    let top = grid(candles[0].close);
    let bottom = top;
    let col = null; // index of the current column in `out`
    let colVolume = 0;

    const setColumn = (candle, newColumn) => {
        const open = dir === 1 ? bottom : top;
        const close = dir === 1 ? top : bottom;
        if (newColumn || col == null) {
            pushBar(out, candle, round(open, box), round(close, box), colVolume);
            col = out.length - 1;
        } else {
            const bar = out[col];
            bar.open = round(open, box);
            bar.close = round(close, box);
            bar.high = Math.max(bar.open, bar.close);
            bar.low = Math.min(bar.open, bar.close);
            bar.volume = colVolume;
        }
    };

    for (const candle of candles) {
        const close = Number(candle.close);
        if (!Number.isFinite(close)) continue;
        colVolume += Number(candle.volume) || 0;
        if (dir === 0) {
            if (close >= top + box) {
                dir = 1;
                top = grid(close);
                setColumn(candle, true);
            } else if (close <= bottom - box) {
                dir = -1;
                bottom = gridUp(close);
                setColumn(candle, true);
            }
        } else if (dir === 1) {
            if (close >= top + box) {
                top = grid(close);
                setColumn(candle, false);
            } else if (close <= top - (rev * box)) {
                dir = -1;
                top -= box;
                bottom = gridUp(close);
                colVolume = Number(candle.volume) || 0;
                setColumn(candle, true);
            }
        } else if (close <= bottom - box) {
            bottom = gridUp(close);
            setColumn(candle, false);
        } else if (close >= bottom + (rev * box)) {
            dir = 1;
            bottom += box;
            top = grid(close);
            colVolume = Number(candle.volume) || 0;
            setColumn(candle, true);
        }
    }
    return out;
}

/**
 * Heikin-Ashi bars. One implementation for the chart and the automation. Each HA bar depends
 * only on its own candle and the HA bars before it, so a closed HA bar never changes while
 * the forming candle moves. (The very first HA open depends on where the series starts; the
 * effect halves with every bar and is below 1e-6 of price after ~20 bars.)
 */
export function heikinAshiBars(candles) {
    const out = [];
    let prevOpen = 0;
    let prevClose = 0;
    (candles || []).forEach((c, index) => {
        const o = Number(c.open);
        const h = Number(c.high);
        const l = Number(c.low);
        const cl = Number(c.close);
        const close = (o + h + l + cl) / 4;
        const open = index === 0 ? (o + cl) / 2 : (prevOpen + prevClose) / 2;
        out.push({
            time: c.time,
            open,
            high: Math.max(Number.isFinite(h) ? h : close, open, close),
            low: Math.min(Number.isFinite(l) ? l : close, open, close),
            close,
            volume: Number(c.volume) || 0
        });
        prevOpen = open;
        prevClose = close;
    });
    return out;
}

/** Bars for a price-driven chart type, or null for time-based types. */
export function priceChartBars(candles, chartType, params = {}) {
    const p = sanitizeChartParams(params);
    if (chartType === 'renko') return renkoBars(candles, p.renkoBoxSize);
    if (chartType === 'linebreak') return lineBreakBars(candles, p.lineBreakLines);
    if (chartType === 'pnf') return pointFigureBars(candles, p.pnfBoxSize, p.pnfReversal);
    return null;
}
