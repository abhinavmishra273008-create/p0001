// How far an automated order may be filled from the last price when no limit is set: 1 %.
const DEFAULT_ROOM = 0.01;

/**
 * Automated orders must be LIMIT orders. A limit at exactly the last price can stay unfilled when the
 * price moves (the moment an exit matters most), so it is set through the market: the exchange still
 * fills at the best price there is, never worse than this limit.
 */
export function marketableLimitPrice(price, side, tick = 0.05, options = null) {
    const p = Number(price);
    if (!(p > 0)) return p;
    const buy = String(side).toUpperCase() === 'BUY';
    const optPct = Number(options?.maxSlippagePct);
    const pctFraction = Number.isFinite(optPct) && optPct > 0 ? optPct / 100 : DEFAULT_ROOM;
    let delta = p * pctFraction;
    const optPts = Number(options?.maxSlippagePts);
    if (Number.isFinite(optPts) && optPts > 0) {
        delta = Math.min(delta, optPts);
    }
    const raw = buy ? p + delta : p - delta;
    const steps = buy ? Math.ceil(raw / tick - 1e-9) : Math.floor(raw / tick + 1e-9);
    return Number(Math.max(tick, steps * tick).toFixed(2));
}
