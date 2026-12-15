import { describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { autoBoxSize, lineBreakBars, pointFigureBars, renkoBars, sanitizeChartParams } from '../../shared/indicators/chartTypes.js';
import { CentralSignalManager } from '../src/accounts/signalManager.js';
import { AlgoRuleStore } from '../src/accounts/algoRuleStore.js';

const candles = (closes, volume = 100) => closes.map((close, i) => ({ time: 1765770300 + i * 60, open: close, high: close + 0.5, low: close - 0.5, close, volume }));
const isGreen = (b) => b.close > b.open;
const ascendingUnique = (bars) => bars.every((b, i) => i === 0 || b.time > bars[i - 1].time);

describe('Renko', () => {
    it('makes one brick per box moved, several in one candle if needed', () => {
        const bars = renkoBars(candles([100, 101, 104.2]), 1);
        expect(bars.map((b) => [b.open, b.close])).toEqual([[100, 101], [101, 102], [102, 103], [103, 104]]);
        expect(ascendingUnique(bars)).toBe(true);
        expect(bars.every(isGreen)).toBe(true);
    });

    it('needs two boxes against the trend to reverse', () => {
        const oneBack = renkoBars(candles([100, 103, 102.1]), 1);
        expect(oneBack.every(isGreen)).toBe(true);
        const twoBack = renkoBars(candles([100, 103, 101]), 1);
        expect(twoBack.at(-1)).toMatchObject({ open: 102, close: 101 });
    });

    it('sits on a fixed grid, so bricks do not depend on where history starts', () => {
        const full = renkoBars(candles([100.3, 101.7, 103.4, 105.1, 104.2, 102.6, 103.9, 106.8]), 1);
        const late = renkoBars(candles([103.4, 105.1, 104.2, 102.6, 103.9, 106.8]), 1);
        const tops = (bars) => bars.slice(-2).map((b) => [b.open, b.close]);
        expect(tops(late)).toEqual(tops(full));
    });
});

describe('Line Break', () => {
    it('continues the trend on a new extreme and reverses only past the last 3 lines', () => {
        const bars = lineBreakBars(candles([100, 102, 104, 106, 108, 105, 103, 101.5]), 3);
        // up lines to 108; 105 / 103 stay above the lowest low of the last 3 lines (102); 101.5 breaks it
        expect(bars.filter(isGreen).length).toBe(4);
        expect(bars.at(-1)).toMatchObject({ open: 106, close: 101.5 });
        expect(ascendingUnique(bars)).toBe(true);
    });

    it('1-line break reverses on a close beyond the last line', () => {
        expect(isGreen(lineBreakBars(candles([100, 102, 104, 103]), 1).at(-1))).toBe(true);
        expect(lineBreakBars(candles([100, 102, 104, 101.9]), 1).at(-1)).toMatchObject({ open: 102, close: 101.9 });
    });
});

describe('Point & Figure', () => {
    it('builds X and O columns with a 3-box reversal', () => {
        const bars = pointFigureBars(candles([100, 101, 103, 105, 104, 103, 101.5, 100, 99, 101, 102.4]), 1, 3);
        expect(bars.map((b) => (isGreen(b) ? 'X' : 'O'))).toEqual(['X', 'O', 'X']);
        expect(bars[0]).toMatchObject({ low: 100, high: 105 });
        expect(bars[1]).toMatchObject({ high: 104, low: 99 });
        expect(bars[2]).toMatchObject({ low: 100, high: 102 });
        expect(ascendingUnique(bars)).toBe(true);
    });

    it('a smaller move than the reversal does not start a new column', () => {
        const bars = pointFigureBars(candles([100, 105, 103]), 1, 3);
        expect(bars).toHaveLength(1);
    });
});

describe('settings', () => {
    it('auto box size is about 0.1% of price, rounded to a tidy step', () => {
        expect(autoBoxSize(candles([25931]))).toBe(25);
        expect(autoBoxSize(candles([150]))).toBe(0.2);
        expect(autoBoxSize(candles([1000]))).toBe(1);
    });

    it('clamps bad values back to defaults', () => {
        expect(sanitizeChartParams({ renkoBoxSize: -5, lineBreakLines: 0, pnfBoxSize: 2.5, pnfReversal: 99 }))
            .toEqual({ renkoBoxSize: 0, lineBreakLines: 3, pnfBoxSize: 2.5, pnfReversal: 3 });
    });
});

describe('automation on price-driven charts', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pricecharts-'));
    const store = new AlgoRuleStore(path.join(dir, 'rules.json'));
    const manager = (history) => new CentralSignalManager({
        accountManager: { accounts: new Map() },
        instrumentService: { getBySymbol: () => null },
        getLatestTicks: () => ({}),
        candleAggregator: { getHistory: () => history, getActiveCandle: () => null },
        indicatorStore: { getSettings: () => ({ settings: {} }) }
    });

    it('a rule on Renko reads the last brick: green brick = green candle', () => {
        const rule = store.normalizeRule({ id: 'r', tradingsymbol: 'X', chartType: 'renko', chartParams: { renkoBoxSize: 1 } });
        expect(rule.chartType).toBe('renko');
        expect(rule.chartParams.renkoBoxSize).toBe(1);
        // candles end slightly red, but the last Renko brick is up
        const history = candles([100, 101, 102, 103, 102.6]);
        const m = manager(history);
        const { activeBar } = m.getChartSeriesAndBar(rule, history.at(-1));
        expect(isGreen(activeBar)).toBe(true);
        expect(m.isBullishBar('renko', activeBar, null, 0)).toBe(true);
    });

    it('no brick yet means no signal (and no crash)', () => {
        const rule = store.normalizeRule({ id: 'r2', tradingsymbol: 'X', chartType: 'renko', chartParams: { renkoBoxSize: 50 } });
        const history = candles([100, 100.5, 101]);
        const m = manager(history);
        const { activeBar, prevBar } = m.getChartSeriesAndBar(rule, history.at(-1));
        expect(activeBar).toBeNull();
        expect(m.isBullishBar('renko', activeBar, prevBar, 0)).toBe(false);
        expect(m.isBearishBar('renko', activeBar, prevBar, 0)).toBe(false);
    });

    it('loads past candles for a start-time rule that has entry filters', async () => {
        const getCandles = vi.fn(async () => ({ candles: candles(Array.from({ length: 80 }, (_, i) => 100 + i)) }));
        const m = new CentralSignalManager({
            accountManager: { accounts: new Map() },
            instrumentService: { getBySymbol: (s) => ({ symbol: s, token: '1', exchange: 'NSE' }) },
            getLatestTicks: () => ({}),
            candleAggregator: { getHistory: () => [], getActiveCandle: () => null, seedHistory: vi.fn(), mergeHistory: vi.fn() },
            historicalCandleService: { getCandles },
            subscribeSymbol: vi.fn()
        });
        const rule = store.normalizeRule({
            id: 'r3', enabled: true, tradingsymbol: 'SBIN-EQ', entryTrigger: { mode: 'IMMEDIATE' }, exitTrigger: { mode: 'RISK_ONLY' },
            entryFilters: [{ indicator: 'supertrend' }]
        });
        await m.prepareRuleData(rule);
        expect(getCandles).toHaveBeenCalled();
        expect(getCandles.mock.calls[0][0].allowBroker).toBe(true);
        rmSync(dir, { recursive: true, force: true });
    });
});
