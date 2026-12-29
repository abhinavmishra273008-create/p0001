const IST_OFFSET_SEC = 19800; // +05:30

function istDayKey(timeSec) {
    return Math.floor((Number(timeSec) + IST_OFFSET_SEC) / 86400);
}

/**
 * A candle of the market hours, 09:15 to 15:40 in India. When the app is opened outside of them, the feed sends an old
 * price, which would be drawn as a candle of that moment.
 */
export function inMarketHours({ time }) {
    const minutes = Math.floor(((Number(time) + IST_OFFSET_SEC) % 86_400) / 60);
    return minutes >= 555 && minutes < 940;
}

/** Start (UTC sec) of the 1-minute candle a time in ms falls in. */
function minuteBucket(ms) {
    return Math.floor(Number(ms) / 60_000) * 60;
}

/**
 * Today's Algo 2 trades on one symbol, paired by shared tradeId (or legKey fallback).
 * Supports both LONG ('BUY') and SHORT ('SELL') positions.
 * Returns [{ side, buyTime, buyPrice, exitTime }] (times are the minutes of the fills in UTC sec;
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
            const price = Number(row.initialPoint ?? row.fillPrice ?? row.price);
            if (!(price > 0)) continue;
            const trade = {
                tradeId: row.tradeId || null,
                legKey: String(row.legKey || row.ruleId || ''),
                side: row.side === 'SELL' ? 'SELL' : 'BUY',
                buyTime: minuteBucket(at),
                buyPrice: price,
                exitTime: null
            };
            open.set(key, trade);
            trades.push(trade);
        } else if (isExitRow && open.has(key)) {
            // A trade can be sold in parts: this may not be the last sale.
            open.get(key).exitTime = minuteBucket(at);
        }
    }

    for (const [key, trade] of open) {
        const entry = entries[trade.legKey] || entries[key];
        if (entry && same(entry.symbol) && (!entry.tradeId || !trade.tradeId || entry.tradeId === trade.tradeId)) {
            trade.exitTime = null; // a part of it is still held
            const cost = Number(entry.initialPoint ?? entry.costPrice ?? entry.entryPrice);
            if (cost > 0) trade.buyPrice = cost;
            if (entry.side === 'SELL' || entry.side === 'BUY') trade.side = entry.side;
        } else if (trade.exitTime == null) {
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

// Labels closer than this many minutes would lie on each other: only the first one is written out.
const LABEL_GAP_MIN = 10;

/**
 * The marks of Algo 2 on the Heikin-Ashi chart of one symbol: ✓ with an arrow for its buys (below) and sales (above) at
 * their real fill prices, ✗ for a green that bought nothing, and a square where the Initial was set. One minute has one
 * mark of a kind: several trades in it are one arrow with their number (×3) and the last price.
 */
export function haHoldMarkers(tradeLog, symbol, misses = [], initial = null) {
    const want = String(symbol || '').toUpperCase();
    const marks = new Map(); // `${kind}:${minute}` -> { kind, time, price, count }
    const add = (kind, at, price) => {
        if (!(Number(at) > 0)) return;
        const time = minuteBucket(at);
        const count = (marks.get(`${kind}:${time}`)?.count || 0) + 1;
        marks.set(`${kind}:${time}`, { kind, time, price: Number(price), count });
    };
    const own = (rows) => (Array.isArray(rows) ? rows : []).filter((row) => want && String(row?.symbol || '').toUpperCase() === want);
    for (const row of own(tradeLog)) add(row.exitReason ? 'SELL' : 'BUY', row.fillAt ?? row.time, row.fillPrice);
    for (const miss of own(misses)) add('MISS', miss.at, miss.price);
    if (initial) add('INITIAL', initial.at, initial.price);

    const look = {
        BUY: { position: 'belowBar', color: '#10b981', shape: 'arrowUp', sign: '✓' },
        SELL: { position: 'aboveBar', color: '#f43f5e', shape: 'arrowDown', sign: '✓' },
        MISS: { position: 'belowBar', color: '#f59e0b', shape: 'circle', sign: '✗' },
        INITIAL: { position: 'aboveBar', color: '#22d3ee', shape: 'square', sign: 'INITIAL' }
    };
    const labelled = {}; // position -> minute of the last written label
    return Array.from(marks.values())
        .sort((a, b) => a.time - b.time || Number(b.kind === 'INITIAL') - Number(a.kind === 'INITIAL'))
        .map(({ kind, time, price, count }) => {
            const { sign, ...shape } = look[kind];
            const room = !(time - labelled[shape.position] < LABEL_GAP_MIN * 60);
            if (room) labelled[shape.position] = time;
            // The price of the Initial stands at its line.
            const text = kind === 'INITIAL' ? sign : `${sign}${count > 1 ? `×${count}` : ''}${price > 0 ? ` ${price.toFixed(2)}` : ''}`;
            return { ...shape, time, text: room ? text : '', size: 1 };
        });
}

/**
 * Display-only bar colours of the Heikin-Ashi chart of Algo 2 (they never change prices, P&L or orders; the original
 * chart is never painted). `initial` { price, at (ms) }: from the minute it was set in, a bar whose real price is above
 * the Initial is GREEN and one at it or below it is RED, whatever its own direction, with or without a trade. The real
 * price is the close of the original bar, so the forming bar changes with every price. Without `initial` (switched off)
 * only the bars of a trade are judged by its Initial, all others keep their own colour. For a short trade the winning
 * side is below the Initial. `state` follows `liveLtp`.
 */
export function evaluateHaHoldFromOriginal(originalBars, { trades = [], liveLtp = null, initial = null } = {}) {
    const colorByTime = {};
    const idle = { colorByTime, state: 'IDLE', entryLevel: null };
    if (!Array.isArray(originalBars) || originalBars.length === 0) return idle;

    const lastBar = originalBars[originalBars.length - 1];
    const latestDay = istDayKey(lastBar.time);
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
    const gainOf = ({ side, buyPrice }, price) => (price - buyPrice) * (side === 'SELL' ? -1 : 1);
    const isSet = initial?.price > 0;

    for (const bar of originalBars) {
        const time = Number(bar?.time);
        if (!Number.isFinite(time) || istDayKey(time) !== latestDay) continue;
        if (isSet && time >= minuteBucket(initial.at)) {
            colorByTime[time] = Number(bar.close) > initial.price ? 'green' : 'red';
            continue;
        }
        const trade = tradeAt(time);
        if (!trade) continue;
        const gain = gainOf(trade, Number(bar.close));
        if (gain !== 0) colorByTime[time] = gain > 0 ? 'green' : 'red';
    }

    // The Initial and a trade can start before the first price of their minute, so the state does not come from the bars.
    const price = Number(liveLtp) > 0 ? Number(liveLtp) : Number(lastBar.close);
    if (isSet) return { colorByTime, state: price > initial.price ? 'GREEN' : 'RED', entryLevel: initial.price };
    const openTrade = dayTrades.find((t) => t.exitTime == null);
    if (!openTrade) return idle;
    const gain = gainOf(openTrade, price);
    return { colorByTime, state: gain > 0 ? 'GREEN' : gain < 0 ? 'RED' : 'AT_COST', entryLevel: openTrade.buyPrice };
}
