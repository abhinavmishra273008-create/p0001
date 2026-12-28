// Replay Lab: shows the real Algo 1 / Algo 2 replay results (from /api/recorder/backtest)
// up to the playback cursor. A trade appears once its buy happened by the end of the
// cursor bar; until its exit has happened it is shown open, valued at that bar's close.

const round2 = (n) => Math.round(Number(n) * 100) / 100;

/** Start (UTC sec) of the 1-minute candle a time in ms falls in. */
export const minuteOf = (ms) => Math.floor(Number(ms) / 60_000) * 60;

/** End (ms) of the 1-minute bar starting at `sec`. */
export const barEndMs = (sec) => (Number(sec) + 60) * 1000;

export const EXIT_REASON_TEXT = {
    ALGO_EXIT_TRIGGER: 'Exit rule',
    SL_HIT: 'Stop loss',
    INITIAL_STOP: 'Back at the Initial',
    PROFIT_TARGET_HIT: 'Profit target',
    CTC_COST_EXIT: 'Cost-to-cost',
    PROFIT_LOCK_EXIT: 'Profit lock',
    SQUARE_OFF_TIME: 'Square-off time',
    SWITCHED_OFF: 'Switched OFF',
    UNIVERSAL_EXIT: 'Universal exit',
    STOP_ALL_EXIT: 'STOP ALL',
    MANUAL_RISK_EXIT: 'Exit all',
    RISK_FORCE_EXIT: 'Risk exit',
    POSITION_CLOSED: 'Position closed',
    HA_UNIVERSAL_PROFIT: 'Algo 2 universal profit'
};

export const reasonText = (code) => EXIT_REASON_TEXT[code] || String(code || '—');

/** Trades as they stood at the end of the cursor bar. */
export function tradesAtCursor(trades, cursorBar) {
    if (!cursorBar || !Array.isArray(trades)) return [];
    const endMs = barEndMs(cursorBar.time);
    const mark = Number(cursorBar.close);
    const out = [];
    for (const t of trades) {
        if (!(Number(t?.entryAt) < endMs)) continue;
        if (t.exitAt != null && Number(t.exitAt) < endMs) {
            out.push({ ...t, open: false });
            continue;
        }
        const lastPrice = mark > 0 ? mark : t.entryPrice;
        out.push({
            ...t,
            open: true,
            exitAt: null,
            exitPrice: null,
            exitReason: null,
            exitPhase: null,
            lastPrice,
            pnl: round2((lastPrice - t.entryPrice) * t.quantity)
        });
    }
    return out;
}

/** Closed-trade results plus the open trade's P&L. */
export function tradeStats(trades) {
    const closed = (trades || []).filter((t) => !t.open);
    const openTrades = (trades || []).filter((t) => t.open);
    let equity = 0;
    let totalCharges = 0;
    let peak = 0;
    let maxDrawdown = 0;
    let wins = 0;
    let losses = 0;
    for (const t of closed) {
        const gross = Number(t.grossPnl ?? t.pnl) || 0;
        const chg = Number(t.charges) || 0;
        equity += gross;
        totalCharges += chg;
        const netSoFar = equity - totalCharges;
        if (netSoFar > peak) peak = netSoFar;
        maxDrawdown = Math.max(maxDrawdown, peak - netSoFar);
        if ((t.netPnl ?? gross) > 0) wins += 1;
        else if ((t.netPnl ?? gross) < 0) losses += 1;
    }
    const openPnl = openTrades.reduce((sum, t) => sum + (Number(t.pnl) || 0), 0);
    const openCharges = openTrades.reduce((sum, t) => sum + (Number(t.charges) || 0), 0);
    const grossPnl = round2(equity + openPnl);
    const charges = round2(totalCharges + openCharges);
    return {
        totalTrades: closed.length,
        wins,
        losses,
        winRate: closed.length ? Number(((wins / closed.length) * 100).toFixed(1)) : 0,
        realizedPnl: round2(equity),
        openPnl: round2(openPnl),
        grossPnl,
        charges,
        netPnl: round2(grossPnl - charges),
        maxDrawdown: round2(maxDrawdown),
        open: openTrades[0] || null
    };
}

/** Buy / sell arrows for the chart. */
export function tradeMarkers(trades, { label = '', buyColor = '#10b981', sellColor = '#f43f5e' } = {}) {
    const markers = [];
    const tag = label ? `${label} ` : '';
    for (const t of trades || []) {
        markers.push({
            time: minuteOf(t.entryAt),
            position: 'belowBar',
            color: buyColor,
            shape: 'arrowUp',
            text: `${tag}BUY ₹${Number(t.entryPrice).toFixed(2)}`
        });
        if (!t.open && t.exitAt != null) {
            markers.push({
                time: minuteOf(t.exitAt),
                position: 'aboveBar',
                color: t.pnl >= 0 ? '#22d3ee' : sellColor,
                shape: 'arrowDown',
                text: `${tag}SELL ₹${Number(t.exitPrice).toFixed(2)} (${reasonText(t.exitReason)})`
            });
        }
    }
    return markers;
}

/** HA Hold trades in the form the HA Hold chart colouring reads (buy price, candle times). */
export function haHoldChartTrades(trades) {
    return (trades || []).map((t) => ({
        buyTime: minuteOf(t.entryAt),
        buyPrice: Number(t.initialPoint ?? t.entryPrice),
        exitTime: t.open || t.exitAt == null ? null : minuteOf(t.exitAt)
    }));
}

/** Engine events (entries, exits, skips, phase changes) that happened by the end of the cursor bar. */
export function eventsAtCursor(events, cursorBar) {
    if (!cursorBar || !Array.isArray(events)) return [];
    const endMs = barEndMs(cursorBar.time);
    return events.filter((e) => Number(e?.at) < endMs);
}
