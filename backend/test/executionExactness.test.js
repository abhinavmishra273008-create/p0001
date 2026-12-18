import { describe, expect, it, vi } from 'vitest';
import { CandleAggregator } from '../src/stream/candleAggregator.js';
import { CentralSignalManager, mirrorIndicatorCondition } from '../src/accounts/signalManager.js';

const T0 = Date.UTC(2026, 11, 15, 4, 0, 0); // 09:30:00 IST, a minute boundary

describe('candles close on the clock', () => {
    it('closes the 1-minute candle at the minute, without waiting for the next tick', () => {
        const agg = new CandleAggregator('unused');
        agg.persistLiveCandle = async () => {};
        const finals = [];
        agg.on('candle:final', (e) => { if (e.interval === 'ONE_MINUTE') finals.push(e.candle); });
        const now = vi.spyOn(Date, 'now');
        try {
            now.mockReturnValue(T0 + 10_000);
            agg.processTick({ symbol: 'NIFTY' }, { ltp: 100, exchangeTimestamp: T0 + 10_000 });
            now.mockReturnValue(T0 + 50_000);
            agg.processTick({ symbol: 'NIFTY' }, { ltp: 104, exchangeTimestamp: T0 + 50_000 });
            agg.flushDueCandles(T0 + 59_900);
            expect(finals).toHaveLength(0);
            agg.flushDueCandles(T0 + 60_300);
            expect(finals).toHaveLength(1);
            expect(finals[0]).toMatchObject({ time: T0 / 1000, open: 100, close: 104 });

            // A late tick for the closed minute is dropped: the closed candle stays exactly as
            // the rules saw it and the chart drew it, and it never re-signals.
            now.mockReturnValue(T0 + 60_400);
            agg.processTick({ symbol: 'NIFTY' }, { ltp: 99, exchangeTimestamp: T0 + 59_950 });
            agg.flushDueCandles(T0 + 70_000);
            expect(finals).toHaveLength(1);
            // The late packet (0.45s delay) did not push the close clock back.
            expect(agg.clockOffsetMs).toBeLessThan(100);
            expect(agg.getHistory('NIFTY', 'ONE_MINUTE').at(-1)).toMatchObject({ low: 100, close: 104 });
            expect(agg.lateTicksDropped).toBe(1);
            expect(agg.getActiveCandle('NIFTY', 'ONE_MINUTE')).toBeNull();
        } finally {
            now.mockRestore();
        }
    });

    it('follows exchange time when the local clock is ahead', () => {
        const agg = new CandleAggregator('unused');
        agg.persistLiveCandle = async () => {};
        const finals = [];
        agg.on('candle:final', (e) => { if (e.interval === 'ONE_MINUTE') finals.push(e.candle); });
        const now = vi.spyOn(Date, 'now');
        try {
            now.mockReturnValue(T0 + 52_000); // local clock 2s ahead of the exchange
            agg.processTick({ symbol: 'NIFTY' }, { ltp: 100, exchangeTimestamp: T0 + 50_000 });
            agg.flushDueCandles(T0 + 61_000); // exchange is only at :59
            expect(finals).toHaveLength(0);
            agg.flushDueCandles(T0 + 62_300);
            expect(finals).toHaveLength(1);
        } finally {
            now.mockRestore();
        }
    });
});

describe('broker history never overwrites the forming candle', () => {
    it('keeps the live high/low when a stale broker snapshot of the current minute arrives', () => {
        const agg = new CandleAggregator('unused');
        agg.persistLiveCandle = async () => {};
        const updates = [];
        agg.on('candle:update', (e) => { if (e.interval === 'ONE_MINUTE') updates.push({ ...e.candle }); });
        const now = vi.spyOn(Date, 'now');
        try {
            const minute = T0 / 1000;
            now.mockReturnValue(T0 + 1_000);
            agg.processTick({ symbol: 'NIFTY' }, { ltp: 25968.2, exchangeTimestamp: T0 + 1_000 });
            now.mockReturnValue(T0 + 2_000);
            agg.processTick({ symbol: 'NIFTY' }, { ltp: 25968.7, exchangeTimestamp: T0 + 2_000 }); // no-wick green
            // Chart loads history: broker's current minute is a first-second snapshot.
            const stale = [{ time: minute - 60, open: 1, high: 2, low: 1, close: 2 }, { time: minute, open: 25968.2, high: 25968.2, low: 25968.2, close: 25968.2 }];
            agg.reconcileWithBroker('NIFTY', 'ONE_MINUTE', stale);
            agg.seedFromHistory('NIFTY', 'ONE_MINUTE', stale);
            now.mockReturnValue(T0 + 2_400);
            agg.processTick({ symbol: 'NIFTY' }, { ltp: 25967.75, exchangeTimestamp: T0 + 2_400 });
            const live = updates.at(-1);
            expect(live).toMatchObject({ open: 25968.2, high: 25968.7, low: 25967.75, close: 25967.75 });
            // So the exit rule (no-wick red: open = high) does NOT fire on this candle.
            const m = spotManager();
            const rule = { id: 'x', timeframe: 'ONE_MINUTE', chartType: 'candle', entryTrigger: { mode: 'NOWICK_GREEN_TICK' }, exitTrigger: { mode: 'NOWICK_RED_TICK' } };
            expect(m.evaluateExit(rule, live, true)).toBe(false);
            // Past candles still take the broker's values.
            expect(agg.getHistory('NIFTY', 'ONE_MINUTE').find((c) => c.time === minute - 60)).toMatchObject({ open: 1, close: 2 });
        } finally {
            now.mockRestore();
        }
    });

    it('seeds the forming candle from the broker only when no tick has built it yet', () => {
        const agg = new CandleAggregator('unused');
        const now = vi.spyOn(Date, 'now');
        try {
            now.mockReturnValue(T0 + 30_000);
            agg.seedFromHistory('NIFTY', 'ONE_MINUTE', [{ time: T0 / 1000, open: 100, high: 103, low: 99, close: 101 }]);
            expect(agg.getActiveCandle('NIFTY', 'ONE_MINUTE')).toMatchObject({ open: 100, high: 103, low: 99 });
        } finally {
            now.mockRestore();
        }
    });
});

function spotManager() {
    const manager = new CentralSignalManager({
        accountManager: { accounts: new Map() },
        instrumentService: { getBySymbol: () => null },
        getLatestTicks: () => ({}),
        indicatorStore: { getSettings: () => ({ settings: {} }) }
    });
    manager.getSpotInstrumentForUnderlying = () => ({ symbol: 'NIFTY', token: '99926000' });
    manager.legPositionVanished = () => false;
    manager.dispatchAlgoEntry = vi.fn(async (rule, candle, { legKey }) => { manager.ruleStates.set(legKey, 'IN_POSITION'); });
    manager.dispatchAlgoExit = vi.fn(async (rule, reason, acc, candle, { legKey }) => { manager.ruleStates.set(legKey, 'SCANNING_GREEN_ENTRY'); });
    return manager;
}

const spotRule = (entry, exit) => ({
    id: 's',
    enabled: true,
    timeframe: 'ONE_MINUTE',
    chartType: 'candle',
    signalSource: 'SPOT',
    strikeSelection: { enabled: true, underlying: 'NIFTY', optionType: 'BOTH' },
    schedule: { startTime: '09:15', noNewEntryAfter: '15:00', squareOffTime: '15:15' },
    entryTrigger: { tickBufferPoints: 0, ...entry },
    exitTrigger: { tickBufferPoints: 0, ...exit }
});
const pair = { CE: { symbol: 'CE1', token: '1' }, PE: { symbol: 'PE1', token: '2' } };
const run = (m, rule, candle, tickMode) => m.processSpotDualLeg({ rule, pair, candle, nowMinutes: 600, tickMode, eventSymbol: 'NIFTY', eventToken: '99926000' });
const bar = (open, high, low, close, i = 0) => ({ time: 1700000000 + i * 60, open, high, low, close });
const entered = (m, leg) => m.dispatchAlgoEntry.mock.calls.filter((c) => c[2].legKey === `s:${leg}`).length;
const exited = (m, leg) => m.dispatchAlgoExit.mock.calls.filter((c) => c[4].legKey === `s:${leg}`).length;

describe('Spot CE/PE flip follows the rules exactly', () => {
    it('PE enters by the mirrored ENTRY rule (live no-wick red), not by the exit rule', async () => {
        const m = spotManager();
        const rule = spotRule({ mode: 'NOWICK_GREEN_TICK' }, { mode: 'CANDLE_RED_CLOSE' });
        await run(m, rule, bar(105, 106, 100, 101), false); // red close: exit rule shape, not an entry
        expect(entered(m, 'PE')).toBe(0);
        await run(m, rule, bar(105, 106, 100, 100, 1), true); // live red with an upper wick
        expect(entered(m, 'PE')).toBe(0);
        await run(m, rule, bar(105, 105, 104, 104, 2), true); // live red, open = high, close = low
        expect(entered(m, 'PE')).toBe(1);
        expect(entered(m, 'CE')).toBe(0);
    });

    it('PE exits by the mirrored EXIT rule, CE by the exit rule (both live no-wick)', async () => {
        const m = spotManager();
        const rule = spotRule({ mode: 'NOWICK_GREEN_TICK' }, { mode: 'NOWICK_RED_TICK' });
        m.ruleStates.set('s:PE', 'IN_POSITION');
        m.ruleStates.set('s:CE', 'IN_POSITION');
        await run(m, rule, bar(100, 103, 99, 103), true); // green but has a lower wick
        expect(exited(m, 'PE')).toBe(0);
        await run(m, rule, bar(100, 103, 100, 103, 1), true); // live green, open = low, close = high
        expect(exited(m, 'PE')).toBe(1);
        expect(exited(m, 'CE')).toBe(0);
        await run(m, rule, bar(100, 100, 97, 97, 2), true); // live red, open = high, close = low
        expect(exited(m, 'CE')).toBe(1);
    });

    it('CE enters on the live tick, without waiting for the close', async () => {
        const m = spotManager();
        const rule = spotRule({ mode: 'NOWICK_GREEN_TICK' }, { mode: 'NOWICK_RED_TICK' });
        await run(m, rule, bar(100, 104, 100, 104), false); // the close event is not used
        expect(entered(m, 'CE')).toBe(0);
        await run(m, rule, bar(100, 104, 100, 104, 1), true);
        expect(entered(m, 'CE')).toBe(1);
        expect(entered(m, 'PE')).toBe(0);
    });

    it('a closed candle that lands while an order is in flight is checked right after, not skipped', async () => {
        const m = spotManager();
        const rule = spotRule({ mode: 'CANDLE_GREEN_TICK' }, { mode: 'CANDLE_RED_CLOSE' });
        m.ruleStates.set('s:CE', 'IN_POSITION');
        m.inFlightRules.add('s:CE');
        await run(m, rule, bar(103, 104, 99, 100), false);
        expect(exited(m, 'CE')).toBe(0);
        m.releaseLeg('s:CE');
        await new Promise((r) => setTimeout(r, 5));
        expect(exited(m, 'CE')).toBe(1);
    });
});

describe('single PE on spot candles', () => {
    it('buys PE on a red spot candle and exits it on a green one', () => {
        const m = spotManager();
        const rule = { ...spotRule({ mode: 'CANDLE_GREEN_CLOSE' }, { mode: 'CANDLE_RED_CLOSE' }), strikeSelection: { enabled: true, underlying: 'NIFTY', optionType: 'PE' } };
        const dir = m.legDirection(rule, 'PE');
        expect(dir).toBe('BEARISH');
        expect(m.evaluateEntry(rule, bar(105, 106, 99, 100), false, 's', null, dir)).toBe(true);
        expect(m.evaluateEntry(rule, bar(100, 106, 99, 105), false, 's', null, dir)).toBe(false);
        expect(m.evaluateExit(rule, bar(100, 106, 99, 105), false, null, dir)).toBe(true);
        expect(m.legDirection({ ...rule, signalSource: 'CONTRACT' }, 'PE')).toBe('BULLISH');
    });
});

describe('indicator mirror', () => {
    it('maps every condition to its opposite', () => {
        expect(mirrorIndicatorCondition('SMA_CROSS_UP')).toBe('SMA_CROSS_DOWN');
        expect(mirrorIndicatorCondition('RSI_OVERBOUGHT_CROSS_DOWN')).toBe('RSI_OVERSOLD_CROSS_UP');
        expect(mirrorIndicatorCondition('BB_UPPER_BREAKOUT')).toBe('BB_LOWER_BREAKDOWN');
        expect(mirrorIndicatorCondition('PSAR_SELL')).toBe('PSAR_BUY');
    });
});

describe('live automated orders fill immediately', () => {
    it('prices LIMIT orders through the market by 1%, on the 0.05 tick', async () => {
        const { marketableLimitPrice } = await import('../src/accounts/signalManager.js');
        expect(marketableLimitPrice(150, 'BUY')).toBe(151.5);
        expect(marketableLimitPrice(150, 'SELL')).toBe(148.5);
        expect(marketableLimitPrice(123.45, 'BUY')).toBe(124.7); // 124.6845 -> next tick up
        expect(marketableLimitPrice(123.45, 'SELL')).toBe(122.2); // 122.2155 -> tick down
        expect(marketableLimitPrice(0.05, 'SELL')).toBe(0.05);
    });
});
