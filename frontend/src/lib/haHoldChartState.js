const IST_OFFSET_SEC = 19800; // +05:30

function istDayKey(timeSec) {
    return Math.floor((Number(timeSec) + IST_OFFSET_SEC) / 86400);
}

/** Start (UTC sec) of the 1-minute candle a time in ms falls in. */
function minuteBucket(ms) {
    return Math.floor(Number(ms) / 60_000) * 60;
}

/**
 * Today's HA Hold trades on one symbol, from the strategy status: each BUY paired with the
 * SELL that closed it. A trade still open takes its buy price from the open position
 * (live orders replace the price at order time with the broker's fill price there).
 * Returns [{ buyTime, buyPrice, exitTime }] (times are candle starts in UTC sec,
 * exitTime null while the trade is open), oldest first.
 */
export function haHoldTradesForSymbol(tradeLog, activeEntries, symbol) {
    const want = String(symbol || '').toUpperCase();
    if (!want) return [];
    const same = (s) => String(s || '').toUpperCase() === want;
    const entries = activeEntries && typeof activeEntries === 'object' ? activeEntries : {};
    const trades = [];
    const open = new Map(); // legKey -> trade waiting for its SELL

    for (const row of Array.isArray(tradeLog) ? tradeLog : []) {
        if (!row || !same(row.symbol)) continue;
        const key = String(row.legKey || row.ruleId || '');
        const at = Number(row.time);
        if (!Number.isFinite(at)) continue;
        if (row.side === 'BUY') {
            const price = Number(row.price);
            if (!(price > 0)) continue;
            const trade = { legKey: key, buyTime: minuteBucket(at), buyPrice: price, exitTime: null };
            open.set(key, trade);
            trades.push(trade);
        } else if (row.side === 'SELL' && open.has(key)) {
            open.get(key).exitTime = minuteBucket(at);
            open.delete(key);
        }
    }

    for (const [key, trade] of open) {
        const entry = entries[key];
        if (entry && same(entry.symbol)) {
            const cost = Number(entry.costPrice ?? entry.entryPrice);
            if (cost > 0) trade.buyPrice = cost;
        } else {
            // No SELL and no open position: the exit is unknown, so do not paint it.
            trades.splice(trades.indexOf(trade), 1);
        }
    }

    // An open position whose BUY row is no longer in the (trimmed) trade log.
    for (const [key, entry] of Object.entries(entries)) {
        if (!entry || !same(entry.symbol) || open.has(key)) continue;
        const cost = Number(entry.costPrice ?? entry.entryPrice);
        const at = Number(entry.enteredAt);
        if (!(cost > 0) || !Number.isFinite(at)) continue;
        trades.push({ legKey: key, buyTime: minuteBucket(at), buyPrice: cost, exitTime: null });
    }

    return trades.sort((a, b) => a.buyTime - b.buyTime).map(({ buyTime, buyPrice, exitTime }) => ({ buyTime, buyPrice, exitTime }));
}

/**
 * Colours for the HA Hold Chart, from the Original Chart's OHLC bars of the latest day.
 * A bar with no colour keeps its real Heikin-Ashi colour ("normal").
 *
 * The initial point is never decided in advance: it is the price at the moment Algo 2
 * triggers (its buy). Before a trigger, and after a trade exits, the chart is normal.
 * While a trade is open (from its buy candle to its exit candle):
 *  - GREEN while price stays at or above the buy price;
 *  - back to NORMAL once price goes below the buy price, for the rest of that trade.
 *    On the buy candle only its close counts (its low may come from before the buy).
 *
 * Returns { colorByTime, state: 'IDLE' | 'GREEN' | 'NORMAL', entryLevel, basis }: the state
 * of the latest bar ('IDLE' = no trade open), its buy price while GREEN, and 'BUY_PRICE'
 * while a trade is open.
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
            if (t.exitTime == null || time <= t.exitTime) found = t; // the latest one that covers `time`
        }
        return found;
    };

    let activeTrade = null;
    let tradeGreen = false;
    let result = { state: 'IDLE', entryLevel: null, basis: null };

    for (const bar of originalBars) {
        if (!bar || !Number.isFinite(Number(bar.time))) continue;
        if (istDayKey(bar.time) !== latestDay) continue;
        const time = Number(bar.time);
        const trade = tradeAt(time);

        if (!trade) {
            activeTrade = null;
            result = { state: 'IDLE', entryLevel: null, basis: null };
            continue;
        }
        if (trade !== activeTrade) {
            activeTrade = trade;
            tradeGreen = true;
        }
        if (tradeGreen) {
            const price = time === trade.buyTime ? Number(bar.close) : Number(bar.low);
            if (price < trade.buyPrice) tradeGreen = false;
        }
        if (tradeGreen) colorByTime[time] = 'green';
        result = tradeGreen
            ? { state: 'GREEN', entryLevel: trade.buyPrice, basis: 'BUY_PRICE' }
            : { state: 'NORMAL', entryLevel: null, basis: 'BUY_PRICE' };
    }

    return { colorByTime, ...result };
}
