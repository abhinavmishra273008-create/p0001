// STEP 3: when entries / exits fire, driven by hand-built ticks through the real modules.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { performance } from 'node:perf_hooks';
import { createRig, istMs } from './helpers/automationRig.js';

let rig;
afterEach(() => rig?.close());

/** n one-minute bars from `startHHMM`, each one red (open p, close p - step). */
async function buildRedBars(r, startMinute, n, { price = 200, step = 1, volume = null } = {}) {
    let p = price;
    let cum = 0;
    for (let i = 0; i < n; i += 1) {
        const m = startMinute + i;
        const hhmm = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
        const v = volume ? { volume: cum } : {};
        await r.tick('SBIN-EQ', p, istMs(hhmm, 1), v);
        cum += volume || 0;
        await r.tick('SBIN-EQ', p - step, istMs(hhmm, 30), volume ? { volume: cum } : {});
        p -= step;
    }
    await r.clock(istMs('00:00') + (startMinute + n) * 60_000 + 300);
    return { price: p, cum };
}

describe('tick modes fire on the tick that satisfies the rule', () => {
    it('timing_green_tick_enters_on_the_first_green_tick', async () => {
        rig = createRig();
        await rig.start({ entryTrigger: { mode: 'CANDLE_GREEN_TICK' }, exitTrigger: { mode: 'RISK_ONLY' } });
        await rig.tick('SBIN-EQ', 100, istMs('09:30', 1));
        await rig.tick('SBIN-EQ', 100, istMs('09:30', 2)); // doji: neither colour
        await rig.tick('SBIN-EQ', 99.95, istMs('09:30', 3)); // red
        expect(rig.orders()).toHaveLength(0);
        await rig.tick('SBIN-EQ', 100.05, istMs('09:30', 4)); // first green tick
        expect(rig.orders()).toEqual([{ side: 'BUY', symbol: 'SBIN-EQ', price: 100.05 }]);
    });

    it('timing_red_tick_exit_fires_on_the_first_red_tick', async () => {
        rig = createRig();
        await rig.start({ entryTrigger: { mode: 'CANDLE_GREEN_TICK' }, exitTrigger: { mode: 'CANDLE_RED_TICK_START' } });
        await rig.tick('SBIN-EQ', 100, istMs('09:30', 1));
        await rig.tick('SBIN-EQ', 101, istMs('09:30', 2));
        await rig.tick('SBIN-EQ', 100, istMs('09:31', 1)); // new candle opens at 100
        await rig.tick('SBIN-EQ', 100, istMs('09:31', 2));
        expect(rig.orders()).toHaveLength(1);
        await rig.tick('SBIN-EQ', 99.95, istMs('09:31', 3));
        expect(rig.orders().map((o) => `${o.side}@${o.price}`)).toEqual(['BUY@101', 'SELL@99.95']);
    });
});

describe('close modes fire once, at the boundary, on the closed candle', () => {
    it('timing_close_mode_fires_at_the_clock_close_without_a_next_tick', async () => {
        rig = createRig();
        await rig.start({ entryTrigger: { mode: 'CANDLE_GREEN_CLOSE' }, exitTrigger: { mode: 'RISK_ONLY' } });
        await rig.tick('SBIN-EQ', 100, istMs('09:30', 1));
        await rig.tick('SBIN-EQ', 101, istMs('09:30', 40));
        await rig.clock(istMs('09:30', 59, 900));
        expect(rig.orders()).toHaveLength(0); // still forming
        await rig.clock(istMs('09:31', 0, 300));
        expect(rig.orders()).toEqual([{ side: 'BUY', symbol: 'SBIN-EQ', price: 101 }]);
        await rig.clock(istMs('09:31', 0, 900));
        expect(rig.orders()).toHaveLength(1);
    });

    it('timing_close_check_never_waits_on_a_broker_history_refetch', async () => {
        const historicalCandleService = { getCandles: vi.fn(() => new Promise(() => {})) }; // broker hangs
        rig = createRig({ historicalCandleService });
        await rig.start({ entryTrigger: { mode: 'INDICATOR', indicatorCondition: 'EMA_CROSS_UP' }, exitTrigger: { mode: 'RISK_ONLY' } });
        // History loaded earlier today, but the contract only has 50 bars (< 200).
        vi.setSystemTime(istMs('09:00'));
        rig.manager.historyWarmState.set('SBIN-EQ:ONE_MINUTE', { at: Date.now(), day: '2026-12-16', ok: true });
        historicalCandleService.getCandles.mockClear();
        await rig.tick('SBIN-EQ', 100, istMs('09:30', 1));
        const started = performance.now();
        await rig.clock(istMs('09:31', 0, 300));
        expect(performance.now() - started).toBeLessThan(1_000);
        expect(historicalCandleService.getCandles).not.toHaveBeenCalled();
    }, 15_000);

    it('timing_unloaded_history_skips_the_decision_instead_of_waiting', async () => {
        const historicalCandleService = { getCandles: vi.fn(() => new Promise(() => {})) };
        rig = createRig({ historicalCandleService });
        await rig.start({ entryTrigger: { mode: 'INDICATOR', indicatorCondition: 'EMA_CROSS_UP' }, exitTrigger: { mode: 'RISK_ONLY' } });
        const decisions = [];
        rig.manager.on('algo:decision', (d) => decisions.push(d));
        await rig.tick('SBIN-EQ', 100, istMs('09:30', 1));
        const started = performance.now();
        await rig.clock(istMs('09:31', 0, 300));
        expect(performance.now() - started).toBeLessThan(1_000);
        expect(decisions.some((d) => d.action === 'SKIP' && d.reason === 'HISTORY_NOT_LOADED')).toBe(true);
    }, 15_000);
});

describe('entry filters read the same bar as the signal', () => {
    it('timing_filter_bar_closed_reads_the_last_closed_candle', async () => {
        rig = createRig();
        await rig.start({
            entryTrigger: { mode: 'CANDLE_GREEN_TICK' }, exitTrigger: { mode: 'RISK_ONLY' },
            entryFilters: [{ indicator: 'rsi', enabled: true }], filterBar: 'closed'
        });
        const { price } = await buildRedBars(rig, 9 * 60 + 21, 20); // RSI(14) of closed bars = 0
        // A big green forming candle pushes the forming-bar RSI above 50.
        await rig.tick('SBIN-EQ', price, istMs('09:41', 1));
        await rig.tick('SBIN-EQ', price + 60, istMs('09:41', 5));
        expect(rig.orders()).toHaveLength(0);
    });

    it('timing_filter_bar_forming_reads_the_forming_candle', async () => {
        rig = createRig();
        await rig.start({
            entryTrigger: { mode: 'CANDLE_GREEN_TICK' }, exitTrigger: { mode: 'RISK_ONLY' },
            entryFilters: [{ indicator: 'rsi', enabled: true }], filterBar: 'forming'
        });
        const { price } = await buildRedBars(rig, 9 * 60 + 21, 20);
        await rig.tick('SBIN-EQ', price, istMs('09:41', 1));
        await rig.tick('SBIN-EQ', price + 60, istMs('09:41', 5));
        expect(rig.orders()).toHaveLength(1);
    });

    it('timing_volume_filter_on_a_close_judges_the_candle_that_just_closed', async () => {
        rig = createRig();
        await rig.start({
            entryTrigger: { mode: 'CANDLE_GREEN_CLOSE' }, exitTrigger: { mode: 'RISK_ONLY' },
            entryFilters: [{ indicator: 'volume', enabled: true }]
        });
        const { price, cum } = await buildRedBars(rig, 9 * 60 + 21, 20, { volume: 100 });
        // Green candle with 5x the average volume; the candle before it was average.
        await rig.tick('SBIN-EQ', price, istMs('09:41', 1), { volume: cum });
        await rig.tick('SBIN-EQ', price + 1, istMs('09:41', 30), { volume: cum + 500 });
        await rig.clock(istMs('09:42', 0, 300));
        expect(rig.orders()).toHaveLength(1);
    });

    it('timing_clock_start_time_entry_still_checks_entry_filters', async () => {
        rig = createRig();
        await rig.start({
            entryTrigger: { mode: 'IMMEDIATE' }, exitTrigger: { mode: 'RISK_ONLY' },
            entryFilters: [{ indicator: 'rsi', enabled: true }],
            schedule: { startTime: '09:45', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
        });
        await buildRedBars(rig, 9 * 60 + 21, 20); // before start: RSI 0
        await rig.clock(istMs('09:45', 1));
        await rig.clock(istMs('09:45', 2));
        expect(rig.orders()).toHaveLength(0);
    });
});

describe('use live candle: one cross, one trade', () => {
    it('timing_live_cross_is_counted_once_per_candle', async () => {
        rig = createRig({ indicator: { useLiveCandle: true }, risk: { sl_enabled: true, sl_points: 1 } });
        rig.settings.ema = { ...rig.settings.ema, lines: [{ id: 'ema1', period: 3, enabled: true }, { id: 'ema2', period: 50, enabled: false }] };
        await rig.start({
            entryTrigger: { mode: 'INDICATOR', indicatorCondition: 'EMA_CROSS_UP' }, exitTrigger: { mode: 'RISK_ONLY' },
            allowSameCandleReentry: true, reentryDelaySec: 0
        });
        const { price } = await buildRedBars(rig, 9 * 60 + 21, 6);
        await rig.tick('SBIN-EQ', price, istMs('09:27', 1));
        await rig.tick('SBIN-EQ', price + 5, istMs('09:27', 5)); // close crosses above EMA(3): entry
        expect(rig.orders()).toHaveLength(1);
        await rig.tick('SBIN-EQ', price + 3.5, istMs('09:27', 10)); // stop loss (1 pt) exits
        expect(rig.orders()).toHaveLength(2);
        await rig.tick('SBIN-EQ', price + 6, istMs('09:27', 20)); // still the same cross on the same candle
        await rig.clock(istMs('09:28', 0, 300)); // and the close of that candle
        expect(rig.orders()).toHaveLength(2);
    });
});

describe('order latency is measured', () => {
    it('timing_decision_logs_tick_to_order_latency', async () => {
        rig = createRig();
        await rig.start({ entryTrigger: { mode: 'CANDLE_GREEN_TICK' }, exitTrigger: { mode: 'RISK_ONLY' } });
        const decisions = [];
        rig.manager.on('algo:decision', (d) => decisions.push(d));
        await rig.tick('SBIN-EQ', 100, istMs('09:30', 1));
        await rig.tick('SBIN-EQ', 100.5, istMs('09:30', 2));
        const entry = decisions.find((d) => d.action === 'ENTRY');
        expect(entry).toBeTruthy();
        expect(entry.latencyMs).toBeGreaterThanOrEqual(0);
        expect(entry.candle).toMatchObject({ open: 100, close: 100.5 });
    });
});
