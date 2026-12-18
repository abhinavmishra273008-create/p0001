import { describe, expect, it } from 'vitest';
import { evaluateHaHoldTimeline, simulateHaHoldOnBars, simulateRuleOnBars } from './replaySimulator';

const DAY_START = Math.floor(Date.parse('2026-12-18T09:15:00+05:30') / 1000);
const bar = (minOffset, open, high, low, close) => ({
    time: DAY_START + minOffset * 60,
    open,
    high,
    low,
    close
});

describe('replaySimulator', () => {
    it('tracks HA Hold Green -> Red -> Green events and paper trades from Original Chart bars', () => {
        const bars = [
            bar(0, 100, 105, 100, 104),
            bar(1, 104, 104, 101, 102),
            bar(2, 102, 102, 100, 101),
            bar(3, 98, 103, 98, 102)
        ];
        const res = evaluateHaHoldTimeline(bars);
        expect(res.events.map((e) => e.type)).toEqual([
            'GREEN_START',
            'ENTRY_TOUCHED_RED',
            'GREEN_RETRIGGER'
        ]);
        expect(res.state).toBe('GREEN');
        expect(res.entryLevel).toBe(98);

        const sim = simulateHaHoldOnBars(bars, { quantity: 10 });
        expect(sim.trades).toHaveLength(1);
        expect(sim.trades[0].reason).toBe('INITIAL_STOP');
        expect(sim.openPosition).not.toBeNull();
        expect(sim.openPosition.entryLevel).toBe(98);
    });

    it('exits Algo 2 on Profit Target, re-enters on next green, and stops once Universal Profit is hit', () => {
        const bars = [
            bar(0, 100, 104, 100, 104), // BUY at 104 (initialStop 100, target 114)
            bar(1, 104, 115, 104, 114), // PROFIT_TARGET_HIT at 114 (+10 * 10 = +100)
            bar(2, 114, 118, 114, 118), // Re-entry BUY at 118 (initialStop 114, target 128)
            bar(3, 118, 129, 118, 128), // PROFIT_TARGET_HIT at 128 (+10 * 10 = +100 -> Day +200 = Universal Profit!)
            bar(4, 128, 135, 128, 134)  // Must NOT enter again after Universal Profit reached
        ];
        const sim = simulateHaHoldOnBars(bars, { quantity: 10, targetPts: 10, universalProfit: 200 });
        expect(sim.trades).toHaveLength(2);
        expect(sim.trades[0].reason).toBe('PROFIT_TARGET_HIT');
        expect(sim.trades[1].reason).toBe('UNIVERSAL_PROFIT_HIT');
        expect(sim.stats.netPnl).toBe(200);
        expect(sim.universalHit).toBe(true);
        expect(sim.openPosition).toBeNull();
    });

    it('simulates candle rule entries, SL/Target/Red exits, and P&L stats', () => {
        const bars = [
            bar(0, 100, 105, 100, 104), // BUY at 104
            bar(1, 104, 112, 104, 110), // TARGET +6 -> SELL at 110 (+6 * 10 = +60)
            bar(2, 110, 113, 110, 112), // BUY at 112
            bar(3, 112, 112, 106, 108)  // SL -5 -> SELL at 107 (-5 * 10 = -50)
        ];
        const res = simulateRuleOnBars(bars, {
            chartType: 'candle',
            stopLossPts: 5,
            targetPts: 6,
            quantity: 10,
            exitOnRed: true
        });
        expect(res.trades).toHaveLength(2);
        expect(res.trades[0].reason).toBe('TARGET_HIT');
        expect(res.trades[1].reason).toBe('SL_HIT');
        expect(res.stats.netPnl).toBe(10);
        expect(res.stats.winRate).toBe(50);
    });
});
