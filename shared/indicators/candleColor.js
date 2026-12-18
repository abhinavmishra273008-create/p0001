// The one definition of candle colour. The chart paints with it and the automation's entry
// and exit rules read it, so a candle can never look green on the chart and be "not green"
// to a rule (or the reverse).
//
//   green   = close > reference + buffer
//   red     = close < reference - buffer
//   neutral = anything in between (doji). Neutral triggers neither a green nor a red rule.
//
// The reference is the bar's own open, except on line-type charts (line, area, baseline,
// histogram, mountain, step), which have no open: there it is the previous bar's close.

export const LINE_CHART_TYPES = ['line', 'area', 'baseline', 'histogram', 'mountain', 'step'];

export const CANDLE_COLORS = {
    green: '#10b981',
    red: '#ef4444',
    neutral: '#94a3b8'
};

const EPS = 1e-9;

/** 'green' | 'red' | 'neutral' for a bar, or null when there is no bar to judge. */
export function candleDirection(bar, { prevBar = null, chartType = 'candle', buffer = 0 } = {}) {
    if (!bar) return null;
    const close = Number(bar.close);
    const lineType = LINE_CHART_TYPES.includes(String(chartType || '').toLowerCase());
    const ref = lineType && prevBar ? Number(prevBar.close) : Number(bar.open);
    if (!Number.isFinite(close) || !Number.isFinite(ref)) return null;
    const pad = Math.max(0, Number(buffer) || 0);
    if (close > ref + pad + EPS) return 'green';
    if (close < ref - pad - EPS) return 'red';
    return 'neutral';
}

/** Chart colour for a bar (same rule, no buffer: the chart has no rule buffer). */
export function candleColor(bar, options = {}) {
    return CANDLE_COLORS[candleDirection(bar, options) || 'neutral'];
}

/**
 * No-wick (marubozu) bar of the given direction, within `tolerance` points:
 * green: open = low and close = high; red: open = high and close = low.
 */
export function isNoWickBar(bar, direction, tolerance = 0) {
    if (!bar) return false;
    const open = Number(bar.open);
    const close = Number(bar.close);
    const high = Number.isFinite(Number(bar.high)) ? Number(bar.high) : Math.max(open, close);
    const low = Number.isFinite(Number(bar.low)) ? Number(bar.low) : Math.min(open, close);
    const tol = Math.max(0, Number(tolerance) || 0) + EPS;
    if (direction === 'green') return open - low <= tol && high - close <= tol;
    if (direction === 'red') return high - open <= tol && close - low <= tol;
    return false;
}
