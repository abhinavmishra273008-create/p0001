/**
 * One place that decides green / red / neutral for every price, change and
 * P&L figure in the dashboard, so panels can never disagree.
 *
 * Rules:
 *  - A value within half a paisa of zero is FLAT (neutral), not green. Before,
 *    `value >= 0` painted 0.00 and "no data yet" green, and floating-point
 *    dust such as -0.0000001 rendered as a red "-0.00".
 *  - Missing data (no tick, no previous close) is FLAT, never a colour.
 */

export const EPSILON = 0.005;

export function toNumber(value) {
    // Number(null) and Number('') are 0; missing data must stay missing.
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

/** 'up' | 'down' | 'flat' for a signed value. */
export function toneOf(value) {
    const n = toNumber(value);
    if (n === null || Math.abs(n) < EPSILON) return 'flat';
    return n > 0 ? 'up' : 'down';
}

export const TONE_TEXT = {
    up: 'text-emerald-400',
    down: 'text-rose-400',
    flat: 'text-slate-300'
};

export const TONE_PANEL = {
    up: 'border-emerald-500/40 bg-emerald-950/20',
    down: 'border-rose-500/40 bg-rose-950/20',
    flat: 'border-slate-700 bg-slate-900/40'
};

export function toneText(value) {
    return TONE_TEXT[toneOf(value)];
}

/**
 * Day change vs previous close. Returns nulls when either side is unknown so
 * the caller shows a neutral dash instead of a misleading green "+ltp".
 */
export function dayChange(ltp, previousClose) {
    const last = toNumber(ltp);
    const close = toNumber(previousClose);
    if (!(last > 0) || !(close > 0)) return { change: null, changePct: null, tone: 'flat' };
    const change = last - close;
    return { change, changePct: (change / close) * 100, tone: toneOf(change) };
}

/** Direction of the most recent trade vs the previous one (for flashes/arrows). */
export function tickDirection(ltp, prevLtp) {
    const last = toNumber(ltp);
    const prev = toNumber(prevLtp);
    if (!(last > 0) || !(prev > 0)) return 'flat';
    return toneOf(last - prev);
}

function clean(value) {
    const n = toNumber(value);
    if (n === null) return null;
    return Math.abs(n) < EPSILON ? 0 : n;
}

/** "+12.50", "-3.10", "0.00" */
export function formatSigned(value, digits = 2) {
    const n = clean(value);
    if (n === null) return '-';
    const sign = n > 0 ? '+' : n < 0 ? '-' : '';
    return `${sign}${Math.abs(n).toFixed(digits)}`;
}

/** "+₹1,234.50", "-₹80.00", "₹0.00" (sign before the rupee symbol, en-IN grouping) */
export function formatSignedInr(value, digits = 2) {
    const n = clean(value);
    if (n === null) return '-';
    const sign = n > 0 ? '+' : n < 0 ? '-' : '';
    const body = Math.abs(n).toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
    return `${sign}₹${body}`;
}

/** "(+1.25%)" or "" when unknown */
export function formatPct(value) {
    const n = clean(value);
    if (n === null) return '';
    return `(${formatSigned(n, 2)}%)`;
}

/** Live tick from a socket record, ignoring stale ones. */
export function liveTickOf(record) {
    if (!record || record.stale) return null;
    return record.tick || null;
}
