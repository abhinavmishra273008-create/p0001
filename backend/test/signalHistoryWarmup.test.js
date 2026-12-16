import { afterEach, describe, expect, it, vi } from 'vitest';
import { CentralSignalManager } from '../src/accounts/signalManager.js';
import { CandleAggregator } from '../src/stream/candleAggregator.js';

// The automation must judge indicators on the same past candles the chart shows.
// A history load that fails (e.g. before the broker login) has to be retried, not
// left so the signal series only holds the bars built since the server started.

const INST = { symbol: 'NIFTY 50', token: '99926000', exchange: 'NSE' };
const bars = (n) => Array.from({ length: n }, (_, i) => ({
    time: 1_700_000_000 + i * 60, open: 100 + i, high: 101 + i, low: 99 + i, close: 100.5 + i, volume: 0
}));

function harness(getCandles) {
    const candleAggregator = new CandleAggregator(null);
    candleAggregator.persistLiveCandle = async () => {};
    const historicalCandleService = { getCandles: vi.fn(getCandles) };
    const manager = new CentralSignalManager({
        accountManager: { accounts: new Map() },
        instrumentService: { getBySymbol: (s) => (s === INST.symbol ? INST : null) },
        getLatestTicks: () => ({}),
        candleAggregator,
        historicalCandleService,
        indicatorStore: { getSettings: () => ({ settings: {} }) }
    });
    manager.emitStatusThrottled = () => {};
    return { manager, candleAggregator, historicalCandleService };
}

describe('signal history warm-up', () => {
    afterEach(() => vi.useRealTimers());

    it('retries a failed load after the retry delay and then fills the series', async () => {
        let fail = true;
        const h = harness(async () => {
            if (fail) throw new Error('not logged in');
            return { candles: bars(300), stale: false };
        });
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-12-16T05:00:00Z'));

        await h.manager.ensureSignalHistory(INST, 'ONE_MINUTE');
        expect(h.candleAggregator.getHistory(INST.symbol, 'ONE_MINUTE')).toHaveLength(0);

        // Within the retry delay: no new broker call.
        await h.manager.ensureSignalHistory(INST, 'ONE_MINUTE');
        expect(h.historicalCandleService.getCandles).toHaveBeenCalledTimes(1);

        fail = false;
        vi.setSystemTime(new Date('2026-12-16T05:00:31Z'));
        await h.manager.ensureSignalHistory(INST, 'ONE_MINUTE');
        expect(h.candleAggregator.getHistory(INST.symbol, 'ONE_MINUTE')).toHaveLength(300);

        // Loaded: later candle closes do not refetch.
        vi.setSystemTime(new Date('2026-12-16T05:05:00Z'));
        await h.manager.ensureSignalHistory(INST, 'ONE_MINUTE');
        expect(h.historicalCandleService.getCandles).toHaveBeenCalledTimes(2);
    });

    it('loads history on a candle close for an indicator rule', async () => {
        const h = harness(async () => ({ candles: bars(250), stale: false }));
        const rule = {
            id: 'r1', enabled: true, tradingsymbol: INST.symbol, symboltoken: INST.token, exchange: INST.exchange,
            timeframe: 'ONE_MINUTE', chartType: 'candle',
            entryTrigger: { mode: 'INDICATOR', indicatorCondition: 'EMA_CROSS_UP' },
            exitTrigger: { mode: 'INDICATOR', indicatorCondition: 'EMA_CROSS_DOWN' },
            schedule: { startTime: '09:15', noNewEntryAfter: '15:00', squareOffTime: '15:15' }
        };
        h.manager.ruleStore = { list: async () => [rule], masterEnabled: true };
        h.manager.processSingleLegScheduleAndSignal = vi.fn(async () => {});

        const candle = { time: 1_700_000_000 + 400 * 60, open: 500, high: 501, low: 499, close: 500.5 };
        await h.manager.processCandleEvent({ type: 'candle:final', symbol: INST.symbol, interval: 'ONE_MINUTE', candle });

        expect(h.historicalCandleService.getCandles).toHaveBeenCalledWith(expect.objectContaining({
            symboltoken: INST.token, interval: 'ONE_MINUTE', allowBroker: true
        }));
        expect(h.candleAggregator.getHistory(INST.symbol, 'ONE_MINUTE').length).toBe(250);
        expect(h.manager.processSingleLegScheduleAndSignal).toHaveBeenCalled();
    });

    it('does not load history for a plain candle-colour rule on every close', async () => {
        const h = harness(async () => ({ candles: bars(250), stale: false }));
        const rule = {
            id: 'r2', enabled: true, tradingsymbol: INST.symbol, symboltoken: INST.token, exchange: INST.exchange,
            timeframe: 'ONE_MINUTE', chartType: 'candle',
            entryTrigger: { mode: 'CANDLE_GREEN_CLOSE' }, exitTrigger: { mode: 'CANDLE_RED_CLOSE' },
            schedule: { startTime: '09:15', noNewEntryAfter: '15:00', squareOffTime: '15:15' }
        };
        h.manager.ruleStore = { list: async () => [rule], masterEnabled: true };
        h.manager.processSingleLegScheduleAndSignal = vi.fn(async () => {});
        const candle = { time: 1_700_000_000, open: 500, high: 501, low: 499, close: 500.5 };
        await h.manager.processCandleEvent({ type: 'candle:final', symbol: INST.symbol, interval: 'ONE_MINUTE', candle });
        expect(h.historicalCandleService.getCandles).not.toHaveBeenCalled();
    });
});
