// Profit & loss per order, worked out from the order book itself (first in, first out).
//
// - A closing order (SELL against a long, BUY against a short) gets `realized`:
//   the profit booked against the opening orders it closed.
// - An opening order whose quantity is still held gets `unrealized` at the live price.
// Works for paper and broker order books; only completed orders count.

export const isComplete = (ord) => String(ord?.status || '').toLowerCase() === 'complete';

/** Order time in epoch ms (paper `createdAt` or the broker's update time), or null. */
export function orderTimeMs(ord) {
    const created = Number(ord?.createdAt);
    if (Number.isFinite(created) && created > 0) return created;
    for (const field of ['exchorderupdatetime', 'exchtime', 'updatetime']) {
        const parsed = Date.parse(String(ord?.[field] || '').replace(/-/g, ' '));
        if (Number.isFinite(parsed)) return parsed;
    }
    return null;
}

export function fillPrice(ord) {
    return Number(ord?.averageprice) || Number(ord?.price) || 0;
}

export function fillQty(ord) {
    return Number(ord?.filledshares) || Number(ord?.quantity) || 0;
}

export const symbolOf = (ord) => String(ord?.tradingsymbol || ord?.symbol || '').toUpperCase();

/**
 * @param {Array} orders  order book rows (any order)
 * @param {(symbol: string) => number} ltpOf  live price lookup (0 when unknown)
 * @returns {{ byOrder: Map<object, {realized: number|null, unrealized: number|null, openQty: number}>,
 *             realized: number, unrealized: number }}
 */
export function computeOrderPnl(orders, ltpOf = () => 0) {
    const rows = (Array.isArray(orders) ? orders : []).map((ord, index) => ({ ord, index, time: orderTimeMs(ord) }));
    const allTimed = rows.every((row) => row.time != null);
    // Oldest first. Without timestamps keep the book's own order, assuming newest first
    // when the paper broker (createdAt) is not the source.
    if (allTimed) rows.sort((a, b) => a.time - b.time || b.index - a.index);
    else rows.reverse();

    const lotsBySymbol = new Map(); // symbol|product -> [{ row, qty, price, sign }]
    const byOrder = new Map();
    let realizedTotal = 0;

    for (const { ord } of rows) {
        if (!isComplete(ord)) continue;
        const price = fillPrice(ord);
        let qty = fillQty(ord);
        if (!(price > 0) || !(qty > 0)) continue;
        const sign = String(ord.transactiontype || ord.side || '').toUpperCase() === 'SELL' ? -1 : 1;
        const key = `${symbolOf(ord)}|${String(ord.producttype || '').toUpperCase()}`;
        const lots = lotsBySymbol.get(key) || [];
        lotsBySymbol.set(key, lots);

        let realized = null;
        while (qty > 0 && lots.length > 0 && lots[0].sign !== sign) {
            const lot = lots[0];
            const used = Math.min(qty, lot.qty);
            realized = (realized || 0) + (price - lot.price) * used * lot.sign;
            lot.qty -= used;
            qty -= used;
            if (lot.qty <= 0) lots.shift();
        }
        if (qty > 0) lots.push({ ord, qty, price, sign });
        if (realized !== null) realizedTotal += realized;
        byOrder.set(ord, { realized, unrealized: null, openQty: 0 });
    }

    let unrealizedTotal = 0;
    for (const [key, lots] of lotsBySymbol) {
        const ltp = Number(ltpOf(key.split('|')[0])) || 0;
        for (const lot of lots) {
            const info = byOrder.get(lot.ord);
            if (!info) continue;
            info.openQty = lot.qty;
            if (ltp > 0) {
                info.unrealized = (ltp - lot.price) * lot.qty * lot.sign;
                unrealizedTotal += info.unrealized;
            }
        }
    }

    return { byOrder, realized: realizedTotal, unrealized: unrealizedTotal };
}
