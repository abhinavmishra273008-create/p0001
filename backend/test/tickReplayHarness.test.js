// STEP 1: tick recorder, the shared live pipeline, and the replay engine built on it.
import { afterEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { TickRecorder, readTickFile } from '../src/stream/tickRecorder.js';
import { AutomationPipeline } from '../src/automation/automationPipeline.js';
import { runReplay } from '../src/automation/replayEngine.js';
import { BASE_RULE, createRig, istMs } from './helpers/automationRig.js';

const dirs = [];
const tmp = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'replay-test-'));
    dirs.push(dir);
    return dir;
};
afterEach(() => {
    vi.useRealTimers();
    while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
});

const SBIN = { symbol: 'SBIN-EQ', token: '3045', exchange: 'NSE', exchangeType: 1 };
const rec = (ltp, et, extra = {}) => ({ rt: et + 40, et, ltp, v: null, sym: 'SBIN-EQ', tok: '3045', ex: 'NSE', xt: 1, ...extra });

describe('tick recorder', () => {
    it('harness_recorder_writes_one_jsonl_line_per_raw_tick', async () => {
        const dir = tmp();
        const recorder = new TickRecorder({ dir, enabled: true });
        recorder.record(SBIN, { ltp: 801.5, exchangeTimestamp: istMs('09:30', 1), volume: 12_000, lastTradedQty: 5, sequenceNumber: 7 }, istMs('09:30', 1, 45));
        recorder.record(SBIN, { ltp: 801.6, exchangeTimestamp: istMs('09:30', 2), volume: 12_010 }, istMs('09:30', 2, 30));
        await recorder.flush();
        const files = readdirSync(dir);
        expect(files).toEqual(['SBIN-EQ-2026-12-16.jsonl']);
        const lines = readFileSync(path.join(dir, files[0]), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
        expect(lines[0]).toMatchObject({ et: istMs('09:30', 1), rt: istMs('09:30', 1, 45), ltp: 801.5, v: 12_000, sym: 'SBIN-EQ', tok: '3045' });
        expect(await readTickFile(path.join(dir, files[0]))).toHaveLength(2);
    });

    it('harness_recorder_is_off_unless_the_flag_is_set', async () => {
        const dir = tmp();
        const recorder = new TickRecorder({ dir, enabled: false });
        recorder.record(SBIN, { ltp: 801.5, exchangeTimestamp: istMs('09:30', 1) }, istMs('09:30', 1));
        await recorder.flush();
        expect(readdirSync(dir)).toEqual([]);
    });
});

describe('live pipeline (server.js and replay share it)', () => {
    it('harness_pipeline_finishes_a_close_exit_before_the_next_candles_ticks', async () => {
        const rig = createRig();
        try {
            await rig.start({ entryTrigger: { mode: 'CANDLE_GREEN_TICK' }, exitTrigger: { mode: 'CANDLE_RED_CLOSE' } });
            // Use the pipeline instead of the rig's own wiring.
            rig.aggregator.removeAllListeners();
            const pipeline = new AutomationPipeline({ candleAggregator: rig.aggregator, signalManager: rig.manager, riskService: rig.riskService });
            pipeline.start();
            const feed = async (ltp, ms) => {
                vi.setSystemTime(ms);
                pipeline.ingestTick(rig.master.getBySymbol('SBIN-EQ'), { ltp, exchangeTimestamp: ms }, ms);
            };
            await feed(100, istMs('09:30', 1));
            await feed(101, istMs('09:30', 5));
            await pipeline.idle();
            expect(rig.orders()).toHaveLength(1);
            await feed(99, istMs('09:30', 58)); // red candle: exits on its close
            await pipeline.idle();
            const placeOrder = rig.paperBroker.placeOrder.bind(rig.paperBroker);
            rig.paperBroker.placeOrder = async (...args) => { await new Promise((r) => setTimeout(r, 50)); return placeOrder(...args); };
            // Next candle's first ticks arrive while the close exit is still at the broker.
            await feed(99, istMs('09:31', 0, 100)); // closes 09:30 by tick -> exit order (slow)
            await feed(99.5, istMs('09:31', 0, 200)); // green: must be judged after the exit is done
            await pipeline.idle();
            expect(rig.orders().map((o) => o.side)).toEqual(['BUY', 'SELL', 'BUY']);
        } finally {
            rig.close();
        }
    });

    it('harness_pipeline_reports_a_closed_candle_that_changed_after_the_close', async () => {
        const rig = createRig();
        try {
            await rig.start({ enabled: false });
            rig.aggregator.removeAllListeners();
            const pipeline = new AutomationPipeline({ candleAggregator: rig.aggregator, signalManager: rig.manager });
            pipeline.start();
            const mismatches = [];
            pipeline.on('candle:mismatch', (m) => mismatches.push(m));
            const ref = rig.master.getBySymbol('SBIN-EQ');
            vi.setSystemTime(istMs('09:30', 1));
            pipeline.ingestTick(ref, { ltp: 100, exchangeTimestamp: istMs('09:30', 1) });
            rig.aggregator.flushDueCandles(istMs('09:31', 0, 300));
            await pipeline.idle();
            expect(mismatches).toEqual([]);
            // Chart history that disagrees with the automation's closed candle.
            const chart = [{ time: istMs('09:30') / 1000, open: 100, high: 100.5, low: 100, close: 100 }];
            expect(pipeline.compareChartCandles('SBIN-EQ', 'ONE_MINUTE', chart)).toHaveLength(1);
            expect(mismatches).toHaveLength(1);
        } finally {
            rig.close();
        }
    });
});

describe('replay engine', () => {
    it('harness_replay_outputs_candles_transitions_and_decisions', async () => {
        const ticks = [
            rec(100, istMs('09:30', 1)), rec(101, istMs('09:30', 20)), rec(100.5, istMs('09:30', 50)), // green candle
            rec(100.5, istMs('09:31', 2)), rec(100, istMs('09:31', 40)), // red candle
            rec(100, istMs('09:32', 3)), rec(100, istMs('09:32', 30)) // doji
        ];
        const result = await runReplay({
            ticks,
            rules: [{ ...BASE_RULE, entryTrigger: { mode: 'CANDLE_GREEN_CLOSE' }, exitTrigger: { mode: 'CANDLE_RED_CLOSE' } }],
            settings: { risk: {} },
            workDir: tmp(),
            untilMs: istMs('09:34')
        });
        expect(result.candles.map((c) => [c.ist, c.open, c.high, c.low, c.close, c.color])).toEqual([
            ['09:30', 100, 101, 100, 100.5, 'green'],
            ['09:31', 100.5, 100.5, 100, 100, 'red'],
            ['09:32', 100, 100, 100, 100, 'neutral']
        ]);
        const entry = result.decisions.find((d) => d.action === 'ENTRY');
        const exit = result.decisions.find((d) => d.action === 'EXIT');
        // Close rules act at the boundary (+ close grace), not on the next tick.
        expect(entry.at).toBeLessThan(istMs('09:31', 1));
        expect(entry.candle).toMatchObject({ time: istMs('09:30') / 1000, close: 100.5 });
        expect(exit.at).toBeLessThan(istMs('09:32', 1));
        expect(result.orders.map((o) => o.side)).toEqual(['BUY', 'SELL']);
        expect(result.transitions.map((t) => t.to)).toEqual(expect.arrayContaining(['SCANNING_GREEN_ENTRY', 'ENTERING', 'IN_POSITION', 'EXITING']));
        expect(result.transitions.every((t) => t.reason)).toBe(true);
        expect(result.mismatches).toEqual([]);
    });
});
