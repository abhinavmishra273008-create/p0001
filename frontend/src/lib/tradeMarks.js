// Chart overlays for trades: entry / exit arrows from the order book and the live risk
// levels (entry, stop loss / CTC stop, CTC activation, profit lock) of an open position.
// Used by the terminal chart and the automation chart so both draw trades the same way.
import { bucketTime } from './indicators';
import { fillPrice, fillQty, isComplete, orderTimeMs, symbolOf } from './orderPnl';
import { sameSymbol } from './symbols';

const BUY_COLOR = '#10b981';
const SELL_COLOR = '#f43f5e';

const round2 = (n) => Number(Number(n).toFixed(2));

/** Arrows for the completed orders of `symbol`: green ▲ below the bar of a BUY, red ▼ above a SELL. */
export function orderMarkers(orders, symbol, interval) {
    if (!symbol || !Array.isArray(orders)) return [];
    const out = [];
    for (const ord of orders) {
        if (!isComplete(ord) || !sameSymbol(symbolOf(ord), symbol)) continue;
        const at = orderTimeMs(ord);
        if (!at) continue;
        const buy = String(ord.transactiontype || ord.side || '').toUpperCase() !== 'SELL';
        const qty = fillQty(ord);
        const price = fillPrice(ord);
        out.push({
            time: bucketTime(at, interval),
            position: buy ? 'belowBar' : 'aboveBar',
            color: buy ? BUY_COLOR : SELL_COLOR,
            shape: buy ? 'arrowUp' : 'arrowDown',
            text: `${buy ? 'B' : 'S'} ${qty}${price > 0 ? ` @ ${price.toFixed(2)}` : ''}`
        });
    }
    return out;
}

/**
 * Price lines for the risk-managed position in `symbol`. `fallback` ({ entryPrice, quantity,
 * side }) is used when risk management does not (yet) track the position.
 */
export function riskPriceLines(risk, symbol, fallback = null) {
    const riskPos = (risk?.positions || []).find((p) => sameSymbol(p.symbol, symbol)) || null;
    const settings = risk?.settings || {};
    const entry = Number(riskPos?.entryPrice || fallback?.entryPrice || 0);
    if (!(entry > 0)) return [];
    const side = String(riskPos?.side || fallback?.side || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
    const dir = side === 'SELL' ? -1 : 1;
    const qty = Number(riskPos?.quantity || fallback?.quantity || 0);
    const lines = [{
        price: entry,
        color: side === 'SELL' ? SELL_COLOR : BUY_COLOR,
        lineWidth: 2,
        lineStyle: 'solid',
        title: `${side === 'SELL' ? 'SHORT' : 'ENTRY'} ₹${entry.toFixed(2)}${qty ? ` × ${qty}` : ''}`
    }];

    const stop = Number(riskPos?.stopLoss);
    if (Number.isFinite(stop) && stop > 0) {
        lines.push(riskPos?.ctcArmed
            ? { price: stop, color: '#f59e0b', lineWidth: 1, title: 'CTC stop' }
            : { price: stop, color: SELL_COLOR, lineWidth: 1, title: 'SL' });
    }
    if (settings.ctc_enabled && !riskPos?.ctcArmed && Number(settings.ctc_trigger_points) > 0) {
        lines.push({ price: entry + dir * Number(settings.ctc_trigger_points), color: '#22d3ee', lineWidth: 1, title: 'CTC activates' });
    }
    if (settings.pl_enabled && qty > 0) {
        if (!riskPos?.profitLockArmed && Number(settings.pl_trigger_amount) > 0) {
            lines.push({ price: entry + dir * (Number(settings.pl_trigger_amount) / qty), color: '#a78bfa', lineWidth: 1, title: 'Profit lock arms' });
        } else if (riskPos?.profitLockArmed) {
            lines.push({ price: entry + dir * (Number(settings.pl_lock_amount || 0) / qty), color: '#a78bfa', lineWidth: 1, title: 'Profit lock exit' });
        }
    }
    return lines.map((line) => ({ ...line, price: round2(line.price) })).filter((line) => line.price > 0);
}
