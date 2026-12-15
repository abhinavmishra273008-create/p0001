import { describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { evaluateIndicatorState } from '../src/accounts/indicatorEvaluator.js';
import { CentralSignalManager } from '../src/accounts/signalManager.js';
import { AlgoRuleStore } from '../src/accounts/algoRuleStore.js';

const trend = (from, step, n) => Array.from({ length: n }, (_, i) => {
    // Accelerating trend (a straight line would sit exactly on zero-lag averages like TEMA).
    const close = from + step * i + Math.sign(step) * 0.02 * i * i;
    return { time: 1700000000 + i * 60, open: close - step / 2, high: close + 1, low: close - 1, close, volume: 100 };
});
const downtrend = trend(400, -1, 120);
const uptrend = trend(100, 1, 120);

describe('evaluateIndicatorState', () => {
    it('reads Supertrend red in a downtrend and green in an uptrend', () => {
        expect(evaluateIndicatorState({ indicator: 'supertrend', candles: downtrend, direction: 'BULLISH' })).toBe(false);
        expect(evaluateIndicatorState({ indicator: 'supertrend', candles: downtrend, direction: 'BEARISH' })).toBe(true);
        expect(evaluateIndicatorState({ indicator: 'supertrend', candles: uptrend, direction: 'BULLISH' })).toBe(true);
    });

    it('agrees with the trend for every filter indicator', () => {
        for (const indicator of ['supertrend', 'psar', 'hma', 'tema', 'ema', 'sma', 'rsi', 'macd', 'bb', 'vwap', 'ichimoku']) {
            expect([indicator, evaluateIndicatorState({ indicator, candles: uptrend, direction: 'BULLISH' })]).toEqual([indicator, true]);
            expect([indicator, evaluateIndicatorState({ indicator, candles: downtrend, direction: 'BEARISH' })]).toEqual([indicator, true]);
            expect([indicator, evaluateIndicatorState({ indicator, candles: downtrend, direction: 'BULLISH' })]).toEqual([indicator, false]);
        }
    });

    it('gates on ATR minimum and above-average volume, either direction', () => {
        expect(evaluateIndicatorState({ indicator: 'atr', candles: uptrend, indicatorSettings: { atr: { period: 14, minValue: 0.5 } } })).toBe(true);
        expect(evaluateIndicatorState({ indicator: 'atr', candles: uptrend, indicatorSettings: { atr: { period: 14, minValue: 50 } }, direction: 'BEARISH' })).toBe(false);
        const quiet = uptrend.map((c) => ({ ...c, volume: 100 }));
        expect(evaluateIndicatorState({ indicator: 'volume', candles: quiet })).toBe(false);
        const spike = quiet.map((c, i) => (i === quiet.length - 2 ? { ...c, volume: 500 } : c));
        expect(evaluateIndicatorState({ indicator: 'volume', candles: spike, direction: 'BEARISH' })).toBe(true);
    });

    it('does not confirm without enough history', () => {
        expect(evaluateIndicatorState({ indicator: 'supertrend', candles: uptrend.slice(0, 3), direction: 'BULLISH' })).toBe(false);
    });
});

function harness(history) {
    const manager = new CentralSignalManager({
        accountManager: { accounts: new Map() },
        instrumentService: { getBySymbol: () => null },
        getLatestTicks: () => ({}),
        candleAggregator: { getHistory: () => history, getActiveCandle: () => null },
        indicatorStore: { getSettings: () => ({ settings: {} }) }
    });
    manager.dispatchAlgoEntry = vi.fn(async () => ({ status: 'SUBMITTED' }));
    return manager;
}

describe('entry filters in the automation', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'filters-'));
    const store = new AlgoRuleStore(path.join(dir, 'rules.json'));
    const baseRule = {
        id: 'r1', enabled: true, tradingsymbol: 'SBIN-EQ',
        entryTrigger: { mode: 'IMMEDIATE' }, exitTrigger: { mode: 'RISK_ONLY' },
        schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
    };
    const run = async (manager, rule, candles) => manager.processSingleLegScheduleAndSignal({
        rule, legKey: rule.id, candle: candles[candles.length - 1], nowMinutes: 600, tickMode: true
    });

    it('does not trade when Supertrend is red, even though the entry rule fires', async () => {
        const rule = store.normalizeRule({ ...baseRule, entryFilters: [{ indicator: 'supertrend' }] });
        const manager = harness(downtrend);
        await run(manager, rule, downtrend);
        expect(manager.dispatchAlgoEntry).not.toHaveBeenCalled();
        expect(manager.ruleStates.get('r1')).toBe('SCANNING_GREEN_ENTRY');
    });

    it('trades once Supertrend is green', async () => {
        const rule = store.normalizeRule({ ...baseRule, entryFilters: [{ indicator: 'supertrend' }] });
        const manager = harness(uptrend);
        await run(manager, rule, uptrend);
        expect(manager.dispatchAlgoEntry).toHaveBeenCalledTimes(1);
    });

    it('trades as before when the rule has no filters, and drops unknown or duplicate filters', async () => {
        const rule = store.normalizeRule({ ...baseRule, entryFilters: [{ indicator: 'nope' }, { indicator: 'rsi' }, { indicator: 'rsi' }] });
        expect(rule.entryFilters).toEqual([{ indicator: 'rsi', enabled: true }]);
        const plain = store.normalizeRule(baseRule);
        expect(plain.entryFilters).toEqual([]);
        const manager = harness(downtrend);
        await run(manager, plain, downtrend);
        expect(manager.dispatchAlgoEntry).toHaveBeenCalledTimes(1);
        rmSync(dir, { recursive: true, force: true });
    });
});
