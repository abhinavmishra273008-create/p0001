import { describe, expect, it } from 'vitest';
import { eventsAtCursor, haHoldChartTrades, minuteOf, tradeMarkers, tradeStats, tradesAtCursor } from './replayResults';

// 2026-12-18 14:30 IST in UTC seconds
const T0 = Math.floor(Date.parse('2026-12-18T14:30:00+05:30') / 1000);
const at = (min, sec = 0) => (T0 + min * 60 + sec) * 1000;
const bar = (min, close) => ({ time: T0 + min * 60, open: close, high: close, low: close, close });

const trades = [
    { legKey: 'a', entryAt: at(1, 10), entryPrice: 100, quantity: 65, exitAt: at(3, 5), exitPrice: 104, exitReason: 'ALGO_EXIT_TRIGGER', pnl: 260, open: false },
    { legKey: 'a', entryAt: at(5, 20), entryPrice: 106, quantity: 65, exitAt: at(6, 40), exitPrice: 103, exitReason: 'SL_HIT', pnl: -195, open: false },
    { legKey: 'a', entryAt: at(8, 1), entryPrice: 102, quantity: 65, exitAt: null, exitPrice: null, exitReason: null, pnl: 0, open: true }
];

describe('tradesAtCursor', () => {
    it('shows only trades bought by the end of the cursor bar and keeps a later exit open, valued at that bar', () => {
        expect(tradesAtCursor(trades, bar(0, 99))).toEqual([]);

        const atTwo = tradesAtCursor(trades, bar(2, 103));
        expect(atTwo).toHaveLength(1);
        expect(atTwo[0]).toMatchObject({ open: true, exitAt: null, lastPrice: 103, pnl: 195 });

        const atThree = tradesAtCursor(trades, bar(3, 104.5));
        expect(atThree[0]).toMatchObject({ open: false, exitPrice: 104, pnl: 260 });

        const atEnd = tradesAtCursor(trades, bar(9, 101));
        expect(atEnd).toHaveLength(3);
        expect(atEnd[2]).toMatchObject({ open: true, lastPrice: 101, pnl: -65 });
    });
});

describe('tradeStats', () => {
    it('adds closed results and the open trade P&L', () => {
        const stats = tradeStats(tradesAtCursor(trades, bar(9, 101)));
        expect(stats).toMatchObject({
            totalTrades: 2, wins: 1, losses: 1, winRate: 50, realizedPnl: 65, openPnl: -65, netPnl: 0, maxDrawdown: 195
        });
        expect(stats.open?.entryPrice).toBe(102);
    });
});

describe('tradeMarkers / haHoldChartTrades / eventsAtCursor', () => {
    it('marks buys and exits on their candles and gives the HA Hold chart buy prices', () => {
        const shown = tradesAtCursor(trades, bar(9, 101));
        const markers = tradeMarkers(shown, { label: 'A1' });
        expect(markers).toHaveLength(5);
        expect(markers[0]).toMatchObject({ time: minuteOf(at(1, 10)), shape: 'arrowUp', text: 'A1 BUY ₹100.00' });
        expect(markers[1]).toMatchObject({ time: minuteOf(at(3, 5)), shape: 'arrowDown', text: 'A1 SELL ₹104.00 (Exit rule)' });

        expect(haHoldChartTrades(shown)).toEqual([
            { buyTime: T0 + 60, buyPrice: 100, exitTime: T0 + 180 },
            { buyTime: T0 + 300, buyPrice: 106, exitTime: T0 + 360 },
            { buyTime: T0 + 480, buyPrice: 102, exitTime: null }
        ]);

        const events = [{ at: at(1, 10), action: 'ENTRY' }, { at: at(4, 0), action: 'EXIT' }];
        expect(eventsAtCursor(events, bar(3, 1))).toHaveLength(1);
    });
});
