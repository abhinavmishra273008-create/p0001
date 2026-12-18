// INDICATOR_CANDLE_CONFIRM: enter the instant the indicator is bullish AND the forming candle is
// green; exit by exitLogic on the bearish / red pair. Driven by hand-built ticks through the real
// candle builder, signal manager, risk service and paper broker (test/helpers/automationRig.js).
import { afterEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRig, istMs } from './helpers/automationRig.js';
import { CandleAggregator } from '../src/stream/candleAggregator.js';
import { CentralSignalManager, confirmLogLine } from '../src/accounts/signalManager.js';
import { indicatorState } from '../src/accounts/indicatorEvaluator.js';
import { AlgoRuleStore, validateRule } from '../src/accounts/algoRuleStore.js';
import { cloneDefaultIndicatorSettings } from '../../shared/indicators/defaults.js';

let rig;
afterEach(() => {
    rig?.close();
    rig = null;
    delete process.env.ALGO_DEBUG;
});

const SYM = 'SBIN-EQ';
const CONFIRM = { mode: 'INDICATOR_CANDLE_CONFIRM', tickBufferPoints: 0 };
const t = (sec, ms = 0, hhmm = '09:30') => istMs(hhmm, sec, ms);

/** `n` closed one-minute bars before `endHHMM`, moving `step` a bar (1 = Supertrend green). */
function trendBars(endHHMM, { from = 100, n = 40, step = 1 } = {}) {
    const end = istMs(endHHMM) / 1000;
    return Array.from({ length: n }, (_, i) => {
        const close = from + step * i;
        const open = close - step / 2;
        return { time: end - (n - i) * 60, open, high: Math.max(open, close) + 0.5, low: Math.min(open, close) - 0.5, close, volume: 100 };
    });
}

/** Load past candles into the candle builder as the broker history would; returns the last close. */
function seed(r, opts = {}, symbol = SYM, endHHMM = '09:30') {
    const bars = trendBars(endHHMM, opts);
    vi.setSystemTime(istMs(endHHMM));
    r.aggregator.seedFromHistory(symbol, 'ONE_MINUTE', bars);
    return bars[bars.length - 1].close;
}

/** Supertrend state on the series the rule reads right now (forming candle included). */
const stNow = (r, symbol = SYM) => indicatorState({
    indicator: 'supertrend',
    candles: r.manager.buildIndicatorSeries(symbol, 'ONE_MINUTE', r.aggregator.getActiveCandle(symbol, 'ONE_MINUTE')),
    indicatorSettings: r.settings
});
const sides = (r) => r.orders().map((o) => o.side);
const watch = (r) => {
    const decisions = [];
    r.manager.on('algo:decision', (d) => decisions.push(d));
    return decisions;
};

describe('INDICATOR_CANDLE_CONFIRM entries', () => {
    it('confirm_entry_fires_on_the_exact_tick_supertrend_green_and_candle_green', async () => {
        rig = createRig();
        const last = seed(rig);
        await rig.start({ entryTrigger: CONFIRM, exitTrigger: { mode: 'RISK_ONLY' }, confirmIndicator: 'supertrend' });
        await rig.tick(SYM, last, t(1)); // first tick: open = close, a doji
        expect(stNow(rig)).toBe('bullish');
        expect(rig.orders()).toHaveLength(0);
        await rig.tick(SYM, last + 0.05, t(2)); // first green tick
        expect(rig.orders()).toEqual([{ side: 'BUY', symbol: SYM, price: last + 0.05 }]);
    });

    it('confirm_insufficient_history_never_enters', async () => {
        rig = createRig();
        await rig.start({ entryTrigger: CONFIRM, exitTrigger: { mode: 'RISK_ONLY' } });
        const decisions = watch(rig);
        await rig.tick(SYM, 100, t(1));
        await rig.tick(SYM, 101, t(5)); // green, but Supertrend has no value (needs ATR(10))
        await rig.clock(t(60, 300));
        await rig.tick(SYM, 101, istMs('09:31', 1));
        await rig.tick(SYM, 102, istMs('09:31', 5));
        expect(rig.orders()).toHaveLength(0);
        const skip = decisions.find((d) => d.reason === 'WAITING_FOR_INDICATOR');
        expect(skip.trigger).toMatchObject({ colour: 'green', candleOk: true, indicatorOk: false, indicator: { name: 'supertrend', state: 'neutral' } });
    });

    it('confirm_neutral_candle_does_not_enter', async () => {
        rig = createRig();
        const last = seed(rig);
        await rig.start({ entryTrigger: CONFIRM, exitTrigger: { mode: 'RISK_ONLY' } });
        await rig.tick(SYM, last, t(1)); // open: close = open
        await rig.tick(SYM, last - 0.3, t(2)); // red
        await rig.tick(SYM, last, t(3)); // back to the open: neutral again
        expect(stNow(rig)).toBe('bullish');
        expect(rig.orders()).toHaveLength(0);
        await rig.tick(SYM, last + 0.05, t(4)); // green
        expect(rig.orders()).toHaveLength(1);
    });

    it('confirm_existing_entry_filters_still_apply_on_top', async () => {
        rig = createRig();
        const last = seed(rig); // every past bar has the average volume: the volume filter says no
        await rig.start({ entryTrigger: CONFIRM, exitTrigger: { mode: 'RISK_ONLY' }, entryFilters: [{ indicator: 'volume', enabled: true }] });
        const decisions = watch(rig);
        await rig.tick(SYM, last, t(1));
        await rig.tick(SYM, last + 0.05, t(2));
        expect(rig.orders()).toHaveLength(0);
        expect(decisions.some((d) => d.reason === 'FILTER_BLOCKED' && d.trigger?.fires === true)).toBe(true);
    });

    it('confirm_entry_and_exit_are_evaluated_on_the_close_event_too', async () => {
        rig = createRig();
        const last = seed(rig);
        await rig.start({ entryTrigger: CONFIRM, exitTrigger: CONFIRM, exitLogic: 'CANDLE_ONLY', allowSameCandleReentry: true, reentryDelaySec: 2 });
        await rig.tick(SYM, last, t(1));
        await rig.tick(SYM, last + 0.05, t(2)); // entry
        await rig.tick(SYM, last - 0.05, t(57)); // red: exit (candle only)
        await rig.tick(SYM, last + 0.1, t(58)); // green + bullish again, but within the 2 s delay
        expect(sides(rig)).toEqual(['BUY', 'SELL']);
        await rig.clock(t(60, 300)); // the clock closes the green candle 3.3 s after the exit
        expect(sides(rig)).toEqual(['BUY', 'SELL', 'BUY']);
    });
});

describe('INDICATOR_CANDLE_CONFIRM exits', () => {
    async function inPosition(exitLogic, extra = {}) {
        rig = createRig(extra.rig);
        const last = seed(rig);
        await rig.start({ entryTrigger: CONFIRM, exitTrigger: CONFIRM, exitLogic, ...extra.rule });
        await rig.tick(SYM, last, t(1));
        await rig.tick(SYM, last + 0.05, t(2));
        expect(sides(rig)).toEqual(['BUY']);
        return last;
    }

    it('confirm_exit_and_holds_on_a_red_candle_while_supertrend_is_green', async () => {
        const last = await inPosition('AND');
        const decisions = watch(rig);
        await rig.tick(SYM, last - 0.5, t(10)); // red candle
        expect(stNow(rig)).toBe('bullish');
        expect(sides(rig)).toEqual(['BUY']);
        const wait = decisions.find((d) => d.side === 'EXIT' && d.reason === 'WAITING_FOR_INDICATOR');
        expect(wait.trigger).toMatchObject({ colour: 'red', candleOk: true, indicatorOk: false, exitLogic: 'AND', indicator: { name: 'supertrend', state: 'bullish' } });
    });

    it('confirm_exit_or_exits_on_the_red_tick', async () => {
        const last = await inPosition('OR');
        await rig.tick(SYM, last - 0.5, t(10)); // red candle, Supertrend still green
        expect(stNow(rig)).toBe('bullish');
        expect(rig.orders()[1]).toEqual({ side: 'SELL', symbol: SYM, price: last - 0.5 });
    });

    it('confirm_exit_and_exits_on_the_tick_both_turn', async () => {
        const last = await inPosition('AND');
        await rig.tick(SYM, last - 0.5, t(10)); // red only: hold
        expect(sides(rig)).toEqual(['BUY']);
        await rig.tick(SYM, last - 9, t(20)); // far below the band: Supertrend red too
        expect(stNow(rig)).toBe('bearish');
        expect(rig.orders()[1]).toEqual({ side: 'SELL', symbol: SYM, price: last - 9 });
    });

    it('confirm_exit_indicator_only_ignores_the_candle', async () => {
        const last = await inPosition('INDICATOR_ONLY');
        await rig.tick(SYM, last - 0.5, t(10)); // red, Supertrend green: hold
        expect(sides(rig)).toEqual(['BUY']);
        await rig.clock(t(60, 300));
        // Next candle gaps down below the band: a doji (open = close), Supertrend red -> exit.
        await rig.tick(SYM, last - 20, istMs('09:31', 1));
        expect(stNow(rig)).toBe('bearish');
        expect(sides(rig)).toEqual(['BUY', 'SELL']);
    });

    it.each(['AND', 'CANDLE_ONLY'])('confirm_neutral_candle_does_not_exit_with_%s', async (logic) => {
        const last = await inPosition(logic);
        await rig.clock(t(60, 300));
        await rig.tick(SYM, last - 20, istMs('09:31', 1)); // gap down: open = close (neutral), Supertrend red
        expect(stNow(rig)).toBe('bearish');
        expect(sides(rig)).toEqual(['BUY']);
        await rig.tick(SYM, last - 20.05, istMs('09:31', 2)); // now red: exits
        expect(sides(rig)).toEqual(['BUY', 'SELL']);
    });
});

describe('INDICATOR_CANDLE_CONFIRM follows the tick state exactly', () => {
    // Documented behaviour: the rule reads the forming candle on every tick. Supertrend can
    // turn red on one tick and green again on a later tick of the same candle; the trades follow
    // those tick states. The closed candle may then show no flip at all on the chart.
    it('confirm_flip_mid_candle_exits_and_same_candle_reentry_stays_blocked_by_default', async () => {
        rig = createRig();
        const last = seed(rig);
        await rig.start({ entryTrigger: CONFIRM, exitTrigger: CONFIRM, exitLogic: 'AND' });
        const decisions = watch(rig);
        await rig.tick(SYM, last, t(1));
        await rig.tick(SYM, last + 0.05, t(2)); // entry
        await rig.tick(SYM, last - 9, t(20)); // Supertrend red + red candle: exit on this tick
        expect(stNow(rig)).toBe('bearish');
        await rig.tick(SYM, last + 0.5, t(30)); // Supertrend green + green candle again
        expect(stNow(rig)).toBe('bullish');
        expect(sides(rig)).toEqual(['BUY', 'SELL']);
        expect(decisions.some((d) => d.reason === 'SAME_CANDLE')).toBe(true);
        await rig.clock(t(60, 300));
        const closed = rig.finals.at(-1);
        expect(closed.close > closed.open).toBe(true); // closed green: no flip visible on the chart
        await rig.tick(SYM, last + 0.5, istMs('09:31', 1));
        await rig.tick(SYM, last + 0.6, istMs('09:31', 2)); // next candle: enters again
        expect(sides(rig)).toEqual(['BUY', 'SELL', 'BUY']);
    });

    it('confirm_flip_mid_candle_and_back_trades_both_ticks_when_same_candle_reentry_is_on', async () => {
        rig = createRig();
        const last = seed(rig);
        await rig.start({ entryTrigger: CONFIRM, exitTrigger: CONFIRM, exitLogic: 'AND', allowSameCandleReentry: true, reentryDelaySec: 0 });
        await rig.tick(SYM, last, t(1));
        await rig.tick(SYM, last + 0.05, t(2)); // entry
        await rig.tick(SYM, last - 9, t(20)); // flips red: exit
        await rig.tick(SYM, last + 0.5, t(30)); // flips back green: re-entry on this tick
        expect(rig.orders()).toEqual([
            { side: 'BUY', symbol: SYM, price: last + 0.05 },
            { side: 'SELL', symbol: SYM, price: last - 9 },
            { side: 'BUY', symbol: SYM, price: last + 0.5 }
        ]);
    });

    it('confirm_never_enters_on_the_tick_a_stop_loss_exited', async () => {
        rig = createRig({ risk: { sl_enabled: true, sl_points: 0.5 } });
        const last = seed(rig);
        await rig.start({ entryTrigger: CONFIRM, exitTrigger: { mode: 'RISK_ONLY' }, allowSameCandleReentry: true, reentryDelaySec: 0 });
        const decisions = watch(rig);
        await rig.tick(SYM, last, t(1));
        await rig.tick(SYM, last + 2, t(2)); // entry at last + 2
        await rig.tick(SYM, last + 1.4, t(3)); // stop loss; candle still green, Supertrend green
        expect(sides(rig)).toEqual(['BUY', 'SELL']);
        expect(decisions.some((d) => d.reason === 'EXITED_THIS_TICK')).toBe(true);
        await rig.tick(SYM, last + 1.45, t(4)); // the next tick may enter
        expect(sides(rig)).toEqual(['BUY', 'SELL', 'BUY']);
    });
});

describe('INDICATOR_CANDLE_CONFIRM on option legs', () => {
    const settings = cloneDefaultIndicatorSettings();
    function legManager(aggregator) {
        const manager = new CentralSignalManager({
            accountManager: { accounts: new Map() },
            instrumentService: { getBySymbol: () => null },
            getLatestTicks: () => ({}),
            candleAggregator: aggregator,
            indicatorStore: { getSettings: () => ({ settings }) }
        });
        manager.getSpotInstrumentForUnderlying = () => ({ symbol: 'NIFTY', token: '99926000' });
        manager.legPositionVanished = () => false;
        manager.dispatchAlgoEntry = vi.fn(async (rule, candle, { legKey }) => {
            manager.ruleStates.set(legKey, 'IN_POSITION');
            return { status: 'SUBMITTED' };
        });
        manager.dispatchAlgoExit = vi.fn(async (rule, reason, acc, candle, { legKey }) => {
            manager.ruleStates.set(legKey, 'SCANNING_GREEN_ENTRY');
            return { status: 'SUBMITTED' };
        });
        return manager;
    }
    const legRule = (signalSource) => ({
        id: 's', enabled: true, timeframe: 'ONE_MINUTE', chartType: 'candle', signalSource,
        strikeSelection: { enabled: true, underlying: 'NIFTY', optionType: 'BOTH' },
        schedule: { startTime: '09:15', noNewEntryAfter: '15:00', squareOffTime: '15:15' },
        entryTrigger: CONFIRM, exitTrigger: CONFIRM, exitLogic: 'AND', confirmIndicator: 'supertrend'
    });
    const pair = { CE: { symbol: 'CE1', token: '1' }, PE: { symbol: 'PE1', token: '2' } };
    const entered = (m, leg) => m.dispatchAlgoEntry.mock.calls.filter((c) => c[2].legKey === `s:${leg}`).length;
    const exited = (m, leg) => m.dispatchAlgoExit.mock.calls.filter((c) => c[4].legKey === `s:${leg}`).length;
    /** Candle builder holding `bars` for `symbol`; the forming bar is the minute after them. */
    function builder(symbol, bars) {
        const agg = new CandleAggregator(mkdtempSync(path.join(os.tmpdir(), 'confirm-legs-')));
        const now = vi.spyOn(Date, 'now').mockReturnValue(istMs('09:30'));
        agg.seedFromHistory(symbol, 'ONE_MINUTE', bars);
        now.mockRestore();
        return agg;
    }
    const forming = (open, close) => ({ time: istMs('09:30') / 1000, open, high: Math.max(open, close), low: Math.min(open, close), close, volume: 0 });

    it('confirm_pe_mirror_on_spot_source', async () => {
        // Index falling (Supertrend red): a red index candle enters the PE, never the CE.
        const down = trendBars('09:30', { from: 24000, step: -5 });
        const lastDown = down.at(-1).close;
        const m = legManager(builder('NIFTY', down));
        const run = (candle) => m.processSpotDualLeg({ rule: legRule('SPOT'), pair, candle, nowMinutes: 600, tickMode: true, eventSymbol: 'NIFTY', eventToken: '99926000' });
        await run(forming(lastDown, lastDown + 1)); // green index candle while Supertrend is red
        expect(entered(m, 'PE') + entered(m, 'CE')).toBe(0);
        await run(forming(lastDown, lastDown - 1)); // red index candle + Supertrend red
        expect(entered(m, 'PE')).toBe(1);
        expect(entered(m, 'CE')).toBe(0);

        // Index rising (Supertrend green) with both legs open: a green candle exits the PE (the
        // mirror of red + bearish), the CE stays; a red candle alone exits nothing with AND.
        const up = trendBars('09:30', { from: 24000, step: 5 });
        const lastUp = up.at(-1).close;
        const m2 = legManager(builder('NIFTY', up));
        m2.ruleStates.set('s:CE', 'IN_POSITION');
        m2.ruleStates.set('s:PE', 'IN_POSITION');
        const run2 = (candle) => m2.processSpotDualLeg({ rule: legRule('SPOT'), pair, candle, nowMinutes: 600, tickMode: true, eventSymbol: 'NIFTY', eventToken: '99926000' });
        await run2(forming(lastUp, lastUp - 1)); // red index candle, Supertrend green
        expect(exited(m2, 'CE') + exited(m2, 'PE')).toBe(0);
        await run2(forming(lastUp, lastUp + 1)); // green + Supertrend green
        expect(exited(m2, 'PE')).toBe(1);
        expect(exited(m2, 'CE')).toBe(0);
    });

    it('confirm_contract_source_reads_each_legs_own_chart_as_written', async () => {
        // PE premium rising (its own Supertrend green) + green PE candle = buy the PE.
        const peUp = trendBars('09:30', { from: 100, step: 1 });
        const m = legManager(builder('PE1', peUp));
        const last = peUp.at(-1).close;
        const runPe = (candle) => m.processSingleLegScheduleAndSignal({
            rule: legRule('CONTRACT'), legKey: 's:PE', optionType: 'PE', preResolvedContract: pair.PE,
            signalSymbolOverride: 'PE1', candle: { ...candle, symbol: 'PE1' }, nowMinutes: 600, tickMode: true
        });
        await runPe(forming(last, last - 0.5)); // red PE candle: not the mirror, no entry
        expect(entered(m, 'PE')).toBe(0);
        await runPe(forming(last, last + 0.5)); // green PE candle + PE Supertrend green
        expect(entered(m, 'PE')).toBe(1);
    });

    it('confirm_spot_source_with_vwap_or_obv_is_refused', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'confirm-store-'));
        try {
            const store = new AlgoRuleStore(path.join(dir, 'rules.json'));
            for (const confirmIndicator of ['vwap', 'obv']) {
                await expect(store.saveRule({ ...legRule('SPOT'), confirmIndicator })).rejects.toThrow(/index \(spot\) candles have none/);
            }
            // The same indicators are fine on option contract candles (they have volume).
            await expect(store.saveRule({ ...legRule('CONTRACT'), confirmIndicator: 'vwap' })).resolves.toMatchObject({ confirmIndicator: 'vwap' });
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('INDICATOR_CANDLE_CONFIRM settings', () => {
    it('confirm_rule_settings_validate_and_default', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'confirm-settings-'));
        try {
            const store = new AlgoRuleStore(path.join(dir, 'rules.json'));
            const base = { id: 'x', tradingsymbol: 'SBIN-EQ', entryTrigger: CONFIRM, exitTrigger: CONFIRM };
            expect(store.normalizeRule(base)).toMatchObject({ confirmIndicator: 'supertrend', exitLogic: 'AND', entryTrigger: { mode: 'INDICATOR_CANDLE_CONFIRM' }, exitTrigger: { mode: 'INDICATOR_CANDLE_CONFIRM' } });
            expect(validateRule({ ...base, confirmIndicator: 'atr' })[0]).toMatch(/ATR has no bullish or bearish side/);
            expect(validateRule({ ...base, confirmIndicator: 'volume' })[0]).toMatch(/Volume has no bullish or bearish side/);
            expect(validateRule({ ...base, exitLogic: 'XOR' })[0]).toMatch(/Unknown exit logic/);
            await expect(store.saveRule({ ...base, confirmIndicator: 'atr' })).rejects.toMatchObject({ statusCode: 400 });
            for (const exitLogic of ['AND', 'OR', 'INDICATOR_ONLY', 'CANDLE_ONLY']) {
                expect((await store.saveRule({ ...base, exitLogic, confirmIndicator: 'macd' })).exitLogic).toBe(exitLogic);
            }
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('INDICATOR_CANDLE_CONFIRM logging and speed', () => {
    it('confirm_decision_log_has_time_price_candle_indicator_and_exit_logic', async () => {
        rig = createRig();
        const last = seed(rig);
        await rig.start({ entryTrigger: CONFIRM, exitTrigger: CONFIRM, exitLogic: 'OR' });
        const decisions = watch(rig);
        await rig.tick(SYM, last, t(1));
        await rig.tick(SYM, last + 0.05, t(2, 345));
        await rig.tick(SYM, last - 0.5, t(10));
        const entry = decisions.find((d) => d.action === 'ENTRY');
        const exit = decisions.find((d) => d.action === 'EXIT');
        expect(entry.trigger).toMatchObject({
            mode: 'INDICATOR_CANDLE_CONFIRM', side: 'ENTRY', colour: 'green',
            bar: { open: last, close: last + 0.05 }, indicator: { name: 'supertrend', state: 'bullish', trend: 1 }
        });
        expect(confirmLogLine(entry)).toMatch(new RegExp(`^09:30:02\\.345 IST \\| ENTRY r1 SBIN-EQ \\| price ${last + 0.05} \\| candle O${last} H${last + 0.05} L${last} C${last + 0.05} green \\| supertrend bullish \\(trend up line [0-9.]+\\) \\| -> INDICATOR_CANDLE_CONFIRM SUBMITTED$`));
        expect(confirmLogLine(exit)).toMatch(/ EXIT r1 SBIN-EQ .* red \| supertrend bullish .* \| exitLogic OR \| -> ALGO_EXIT_TRIGGER SUBMITTED$/);
    });

    it('confirm_debug_logs_every_tick_one_condition_true_and_reports_one_skip_per_candle', async () => {
        rig = createRig();
        const last = seed(rig);
        await rig.start({ entryTrigger: CONFIRM, exitTrigger: { mode: 'RISK_ONLY' } });
        process.env.ALGO_DEBUG = 'true';
        const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
        const decisions = watch(rig);
        try {
            await rig.tick(SYM, last, t(1)); // Supertrend green, candle neutral (open = close)
            await rig.tick(SYM, last - 0.2, t(2)); // Supertrend green, candle red
            await rig.tick(SYM, last - 0.3, t(3)); // again
            const lines = debug.mock.calls.map((c) => String(c[0])).filter((s) => s.includes('NO_ENTRY'));
            expect(lines).toHaveLength(3); // one per tick
            expect(lines[0]).toMatch(/neutral \| supertrend bullish .* -> WAITING_FOR_CANDLE/);
            expect(lines[1]).toMatch(/red \| supertrend bullish .* -> WAITING_FOR_CANDLE/);
            expect(decisions.filter((d) => d.reason === 'WAITING_FOR_CANDLE')).toHaveLength(1);
        } finally {
            debug.mockRestore();
        }
    });

    it('confirm_tick_evaluation_is_incremental_and_under_5ms', async () => {
        rig = createRig();
        // A long history (the candle builder keeps up to 2500 bars).
        const last = seed(rig, { n: 2400, step: 0.01 });
        await rig.start({ entryTrigger: CONFIRM, exitTrigger: CONFIRM, exitLogic: 'AND', confirmIndicator: 'ichimoku' });
        await rig.tick(SYM, last, istMs('09:30', 0, 500)); // first look builds the tracker once (2400 bars)
        expect(rig.manager.getConfirmStats().rebuilds).toBe(1);
        rig.manager.resetConfirmStats();
        for (let i = 1; i < 300; i += 1) {
            const minute = 30 + Math.floor(i / 60);
            await rig.tick(SYM, last + Math.sin(i / 7), istMs(`09:${minute}`, i % 60));
        }
        const stats = rig.manager.getConfirmStats();
        expect(stats.evals).toBeGreaterThan(290);
        expect(stats.rebuilds).toBe(0); // every tick and close stepped the last bar only
        expect(stats.mismatches).toBe(0); // and equalled a full recompute at every candle close
        expect(stats.p50Ms).toBeLessThan(1);
        expect(stats.p99Ms).toBeLessThan(5);
    });
});
