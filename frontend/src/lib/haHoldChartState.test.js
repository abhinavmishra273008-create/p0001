import { describe, expect, it } from 'vitest';
import { evaluateHaHoldFromOriginal } from './haHoldChartState';

// 2026-12-18 09:15 IST in UTC seconds
const DAY_START = Math.floor(Date.parse('2026-12-18T09:15:00+05:30') / 1000);
const bar = (minOffset, open, high, low, close) => ({
    time: DAY_START + minOffset * 60,
    open,
    high,
    low,
    close
});

describe('evaluateHaHoldFromOriginal', () => {
    it('colors Green from initial green trade, holds Green above entry level, switches Red on touch, and re-triggers Green on next green trade', () => {
        const bars = [
            // Previous day bar (ignored)
            { time: DAY_START - 86400, open: 90, high: 95, low: 90, close: 95 },
            // 09:15 red before first green trade -> IDLE (no override)
            bar(0, 102, 102, 100, 100),
            // 09:16 green trade starts -> GREEN, entryLevel = 100
            bar(1, 100, 106, 100, 105),
            // 09:17 red candle on original chart, but low 102 > 100 -> stays GREEN
            bar(2, 105, 105, 102, 103),
            // 09:18 touches entryLevel 100 (low = 100) -> switches to RED
            bar(3, 103, 103, 100, 101),
            // 09:19 red candle -> stays RED
            bar(4, 101, 101, 97, 98),
            // 09:20 new green trade triggers -> GREEN, new entryLevel = 98
            bar(5, 98, 104, 98, 103),
            // 09:21 dips to 99 (> 98) -> stays GREEN
            bar(6, 103, 103, 99, 100),
            // 09:22 touches 98 (low = 97.5 <= 98) -> switches to RED
            bar(7, 100, 100, 97.5, 98)
        ];

        const res = evaluateHaHoldFromOriginal(bars);

        expect(res.colorByTime[bars[0].time]).toBeUndefined();
        expect(res.colorByTime[bars[1].time]).toBeUndefined();
        expect(res.colorByTime[bars[2].time]).toBe('green');
        expect(res.colorByTime[bars[3].time]).toBe('green');
        expect(res.colorByTime[bars[4].time]).toBe('red');
        expect(res.colorByTime[bars[5].time]).toBe('red');
        expect(res.colorByTime[bars[6].time]).toBe('green');
        expect(res.colorByTime[bars[7].time]).toBe('green');
        expect(res.colorByTime[bars[8].time]).toBe('red');
        expect(res.state).toBe('RED');
        expect(res.entryLevel).toBeNull();
    });

    it('exposes the active entryLevel while state is GREEN', () => {
        const bars = [
            bar(0, 100, 105, 100, 104),
            bar(1, 104, 104, 101, 102)
        ];
        const res = evaluateHaHoldFromOriginal(bars);
        expect(res.state).toBe('GREEN');
        expect(res.entryLevel).toBe(100);
        expect(res.colorByTime[bars[0].time]).toBe('green');
        expect(res.colorByTime[bars[1].time]).toBe('green');
    });
});
