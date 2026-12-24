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
 * Returns [{ tradeId, buyTime, buyPrice, exitTime }] (times are 1m candle starts in UTC sec;
 * exitTime is null while the trade is open), oldest first.
 */
export function haHoldTradesForSymbol(tradeLog, activeEntries, symbol) {
    const want = String(symbol || '').toUpperCase();
    if (!want) return [];
    const same = (s) => String(s || '').toUpperCase() === want;
    const entries = activeEntries && typeof activeEntries === 'object' ? activeEntries : {};
    const trades = [];
    const open = new Map(); // tradeId || legKey -> trade waiting for its SELL

    for (const row of Array.isArray(tradeLog) ? tradeLog : []) {
        if (!row || !same(row.symbol)) continue;
        const key = String(row.tradeId || row.legKey || row.ruleId || '');
        const at = Number(row.fillAt ?? row.time);
        if (!Number.isFinite(at)) continue;
        if (row.side === 'BUY') {
            const price = Number(row.fillPrice ?? row.price);
            if (!(price > 0)) continue;
            const buyTime = Number.isFinite(Number(row.candleTime)) && Number(row.candleTime) > 0
                ? Number(row.candleTime)
                : minuteBucket(at);
            const trade = {
                tradeId: row.tradeId || null,
                legKey: String(row.legKey || row.ruleId || ''),
                buyTime,
                buyPrice: price,
                exitTime: null
            };
            open.set(key, trade);
            trades.push(trade);
        } else if (row.side === 'SELL' && open.has(key)) {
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
        } else {
            // No SELL and no open position: drop unknown orphan.
            const idx = trades.indexOf(trade);
            if (idx >= 0) trades.splice(idx, 1);
        }
    }

    // An open position whose BUY row is no longer in the (trimmed) trade log.
    for (const [key, entry] of Object.entries(entries)) {
        if (!entry || !same(entry.symbol)) continue;
        const already = trades.some((t) => t.exitTime == null && (
            (entry.tradeId && t.tradeId === entry.tradeId) || t.legKey === key
        ));
        if (already) continue;
        const cost = Number(entry.initialPoint ?? entry.costPrice ?? entry.entryPrice);
        const at = Number(entry.fillAt ?? entry.enteredAt);
        if (!(cost > 0) || !Number.isFinite(at)) continue;
        trades.push({ tradeId: entry.tradeId || null, legKey: key, buyTime: minuteBucket(at), buyPrice: cost, exitTime: null });
    }

    return trades
        .sort((a, b) => a.buyTime - b.buyTime)
        .map(({ buyTime, buyPrice, exitTime }) => ({ buyTime, buyPrice, exitTime }));
}

/**
 * Colours for the Algo 2 Chart, strictly from Original Chart OHLC bars of the latest day:
 *  - From entry to exit (retained after exit too), every bar closing strictly ABOVE that
 *    trade's initial point (bar.close > trade.buyPrice) is colored GREEN.
 *  - Bars closing AT or BELOW the initial point (bar.close <= trade.buyPrice), and bars
 *    outside any trade, keep their original candle colors (no override).
 */
export function evaluateHaHoldFromOriginal(originalBars, { trades = [] } = {}) {
    const colorByTime = {};
    if (!Array.isArray(originalBars) || originalBars.length === 0) {
        return { colorByTime, state: 'IDLE', entryLevel: null, basis: null };
    }

    const latestDay = istDayKey(originalBars[originalBars.length - 1].time);
    const dayTrades = (Array.isArray(trades) ? trades : [])
        .filter((t) => Number(t?.buyPrice) > 0 && Number.isFinite(Number(t?.buyTime)))
        .map((t) => ({ buyTime: Number(t.buyTime), buyPrice: Number(t.buyPrice), exitTime: t.exitTime == null ? null : Number(t.exitTime) }))
        .sort((a, b) => a.buyTime - b.buyTime);

    const tradeAt = (time) => {
        let found = null;
        for (const t of dayTrades) {
            if (t.buyTime > time) break;
            if (t.exitTime == null || time <= t.exitTime) found = t;
        }
        return found;
    };

    let result = { state: 'IDLE', entryLevel: null, basis: null };

    for (const bar of originalBars) {
        if (!bar || !Number.isFinite(Number(bar.time))) continue;
        if (istDayKey(bar.time) !== latestDay) continue;
        const time = Number(bar.time);
        const trade = tradeAt(time);

        if (!trade) {
            result = { state: 'IDLE', entryLevel: null, basis: null };
            continue;
        }
        const aboveEntry = Number(bar.close) > trade.buyPrice;
        if (aboveEntry) {
            colorByTime[time] = 'green';
        }
        result = aboveEntry
            ? { state: 'GREEN', entryLevel: trade.buyPrice, basis: 'BUY_PRICE' }
            : { state: 'NORMAL', entryLevel: trade.buyPrice, basis: 'BUY_PRICE' };
    }

    // If the latest trade is still open, always expose its entryLevel so the dashed line stays visible.
    const openTrade = dayTrades.find((t) => t.exitTime == null) || null;
    if (openTrade) {
        result = { ...result, entryLevel: openTrade.buyPrice, basis: 'BUY_PRICE' };
    }

    return { colorByTime, ...result };
}
