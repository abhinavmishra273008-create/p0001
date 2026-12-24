const IST_OFFSET_SEC = 19800; // +05:30

function istDayKey(timeSec) {
    return Math.floor((Number(timeSec) + IST_OFFSET_SEC) / 86400);
}

/** Start (UTC sec) of the 1-minute candle a time in ms falls in. */
function minuteBucket(ms) {
    return Math.floor(Number(ms) / 60_000) * 60;
}

/**
 * Today's Algo 2 trades on one symbol, paired by shared tradeId (or legKey fallback).
 * Supports both LONG ('BUY') and SHORT ('SELL') positions.
 * Returns [{ tradeId, side, buyTime, buyPrice, exitTime }] (times are 1m candle starts in UTC sec;
 * exitTime is null while the trade is open), oldest first.
 */
export function haHoldTradesForSymbol(tradeLog, activeEntries, symbol) {
    const want = String(symbol || '').toUpperCase();
    if (!want) return [];
    const same = (s) => String(s || '').toUpperCase() === want;
    const entries = activeEntries && typeof activeEntries === 'object' ? activeEntries : {};
    const trades = [];
    const open = new Map(); // tradeId || legKey -> trade waiting for its closing order

    for (const row of Array.isArray(tradeLog) ? tradeLog : []) {
        if (!row || !same(row.symbol)) continue;
        const key = String(row.tradeId || row.legKey || row.ruleId || '');
        const at = Number(row.fillAt ?? row.time);
        if (!Number.isFinite(at)) continue;
        const isExitRow = Boolean(row.exitReason) || (open.has(key) && open.get(key).side !== row.side);
        if (!isExitRow && (row.side === 'BUY' || row.side === 'SELL')) {
            const price = Number(row.fillPrice ?? row.price);
            if (!(price > 0)) continue;
            const buyTime = Number.isFinite(Number(row.candleTime)) && Number(row.candleTime) > 0
                ? Number(row.candleTime)
                : minuteBucket(at);
            const trade = {
                tradeId: row.tradeId || null,
                legKey: String(row.legKey || row.ruleId || ''),
                side: row.side === 'SELL' ? 'SELL' : 'BUY',
                buyTime,
                buyPrice: price,
                exitTime: null
            };
            open.set(key, trade);
            trades.push(trade);
        } else if (isExitRow && open.has(key)) {
            const exitTime = Number.isFinite(Number(row.candleTime)) && Number(row.candleTime) > 0
                ? Number(row.candleTime)
                : minuteBucket(at);
            open.get(key).exitTime = exitTime;
            open.delete(key);
        }
    }

    for (const [key, trade] of open) {
        const entry = entries[trade.legKey] || entries[key];
        if (entry && same(entry.symbol)) {
            const cost = Number(entry.initialPoint ?? entry.costPrice ?? entry.entryPrice);
            if (cost > 0) trade.buyPrice = cost;
            if (entry.side === 'SELL' || entry.side === 'BUY') trade.side = entry.side;
        } else {
            // No closing row and no open position: drop unknown orphan.
            const idx = trades.indexOf(trade);
            if (idx >= 0) trades.splice(idx, 1);
        }
    }

    // An open position whose entry row is no longer in the (trimmed) trade log.
    for (const [key, entry] of Object.entries(entries)) {
        if (!entry || !same(entry.symbol)) continue;
        const already = trades.some((t) => t.exitTime == null && (
            (entry.tradeId && t.tradeId === entry.tradeId) || t.legKey === key
        ));
        if (already) continue;
        const cost = Number(entry.initialPoint ?? entry.costPrice ?? entry.entryPrice);
        const at = Number(entry.fillAt ?? entry.enteredAt);
        if (!(cost > 0) || !Number.isFinite(at)) continue;
        trades.push({
            tradeId: entry.tradeId || null,
            legKey: key,
            side: entry.side === 'SELL' ? 'SELL' : 'BUY',
            buyTime: minuteBucket(at),
            buyPrice: cost,
            exitTime: null
        });
    }

    return trades
        .sort((a, b) => a.buyTime - b.buyTime)
        .map(({ side, buyTime, buyPrice, exitTime }) => ({
            ...(side === 'SELL' ? { side: 'SELL' } : {}),
            buyTime,
            buyPrice,
            exitTime
        }));
}

/**
 * Display-only bar colors for the Algo 2 Chart, strictly from Original Chart OHLC bars
 * (never alters OHLC prices, P&L, orders, or recorded data).
 *
 * Rules:
 *  - LONG ('BUY', default):
 *      - Price strictly ABOVE initial point (price > entry): GREEN (even if original candle is red).
 *      - Price AT or BELOW initial point (price <= entry): original candle colors (no override).
 *  - SHORT ('SELL'):
 *      - Because price above entry is a LOSS on a short, color is profit-consistent:
 *      - Price strictly BELOW initial point (price < entry): GREEN (in profit).
 *      - Price AT or ABOVE initial point (price >= entry): original candle colors (no override).
 *  - Re-evaluated on every tick via optional `liveLtp` for the latest forming candle.
 */
export function evaluateHaHoldFromOriginal(originalBars, { trades = [], liveLtp = null } = {}) {
    const colorByTime = {};
    if (!Array.isArray(originalBars) || originalBars.length === 0) {
        return { colorByTime, state: 'IDLE', entryLevel: null, side: 'BUY', basis: null };
    }

    const latestDay = istDayKey(originalBars[originalBars.length - 1].time);
    const dayTrades = (Array.isArray(trades) ? trades : [])
        .filter((t) => Number(t?.buyPrice) > 0 && Number.isFinite(Number(t?.buyTime)))
        .map((t) => ({
            side: t.side === 'SELL' ? 'SELL' : 'BUY',
            buyTime: Number(t.buyTime),
            buyPrice: Number(t.buyPrice),
            exitTime: t.exitTime == null ? null : Number(t.exitTime)
        }))
        .sort((a, b) => a.buyTime - b.buyTime);

    const tradeAt = (time) => {
        let found = null;
        for (const t of dayTrades) {
            if (t.buyTime > time) break;
            if (t.exitTime == null || time <= t.exitTime) found = t;
        }
        return found;
    };

    const lastIdx = originalBars.length - 1;
    const validLiveLtp = Number(liveLtp) > 0 ? Number(liveLtp) : null;
    let result = { state: 'IDLE', entryLevel: null, side: 'BUY', basis: null };

    for (let i = 0; i < originalBars.length; i += 1) {
        const bar = originalBars[i];
        if (!bar || !Number.isFinite(Number(bar.time))) continue;
        if (istDayKey(bar.time) !== latestDay) continue;
        const time = Number(bar.time);
        const trade = tradeAt(time);

        if (!trade) {
            result = { state: 'IDLE', entryLevel: null, side: 'BUY', basis: null };
            continue;
        }
        // For the active forming bar, use liveLtp when provided so color flips on every tick
        const evalPrice = (i === lastIdx && trade.exitTime == null && validLiveLtp != null)
            ? validLiveLtp
            : Number(bar.close);
        const inProfit = trade.side === 'SELL'
            ? evalPrice < trade.buyPrice
            : evalPrice > trade.buyPrice;
        if (inProfit) {
            colorByTime[time] = 'green';
        }
        result = inProfit
            ? { state: 'GREEN', entryLevel: trade.buyPrice, side: trade.side, basis: 'BUY_PRICE' }
            : { state: 'NORMAL', entryLevel: trade.buyPrice, side: trade.side, basis: 'BUY_PRICE' };
    }

    // If a trade is still open, always expose its entryLevel & side so the dashed line stays visible.
    const openTrade = dayTrades.find((t) => t.exitTime == null) || null;
    if (openTrade) {
        result = { ...result, entryLevel: openTrade.buyPrice, side: openTrade.side, basis: 'BUY_PRICE' };
    }

    return { colorByTime, ...result };
}
