import { describe, expect, it } from 'vitest';
import { evaluateHaHoldFromOriginal, haHoldTradesForSymbol } from './haHoldChartState';

const DAY_START = Math.floor(Date.parse('2026-12-18T09:15:00+05:30') / 1000);
const bar = (minOffset, open, high, low, close) => ({
    time: DAY_START + minOffset * 60,
    open,
    high,
    low,
    close
});
const at = (minOffset, sec = 5) => (DAY_START + minOffset * 60 + sec) * 1000;

describe('evaluateHaHoldFromOriginal', () => {
    it('is never green before Algo 2 triggers', () => {
        const bars = [
            { time: DAY_START - 86400, open: 90, high: 95, low: 90, close: 95 },
            bar(0, 102, 102, 100, 100),
            bar(1, 100, 106, 100, 105),
            bar(2, 105, 107, 104, 106)
        ];
        const res = evaluateHaHoldFromOriginal(bars);
        expect(res.colorByTime).toEqual({});
        expect(res).toMatchObject({ state: 'IDLE', entryLevel: null, basis: null });
    });

    it('colors bars closing strictly above initial point GREEN from entry to exit (retained after exit), and keeps original colors at or below initial point', () => {
        const bars = [
            bar(0, 100, 104, 100, 104),     // before entry -> original
            bar(1, 104, 106, 103, 105.5),   // entry at 105, close 105.5 > 105 -> GREEN
            bar(2, 105.5, 108, 105.2, 107), // close 107 > 105 -> GREEN
            bar(3, 107, 107, 104.5, 105),   // close 105 === 105 (at initial point) -> original
            bar(4, 105, 105, 104, 104.5),   // close 104.5 < 105 (below) -> original
            bar(5, 104.5, 109, 104.5, 108), // close 108 > 105 (back above while still in trade) -> GREEN
            bar(6, 108, 108, 104, 104.5),   // exit bar, close 104.5 <= 105 -> original
            bar(7, 104.5, 107, 104.5, 106.5), // after exit, flat -> original
            bar(8, 106.5, 108, 106, 107.5)  // new open trade at 106.6, close 107.5 > 106.6 -> GREEN
        ];
        const trades = [
            { buyTime: bars[1].time, buyPrice: 105, exitTime: bars[6].time },
            { buyTime: bars[8].time, buyPrice: 106.6, exitTime: null }
        ];

        const res = evaluateHaHoldFromOriginal(bars, { trades });

        expect(res.colorByTime[bars[0].time]).toBeUndefined();
        expect(res.colorByTime[bars[1].time]).toBe('green'); // retained after trade 1 exited!
        expect(res.colorByTime[bars[2].time]).toBe('green');
        expect(res.colorByTime[bars[3].time]).toBeUndefined(); // at entry -> original
        expect(res.colorByTime[bars[4].time]).toBeUndefined(); // below entry -> original
        expect(res.colorByTime[bars[5].time]).toBe('green');   // back above entry -> green
        expect(res.colorByTime[bars[6].time]).toBeUndefined();
        expect(res.colorByTime[bars[7].time]).toBeUndefined();
        expect(res.colorByTime[bars[8].time]).toBe('green');
        expect(Object.values(res.colorByTime)).not.toContain('red');
        expect(res).toMatchObject({ state: 'GREEN', basis: 'BUY_PRICE', entryLevel: 106.6 });
    });

    it('keeps entryLevel exposed while open even when latest bar closes at or below entry', () => {
        const bars = [
            bar(0, 100, 101, 99, 100.5),
            bar(1, 100.5, 103, 99.5, 100)
        ];
        const res = evaluateHaHoldFromOriginal(bars, { trades: [{ buyTime: bars[1].time, buyPrice: 102, exitTime: null }] });
        expect(res.colorByTime[bars[1].time]).toBeUndefined();
        expect(res).toMatchObject({ state: 'NORMAL', basis: 'BUY_PRICE', entryLevel: 102 });
    });
});

describe('haHoldTradesForSymbol', () => {
    const SYM = 'NIFTY26DEC24500CE';

    it('pairs BUY with SELL by shared tradeId and uses initialPoint from open position', () => {
        const tradeLog = [
            { tradeId: 't1', legKey: 'r1:CE', symbol: SYM, side: 'BUY', fillPrice: 100, price: 100, time: at(1) },
            { tradeId: 't2', legKey: 'r1:PE', symbol: 'NIFTY26DEC24500PE', side: 'BUY', fillPrice: 80, price: 80, time: at(1) },
            { tradeId: 't1', legKey: 'r1:CE', symbol: SYM, side: 'SELL', fillPrice: 104, price: 104, time: at(4) },
            { tradeId: 't3', legKey: 'r1:CE', symbol: SYM, side: 'BUY', fillPrice: 103, price: 103, time: at(6) }
        ];
        const activeEntries = { 'r1:CE': { tradeId: 't3', symbol: SYM, initialPoint: 103.4, enteredAt: at(6) } };

        expect(haHoldTradesForSymbol(tradeLog, activeEntries, SYM.toLowerCase())).toEqual([
            { buyTime: DAY_START + 60, buyPrice: 100, exitTime: DAY_START + 4 * 60 },
            { buyTime: DAY_START + 6 * 60, buyPrice: 103.4, exitTime: null }
        ]);
    });

    it('drops orphan BUY without open position and restores open position missing from trimmed log', () => {
        const tradeLog = [{ tradeId: 't1', legKey: 'r1', symbol: SYM, side: 'BUY', price: 100, time: at(1) }];
        expect(haHoldTradesForSymbol(tradeLog, {}, SYM)).toEqual([]);

        const activeEntries = { r2: { tradeId: 't9', symbol: SYM, initialPoint: 99, enteredAt: at(3) } };
        expect(haHoldTradesForSymbol([], activeEntries, SYM)).toEqual([
            { buyTime: DAY_START + 3 * 60, buyPrice: 99, exitTime: null }
        ]);
    });
});

describe('Algo 2 display color rules (Task 2)', () => {
    it('colors a RED candle strictly above entry GREEN, and keeps a RED candle at/below entry original (red)', () => {
        const bars = [
            bar(0, 100, 101, 99, 100),      // before entry
            bar(1, 108, 109, 105, 106),     // RED candle (close 106 < open 108) but ABOVE entry 105 -> GREEN!
            bar(2, 106, 106, 102, 103),     // RED candle (close 103 < open 106) and BELOW entry 105 -> original (no override -> red)
            bar(3, 103, 105, 102, 105)      // GREEN candle AT entry 105 -> original (no override -> green)
        ];
        const snapshot = JSON.stringify(bars);
        const res = evaluateHaHoldFromOriginal(bars, {
            trades: [{ buyTime: bars[1].time, buyPrice: 105, exitTime: null }]
        });
        expect(res.colorByTime[bars[1].time]).toBe('green');
        expect(res.colorByTime[bars[2].time]).toBeUndefined();
        expect(res.colorByTime[bars[3].time]).toBeUndefined();
        // Display color only: original OHLC prices are never mutated
        expect(JSON.stringify(bars)).toBe(snapshot);
    });

    it('re-evaluates on every tick when liveLtp crosses entry repeatedly without mutating bar OHLC', () => {
        const bars = [
            bar(0, 100, 102, 99, 101),
            bar(1, 106, 107, 103, 104) // forming bar (open 106, currently red)
        ];
        const trades = [{ buyTime: bars[1].time, buyPrice: 105, exitTime: null }];

        const tick1 = evaluateHaHoldFromOriginal(bars, { trades, liveLtp: 105.5 }); // above -> green
        expect(tick1.colorByTime[bars[1].time]).toBe('green');
        expect(tick1.state).toBe('GREEN');

        const tick2 = evaluateHaHoldFromOriginal(bars, { trades, liveLtp: 104.8 }); // below -> original
        expect(tick2.colorByTime[bars[1].time]).toBeUndefined();
        expect(tick2.state).toBe('NORMAL');

        const tick3 = evaluateHaHoldFromOriginal(bars, { trades, liveLtp: 105.0 }); // exact entry -> original
        expect(tick3.colorByTime[bars[1].time]).toBeUndefined();
        expect(tick3.state).toBe('NORMAL');

        const tick4 = evaluateHaHoldFromOriginal(bars, { trades, liveLtp: 106.2 }); // back above -> green
        expect(tick4.colorByTime[bars[1].time]).toBe('green');
        expect(tick4.state).toBe('GREEN');

        const tick5 = evaluateHaHoldFromOriginal(bars, { trades, liveLtp: 104.0 }); // back below -> original
        expect(tick5.colorByTime[bars[1].time]).toBeUndefined();
        expect(tick5.state).toBe('NORMAL');
    });

    it('handles SHORT (SELL) positions profit-consistently: green below entry (profit), original at/above entry (loss)', () => {
        const bars = [
            bar(0, 110, 111, 109, 110),
            bar(1, 104, 105, 101, 102), // below short entry 105 -> in profit -> GREEN
            bar(2, 102, 108, 102, 107)  // above short entry 105 -> in loss -> original (no override)
        ];
        const res = evaluateHaHoldFromOriginal(bars, {
            trades: [{ side: 'SELL', buyTime: bars[1].time, buyPrice: 105, exitTime: null }]
        });
        expect(res.side).toBe('SELL');
        expect(res.colorByTime[bars[1].time]).toBe('green');
        expect(res.colorByTime[bars[2].time]).toBeUndefined();
        expect(res.state).toBe('NORMAL');
    });
});
