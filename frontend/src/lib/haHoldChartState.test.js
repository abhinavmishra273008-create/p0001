import { describe, expect, it } from 'vitest';
import { evaluateHaHoldFromOriginal, haHoldTradesForSymbol } from './haHoldChartState';

// 2026-12-18 09:15 IST in UTC seconds
const DAY_START = Math.floor(Date.parse('2026-12-18T09:15:00+05:30') / 1000);
const bar = (minOffset, open, high, low, close) => ({
    time: DAY_START + minOffset * 60,
    open,
    high,
    low,
    close
});
// A moment `sec` seconds into minute `minOffset`, in ms (trade log times are ms).
const at = (minOffset, sec = 5) => (DAY_START + minOffset * 60 + sec) * 1000;

describe('evaluateHaHoldFromOriginal', () => {
    it('is never green before Algo 2 triggers: green candles alone do not set an initial point', () => {
        const bars = [
            { time: DAY_START - 86400, open: 90, high: 95, low: 90, close: 95 }, // previous day (ignored)
            bar(0, 102, 102, 100, 100),
            bar(1, 100, 106, 100, 105), // a green candle, but no trigger
            bar(2, 105, 107, 104, 106)
        ];
        const res = evaluateHaHoldFromOriginal(bars);
        expect(res.colorByTime).toEqual({});
        expect(res).toMatchObject({ state: 'IDLE', entryLevel: null, basis: null });
    });

    it('takes the initial point at the trigger: Green above the buy price, normal once price goes below it, normal after the exit', () => {
        const bars = [
            // 09:15 green candle before the trigger -> normal (no pre-decided level)
            bar(0, 100, 104, 100, 104),
            // 09:16 triggered at 105: only the close counts on the buy candle (its low 103 came earlier)
            bar(1, 104, 106, 103, 105.5),
            // 09:17 above the buy price -> GREEN
            bar(2, 105.5, 108, 105.2, 107),
            // 09:18 low exactly at the buy price is not below it -> GREEN
            bar(3, 107, 107, 105, 106),
            // 09:19 low 104.9 < 105 -> normal
            bar(4, 106, 106, 104.9, 105.5),
            // 09:20 back above the buy price: stays normal for this trade
            bar(5, 105.5, 110, 106, 109),
            // 09:21 exit candle -> normal
            bar(6, 109, 109, 104, 104.5),
            // 09:22 green candle after the exit, no new trigger -> normal
            bar(7, 104.5, 107, 104.5, 106.5),
            // 09:23 a new trigger at 106.6 -> GREEN again from its own buy price
            bar(8, 106.5, 108, 106, 107.5)
        ];
        const trades = [
            { buyTime: bars[1].time, buyPrice: 105, exitTime: bars[6].time },
            { buyTime: bars[8].time, buyPrice: 106.6, exitTime: null }
        ];

        const res = evaluateHaHoldFromOriginal(bars, { trades });

        expect(res.colorByTime[bars[0].time]).toBeUndefined();
        expect(res.colorByTime[bars[1].time]).toBe('green');
        expect(res.colorByTime[bars[2].time]).toBe('green');
        expect(res.colorByTime[bars[3].time]).toBe('green');
        expect(res.colorByTime[bars[4].time]).toBeUndefined();
        expect(res.colorByTime[bars[5].time]).toBeUndefined();
        expect(res.colorByTime[bars[6].time]).toBeUndefined();
        expect(res.colorByTime[bars[7].time]).toBeUndefined();
        expect(res.colorByTime[bars[8].time]).toBe('green');
        expect(Object.values(res.colorByTime)).not.toContain('red');
        expect(res).toMatchObject({ state: 'GREEN', basis: 'BUY_PRICE', entryLevel: 106.6 });
    });

    it('an open trade above its buy price stays Green, even on red candles', () => {
        const bars = [
            bar(0, 100, 101, 99, 100.5),
            bar(1, 100.5, 103, 100.5, 102),
            bar(2, 102, 102.5, 101.5, 101.8) // red candle, low 101.5 still above the buy price
        ];
        const res = evaluateHaHoldFromOriginal(bars, { trades: [{ buyTime: bars[1].time, buyPrice: 101, exitTime: null }] });
        expect(res.colorByTime[bars[0].time]).toBeUndefined();
        expect(res.colorByTime[bars[1].time]).toBe('green');
        expect(res.colorByTime[bars[2].time]).toBe('green');
        expect(res).toMatchObject({ state: 'GREEN', basis: 'BUY_PRICE', entryLevel: 101 });
    });

    it('goes back to normal on the buy candle itself when its close falls below the buy price', () => {
        const bars = [
            bar(0, 100, 101, 99, 100.5),
            bar(1, 100.5, 103, 99.5, 100)
        ];
        const res = evaluateHaHoldFromOriginal(bars, { trades: [{ buyTime: bars[1].time, buyPrice: 102, exitTime: null }] });
        expect(res.colorByTime[bars[1].time]).toBeUndefined();
        expect(res).toMatchObject({ state: 'NORMAL', basis: 'BUY_PRICE', entryLevel: null });
    });
});

describe('haHoldTradesForSymbol', () => {
    const SYM = 'NIFTY26DEC24500CE';

    it('pairs each BUY with its SELL on the charted symbol and takes an open trade\'s price from the position', () => {
        const tradeLog = [
            { legKey: 'r1:CE', symbol: SYM, side: 'BUY', price: 100, time: at(1) },
            { legKey: 'r1:PE', symbol: 'NIFTY26DEC24500PE', side: 'BUY', price: 80, time: at(1) },
            { legKey: 'r1:CE', symbol: SYM, side: 'SELL', price: 104, time: at(4) },
            { legKey: 'r1:CE', symbol: SYM, side: 'BUY', price: 103, time: at(6) }
        ];
        const activeEntries = { 'r1:CE': { symbol: SYM, costPrice: 103.4, enteredAt: at(6) } };

        expect(haHoldTradesForSymbol(tradeLog, activeEntries, SYM.toLowerCase())).toEqual([
            { buyTime: DAY_START + 60, buyPrice: 100, exitTime: DAY_START + 4 * 60 },
            { buyTime: DAY_START + 6 * 60, buyPrice: 103.4, exitTime: null }
        ]);
    });

    it('drops a BUY with no exit and no open position, and adds an open position whose BUY row is missing', () => {
        const tradeLog = [{ legKey: 'r1', symbol: SYM, side: 'BUY', price: 100, time: at(1) }];
        expect(haHoldTradesForSymbol(tradeLog, {}, SYM)).toEqual([]);

        const activeEntries = { r2: { symbol: SYM, costPrice: 99, enteredAt: at(3) } };
        expect(haHoldTradesForSymbol([], activeEntries, SYM)).toEqual([
            { buyTime: DAY_START + 3 * 60, buyPrice: 99, exitTime: null }
        ]);
    });
});
