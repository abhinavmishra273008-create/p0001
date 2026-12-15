import { describe, expect, it } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';
import { CentralSignalManager } from '../src/accounts/signalManager.js';
import { AlgoRuleStore } from '../src/accounts/algoRuleStore.js';

function manager() {
    return new CentralSignalManager({
        accountManager: { accounts: new Map() },
        instrumentService: { getBySymbol: () => null },
        getLatestTicks: () => ({}),
        candleAggregator: { getHistory: () => [], getActiveCandle: () => null },
        indicatorStore: { getSettings: () => ({ settings: {} }) }
    });
}

const bar = (open, high, low, close, i = 0) => ({ time: 1700000000 + i * 60, open, high, low, close, volume: 1 });
const rule = (entry = {}, exit = {}) => ({
    id: 'r1',
    tradingsymbol: 'NIFTY',
    timeframe: 'ONE_MINUTE',
    chartType: 'candle',
    entryTrigger: { mode: 'NOWICK_GREEN_CLOSE', tickBufferPoints: 0, ...entry },
    exitTrigger: { mode: 'NOWICK_RED_CLOSE', tickBufferPoints: 0, ...exit }
});

describe('no-wick candle triggers', () => {
    const m = manager();

    it('enters on a closed green candle whose open is its low', () => {
        expect(m.evaluateEntry(rule(), bar(100, 106, 100, 105), false)).toBe(true);
    });

    it('does not enter when the green candle has a lower wick, is red, or is still live', () => {
        expect(m.evaluateEntry(rule(), bar(100, 106, 99, 105), false)).toBe(false);
        expect(m.evaluateEntry(rule(), bar(105, 105, 99, 100), false)).toBe(false);
        expect(m.evaluateEntry(rule(), bar(100, 106, 100, 105), true)).toBe(false);
    });

    it('allows a small lower wick within the tolerance', () => {
        expect(m.evaluateEntry(rule({ wickTolerancePoints: 1 }), bar(100, 106, 99, 105), false)).toBe(true);
        expect(m.evaluateEntry(rule({ wickTolerancePoints: 0.5 }), bar(100, 106, 99, 105), false)).toBe(false);
    });

    it('exits on a closed red candle whose open is its high, not on one with an upper wick', () => {
        expect(m.evaluateExit(rule(), bar(105, 105, 99, 100), false)).toBe(true);
        expect(m.evaluateExit(rule(), bar(105, 107, 99, 100), false)).toBe(false);
        expect(m.evaluateExit(rule(), bar(105, 105, 99, 100), true)).toBe(false);
        expect(m.evaluateExit(rule({}, { wickTolerancePoints: 2 }), bar(105, 107, 99, 100), false)).toBe(true);
    });

    it('Spot CE/PE flip with a risk-only exit mirrors to a no-wick red candle for PE', () => {
        const r = rule({}, { mode: 'RISK_ONLY' });
        expect(m.evaluateBearishSignal(r, bar(105, 105, 99, 100), false)).toBe(true);
        expect(m.evaluateBearishSignal(r, bar(105, 106, 99, 100), false)).toBe(false);
    });

    it('counts as a candle rule, so it loads candles and is not a start-time entry', () => {
        expect(m.usesCandleEntry(rule())).toBe(true);
        expect(m.usesCandleExit(rule())).toBe(true);
        expect(m.isImmediateEntry(rule())).toBe(false);
    });

    it('rule store keeps the modes and a clean tolerance', () => {
        const store = new AlgoRuleStore(path.join(mkdtempSync(path.join(os.tmpdir(), 'nowick-')), 'rules.json'));
        const n = store.normalizeRule(rule({ wickTolerancePoints: -3 }, { wickTolerancePoints: '0.5' }));
        expect(n.entryTrigger.mode).toBe('NOWICK_GREEN_CLOSE');
        expect(n.exitTrigger.mode).toBe('NOWICK_RED_CLOSE');
        expect(n.entryTrigger.wickTolerancePoints).toBe(0);
        expect(n.exitTrigger.wickTolerancePoints).toBe(0.5);
    });
});
