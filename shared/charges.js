/**
 * Configurable Indian NSE Equity Options statutory & brokerage charges calculator.
 *
 * Default rates reflect current official rates (effective April 1, 2026):
 *   - Brokerage:            Flat ₹20 per executed order (Angel One)
 *   - STT (Options Sell):   0.15% on sell-side option premium (Union Budget 2026, eff. Apr 1, 2026)
 *   - NSE Exchange Txn:     0.03503% on total traded option premium turnover (buy + sell)
 *   - SEBI Turnover Fee:    0.0001% (₹10 per Crore) on total traded premium turnover
 *   - Stamp Duty (Buy):     0.003% (₹300 per Crore) on buy-side option premium
 *   - GST:                  18% on (Brokerage + Exchange Txn + SEBI Turnover Fee)
 *
 * Every rate is configurable via overrides or persisted risk/charge settings.
 */
export const DEFAULT_NSE_OPTIONS_CHARGES = Object.freeze({
    brokeragePerOrder: 20,
    sttSellRate: 0.0015,
    exchangeTxnRate: 0.0003503,
    sebiTurnoverRate: 0.000001,
    stampDutyBuyRate: 0.00003,
    gstRate: 0.18,
    effectiveDate: '2026-04-01'
});

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export function normalizeChargeRates(overrides = null) {
    if (!overrides || typeof overrides !== 'object') return { ...DEFAULT_NSE_OPTIONS_CHARGES };
    const pick = (key) => {
        const v = Number(overrides[key]);
        return Number.isFinite(v) && v >= 0 ? v : DEFAULT_NSE_OPTIONS_CHARGES[key];
    };
    return {
        brokeragePerOrder: pick('brokeragePerOrder'),
        sttSellRate: pick('sttSellRate'),
        exchangeTxnRate: pick('exchangeTxnRate'),
        sebiTurnoverRate: pick('sebiTurnoverRate'),
        stampDutyBuyRate: pick('stampDutyBuyRate'),
        gstRate: pick('gstRate'),
        effectiveDate: overrides.effectiveDate || DEFAULT_NSE_OPTIONS_CHARGES.effectiveDate
    };
}

/** Calculate exact statutory + brokerage charges for one executed order leg (BUY or SELL). */
export function calculateOrderCharges({ side = 'BUY', price = 0, quantity = 0, rates = null } = {}) {
    const r = normalizeChargeRates(rates);
    const px = Number(price);
    const qty = Math.abs(Number(quantity));
    if (!Number.isFinite(px) || px <= 0 || !Number.isFinite(qty) || qty <= 0) {
        return { turnover: 0, brokerage: 0, stt: 0, exchangeTxn: 0, sebiFee: 0, stampDuty: 0, gst: 0, total: 0 };
    }
    const isSell = String(side).toUpperCase() === 'SELL';
    const turnover = px * qty;
    const brokerage = r.brokeragePerOrder;
    const stt = isSell ? turnover * r.sttSellRate : 0;
    const exchangeTxn = turnover * r.exchangeTxnRate;
    const sebiFee = turnover * r.sebiTurnoverRate;
    const stampDuty = isSell ? 0 : turnover * r.stampDutyBuyRate;
    const gst = (brokerage + exchangeTxn + sebiFee) * r.gstRate;
    const total = brokerage + stt + exchangeTxn + sebiFee + stampDuty + gst;

    return {
        turnover: round2(turnover),
        brokerage: round2(brokerage),
        stt: round2(stt),
        exchangeTxn: round2(exchangeTxn),
        sebiFee: round2(sebiFee),
        stampDuty: round2(stampDuty),
        gst: round2(gst),
        total: round2(total)
    };
}

/** Calculate Gross P&L, itemized Charges, and Net P&L for a full BUY -> SELL round trip. */
export function calculateRoundTripPnl({ buyPrice = 0, sellPrice = 0, quantity = 0, side = 'BUY', rates = null } = {}) {
    const qty = Math.abs(Number(quantity));
    const entry = Number(buyPrice);
    const exit = Number(sellPrice);
    if (!(qty > 0) || !(entry > 0) || !(exit > 0)) {
        return { grossPnl: 0, charges: 0, netPnl: 0, buyCharges: null, sellCharges: null };
    }
    const isLong = String(side).toUpperCase() !== 'SELL';
    const grossPnl = round2((isLong ? (exit - entry) : (entry - exit)) * qty);
    const buyCharges = calculateOrderCharges({ side: 'BUY', price: isLong ? entry : exit, quantity: qty, rates });
    const sellCharges = calculateOrderCharges({ side: 'SELL', price: isLong ? exit : entry, quantity: qty, rates });
    const charges = round2(buyCharges.total + sellCharges.total);
    const netPnl = round2(grossPnl - charges);
    return { grossPnl, charges, netPnl, buyCharges, sellCharges };
}

/** Sum charges across a trade log (each BUY/SELL order row). */
export function sumTradeLogCharges(tradeLog = [], rates = null) {
    let total = 0;
    for (const row of Array.isArray(tradeLog) ? tradeLog : []) {
        const px = Number(row?.fillPrice ?? row?.price);
        const qty = Math.abs(Number(row?.quantity || 0));
        if (!Number.isFinite(px) || px <= 0 || !(qty > 0)) continue;
        total += calculateOrderCharges({ side: row.side, price: px, quantity: qty, rates }).total;
    }
    return round2(total);
}
