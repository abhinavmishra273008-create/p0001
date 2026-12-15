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
    entryTrigger: { mode: 'NOWICK_GREEN_TICK', tickBufferPoints: 0, ...entry },
    exitTrigger: { mode: 'NOWICK_RED_TICK', tickBufferPoints: 0, ...exit }
});

const LIVE = true;
const CLOSE = false;

describe('no-wick candle triggers (live)', () => {
    const m = manager();

    it('enters live on a green candle with no wicks: open = low and close = high', () => {
        expect(m.evaluateEntry(rule(), bar(100, 101, 100, 101), LIVE)).toBe(true);
    });

    it('does not enter with either wick, on a red or flat candle, or on the close event', () => {
        expect(m.evaluateEntry(rule(), bar(100, 106, 99, 106), LIVE)).toBe(false); // lower wick
        expect(m.evaluateEntry(rule(), bar(100, 106, 100, 105), LIVE)).toBe(false); // upper wick (pulled back from high)
        expect(m.evaluateEntry(rule(), bar(105, 105, 100, 100), LIVE)).toBe(false); // red
        expect(m.evaluateEntry(rule(), bar(100, 100, 100, 100), LIVE)).toBe(false); // flat
        expect(m.evaluateEntry(rule(), bar(100, 106, 100, 106), CLOSE)).toBe(false);
    });

    it('allows both wicks within the tolerance', () => {
        expect(m.evaluateEntry(rule({ wickTolerancePoints: 1 }), bar(100, 106, 99, 105), LIVE)).toBe(true);
        expect(m.evaluateEntry(rule({ wickTolerancePoints: 1 }), bar(100, 106, 99, 104), LIVE)).toBe(false);
    });

    it('exits live on a red candle with no wicks: open = high and close = low', () => {
        expect(m.evaluateExit(rule(), bar(105, 105, 104, 104), LIVE)).toBe(true);
        expect(m.evaluateExit(rule(), bar(105, 107, 99, 99), LIVE)).toBe(false); // upper wick
        expect(m.evaluateExit(rule(), bar(105, 105, 99, 100), LIVE)).toBe(false); // lower wick (bounced off low)
        expect(m.evaluateExit(rule(), bar(105, 105, 99, 99), CLOSE)).toBe(false);
        expect(m.evaluateExit(rule({}, { wickTolerancePoints: 2 }), bar(105, 107, 99, 100), LIVE)).toBe(true);
    });

    it('Spot CE/PE flip with a risk-only exit mirrors to a live no-wick red candle for PE', () => {
        const r = rule({}, { mode: 'RISK_ONLY' });
        expect(m.evaluateBearishSignal(r, bar(105, 105, 100, 100), LIVE)).toBe(true);
        expect(m.evaluateBearishSignal(r, bar(105, 106, 100, 100), LIVE)).toBe(false);
        expect(m.evaluateBearishSignal(r, bar(105, 105, 99, 100), LIVE)).toBe(false);
    });

    it('counts as a candle rule, so it loads candles and is not a start-time entry', () => {
        expect(m.usesCandleEntry(rule())).toBe(true);
        expect(m.usesCandleExit(rule())).toBe(true);
        expect(m.isImmediateEntry(rule())).toBe(false);
    });

    it('rule store moves old close-based no-wick rules to live', () => {
        const store = new AlgoRuleStore(path.join(mkdtempSync(path.join(os.tmpdir(), 'nowick-')), 'rules.json'));
        const n = store.normalizeRule(rule({ mode: 'NOWICK_GREEN_CLOSE' }, { mode: 'NOWICK_RED_CLOSE' }));
        expect(n.entryTrigger.mode).toBe('NOWICK_GREEN_TICK');
        expect(n.exitTrigger.mode).toBe('NOWICK_RED_TICK');
    });

    it('rule store keeps the modes and a clean tolerance', () => {
        const store = new AlgoRuleStore(path.join(mkdtempSync(path.join(os.tmpdir(), 'nowick-')), 'rules.json'));
        const n = store.normalizeRule(rule({ wickTolerancePoints: -3 }, { wickTolerancePoints: '0.5' }));
        expect(n.entryTrigger.mode).toBe('NOWICK_GREEN_TICK');
        expect(n.exitTrigger.mode).toBe('NOWICK_RED_TICK');
        expect(n.entryTrigger.wickTolerancePoints).toBe(0);
        expect(n.exitTrigger.wickTolerancePoints).toBe(0.5);
    });
});
