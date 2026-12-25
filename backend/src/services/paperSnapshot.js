function round2(value) {
    return Math.round((Number(value) || 0) * 100) / 100;
}

/**
 * Paper positions held with DELIVERY product, shaped like Angel One's
 * getHolding rows so the Holdings tab renders paper and live the same way.
 */
export function paperHoldingsFrom(positions = []) {
    return positions
        .filter((p) => String(p.producttype || '').toUpperCase() === 'DELIVERY' && Number(p.netqty || 0) > 0)
        .map((p) => {
            const quantity = Number(p.netqty || 0);
            const averageprice = Number(p.buyavgprice || 0);
            const ltp = Number(p.ltp || averageprice);
            const profitandloss = (ltp - averageprice) * quantity;
            return {
                tradingsymbol: p.tradingsymbol,
                symbolname: p.symbolname || p.tradingsymbol,
                exchange: p.exchange,
                symboltoken: p.symboltoken,
                quantity,
                averageprice: round2(averageprice),
                ltp: round2(ltp),
                profitandloss: round2(profitandloss),
                pnlpercentage: averageprice > 0 ? round2((profitandloss / (averageprice * quantity)) * 100) : 0
            };
        });
}

/** Strike and expiry come from the symbol list: they cannot be read safely from every contract name. */
function withContract(row, instrumentService) {
    const contract = instrumentService?.getByExchangeToken?.(row.exchange, row.symboltoken) || instrumentService?.getBySymbol?.(row.tradingsymbol);
    if (!(Number(contract?.strike) > 0)) return row;
    return { ...row, strikePrice: Number(contract.strike), expiryDate: contract.expiry || null };
}

/** One paper account snapshot for both the REST route and the WebSocket push. */
export async function buildPaperSnapshot(brokerRouter, fallbackCoins = 0, instrumentService = null) {
    const [summaryRes, posRes, closedRes] = await Promise.all([
        brokerRouter.getAccountSummary().catch(() => null),
        brokerRouter.getPositions().catch(() => ({ data: [] })),
        brokerRouter.getClosedPositions ? brokerRouter.getClosedPositions().catch(() => ({ data: [] })) : { data: [] }
    ]);
    const data = summaryRes?.data || summaryRes || {};
    const rowsOf = (res) => (Array.isArray(res?.data) ? res.data : []).map((row) => withContract(row, instrumentService));
    const positions = rowsOf(posRes);
    const closedPositions = rowsOf(closedRes);
    const coins = Number(data.coins ?? fallbackCoins);
    const startingCoins = Number(data.startingCoins ?? fallbackCoins);
    const usedMargin = Number(data.usedMargin ?? 0);
    return {
        isPaper: true,
        currency: 'INR',
        coins,
        startingCoins,
        margin: {
            availableCash: round2(Number(data.availableFunds ?? coins - usedMargin)),
            netMargin: coins,
            collateral: 0,
            utilisedMargin: round2(usedMargin)
        },
        dayPnl: Number(data.netDayPnl ?? data.dayPnl ?? 0),
        grossDayPnl: Number(data.grossDayPnl ?? data.dayPnl ?? 0),
        chargesPaid: Number(data.chargesPaid ?? 0),
        netDayPnl: Number(data.netDayPnl ?? data.dayPnl ?? 0),
        realizedPnl: Number(data.realizedPnl ?? 0),
        netRealizedPnl: Number(data.netRealizedPnl ?? data.realizedPnl ?? 0),
        unrealizedPnl: Number(data.unrealizedPnl ?? 0),
        chargeRates: data.chargeRates || null,
        positions: { data: positions },
        holdings: { data: paperHoldingsFrom(positions) },
        positionHistory: [...positions.map((position) => ({ ...position, status: 'Open' })), ...closedPositions],
        updatedAt: Date.now()
    };
}
