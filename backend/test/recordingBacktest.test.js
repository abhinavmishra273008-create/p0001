import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TickRecorder } from '../src/stream/tickRecorder.js';
import {
    candlesToTicks,
    loadRecordingForReplay,
    pairTrades,
    ruleForRecording,
    runRecordingBacktest
} from '../src/automation/recordingBacktest.js';
import { DEFAULT_ALGO_RULE } from '../src/accounts/algoRuleStore.js';
import { DEFAULT_HA_HOLD_RULE } from '../src/accounts/haHoldRuleStore.js';

const SYM = 'NIFTY22DEC2625800CE';
function istMs(hhmm, sec = 0) {
    const [hh, mm] = hhmm.split(':').map(Number);
    return Date.UTC(2026, 11, 18, 0, 0, 0) + (hh * 60 + mm - 330) * 60_000 + sec * 1_000;
}
const tick = (hhmm, sec, ltp) => ({ rt: istMs(hhmm, sec) + 50, et: istMs(hhmm, sec), ltp, v: null, q: 65, sym: SYM, tok: '58678', ex: 'NFO', xt: 2 });

describe('TickRecorder on/off switch', () => {
    it('saves the switch and pinned symbols, restores them after a restart and counts recorded ticks', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'rec-state-'));
        try {
            const stateFile = path.join(dir, 'recorder-state.json');
            const recorder = new TickRecorder({ dir: path.join(dir, 'ticks'), stateFile });
            await recorder.loadState();
            expect(recorder.enabled).toBe(false);
            expect(recorder.getPinnedInstruments()).toEqual([]);

            await recorder.setEnabled(true, [{ symbol: SYM, token: '58678', exchange: 'nfo' }, { symbol: SYM }]);
            recorder.record({ symbol: SYM, token: '58678', exchange: 'NFO', exchangeType: 2 }, { ltp: 120, exchangeTimestamp: istMs('10:00') }, istMs('10:00'));
            await recorder.flush();
            expect(recorder.getState()).toMatchObject({ recording: true, recordedTicks: 1, lastTickAt: istMs('10:00') });
            expect(recorder.getPinnedInstruments()).toEqual([{ symbol: SYM, token: '58678', exchange: 'NFO' }]);

            // A server restart: a new recorder reads the saved switch.
            const restarted = new TickRecorder({ dir: path.join(dir, 'ticks'), stateFile });
            await restarted.loadState();
            expect(restarted.enabled).toBe(true);
            expect(restarted.getPinnedInstruments()).toEqual([{ symbol: SYM, token: '58678', exchange: 'NFO' }]);

            await restarted.setEnabled(false);
            expect(restarted.getPinnedInstruments()).toEqual([]);
            expect(JSON.parse(readFileSync(stateFile, 'utf8')).enabled).toBe(false);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('stays on when TICK_RECORD forces it', async () => {
        const recorder = new TickRecorder({ dir: os.tmpdir(), enabled: true });
        await recorder.setEnabled(false);
        expect(recorder.enabled).toBe(true);
    });
});

describe('recording backtest helpers', () => {
    it('moves a strike-selection rule onto the recorded contract', () => {
        const rule = ruleForRecording({
            ...DEFAULT_ALGO_RULE,
            id: 'r1',
            enabled: false,
            signalSource: 'SPOT',
            strikeSelection: { ...DEFAULT_ALGO_RULE.strikeSelection, enabled: true, optionType: 'BOTH' },
            resolvedContracts: { CE: {} },
            accountId: 'acc-2'
        }, { symbol: SYM, token: '58678', exchange: 'NFO' });
        expect(rule).toMatchObject({ id: 'r1', enabled: true, tradingsymbol: SYM, symboltoken: '58678', exchange: 'NFO', signalSource: 'CONTRACT', accountId: null });
        expect(rule.strikeSelection.enabled).toBe(false);
        expect(rule.resolvedContracts).toBeUndefined();
    });

    it('rebuilds ticks from 1-minute candles: open, low/high, high/low, close', () => {
        const t0 = Math.floor(istMs('10:00') / 1000);
        const ticks = candlesToTicks([
            { time: t0, open: 100, high: 105, low: 99, close: 104 },
            { time: t0 + 60, open: 104, high: 106, low: 101, close: 102 }
        ], { symbol: SYM, token: '1', exchange: 'NFO', exchangeType: 2 });
        expect(ticks.map((t) => t.ltp)).toEqual([100, 99, 105, 104, 104, 106, 101, 102]);
        expect(ticks.every((t, i) => i === 0 || t.rt > ticks[i - 1].rt)).toBe(true);
    });

    it('pairs buys with sells and values an open trade at the last price', () => {
        const trades = pairTrades([
            { legKey: 'a', symbol: SYM, side: 'BUY', price: 100, quantity: 65, time: 1, reason: 'ENTRY' },
            { legKey: 'a', symbol: SYM, side: 'SELL', price: 104, quantity: 65, time: 2, reason: 'SL_HIT', phase: 'NORMAL' },
            { legKey: 'a', symbol: SYM, side: 'BUY', price: 110, quantity: 65, time: 3, reason: 'ENTRY' }
        ], 108);
        expect(trades[0]).toMatchObject({ entryPrice: 100, exitPrice: 104, exitReason: 'SL_HIT', exitPhase: 'NORMAL', pnl: 260, open: false });
        expect(trades[1]).toMatchObject({ entryPrice: 110, open: true, lastPrice: 108, pnl: -130 });
    });

    it('loads a tick recording and a candle snapshot (latest day replayed, earlier days as history)', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'rec-load-'));
        try {
            const tickFile = path.join(dir, `${SYM}-2026-12-18.jsonl`);
            writeFileSync(tickFile, [tick('10:00', 5, 101), tick('10:00', 1, 100), '{torn'].map((t) => (typeof t === 'string' ? t : JSON.stringify(t))).join('\n'));
            const fromTicks = await loadRecordingForReplay({ type: 'ticks', filePath: tickFile });
            expect(fromTicks).toMatchObject({ symbol: SYM, token: '58678', exchange: 'NFO', source: 'ticks', day: '2026-12-18' });
            expect(fromTicks.ticks.map((t) => t.ltp)).toEqual([100, 101]);

            const day1 = Math.floor(istMs('10:00') / 1000) - 86_400;
            const day2 = Math.floor(istMs('10:00') / 1000);
            const snapFile = path.join(dir, 'snap.json');
            writeFileSync(snapFile, JSON.stringify({
                symbol: SYM,
                candles: [
                    { time: day1, open: 90, high: 91, low: 89, close: 90.5 },
                    { time: day2, open: 100, high: 101, low: 99, close: 100.5 }
                ]
            }));
            const fromSnap = await loadRecordingForReplay({
                type: 'recordings',
                filePath: snapFile,
                instrumentFor: () => ({ symbol: SYM, token: '58678', exchange: 'NFO', exchangeType: 2 })
            });
            expect(fromSnap).toMatchObject({ symbol: SYM, token: '58678', source: 'candles', day: '2026-12-18' });
            expect(fromSnap.ticks).toHaveLength(4);
            expect(fromSnap.seedBars.map((b) => b.time)).toEqual([day1]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('recording backtest with the real engines (worker thread)', () => {
    it('runs Algo 1 and Algo 2 on recorded ticks at their recorded times, without touching the main thread clock', async () => {
        const ticks = [
            tick('10:00', 1, 100),
            tick('10:00', 10, 102), // green candle: Algo 1 buys; HA green: Algo 2 buys
            tick('10:00', 30, 110), // HA Hold arms (102 + 5)
            tick('10:01', 5, 108),
            tick('10:01', 20, 106), // red candle: Algo 1 exits; HA Hold is holding (red ignored)
            tick('10:02', 5, 103), // HA Hold: cost level (102 + 1) -> normal
            tick('10:03', 5, 101),
            tick('10:04', 5, 90), // hard stop / red exit for anything still open
            tick('10:05', 5, 89)
        ];
        const recording = { symbol: SYM, token: '58678', exchange: 'NFO', exchangeType: 2, source: 'ticks', day: '2026-12-18', ticks, seedBars: [] };
        const seedBars = [{ time: Math.floor(istMs('09:59') / 1000), open: 100, high: 100, low: 100, close: 100 }];
        const realBefore = Date.now();

        const out = await runRecordingBacktest({
            recording,
            algo1Rule: { ...DEFAULT_ALGO_RULE, id: 'a1' },
            haHoldRule: {
                ...DEFAULT_HA_HOLD_RULE,
                id: 'h1',
                maxEntriesPerDay: 5,
                reentryDelaySec: 0,
                haHold: { stopBufferPts: 2, targetPts: 0 }
            },
            haHoldSettings: {
                risk: { ctc_enabled: true, ctc_trigger_points: 5, ctc_lock_points: 1 }
            },
            instrument: { lotSize: 65 },
            seedBars
        });

        // The worker replaced Date for 2026-12-18 10:00 IST; the main thread still has real time.
        expect(Math.abs(Date.now() - realBefore)).toBeLessThan(120_000);

        expect(out).toMatchObject({ symbol: SYM, day: '2026-12-18', source: 'ticks', ticks: ticks.length, lotSize: 65, seededBars: 1 });
        const a1 = out.algo1.trades;
        expect(a1.length).toBeGreaterThanOrEqual(1);
        expect(a1[0]).toMatchObject({ entryPrice: 102, quantity: 65, exitReason: 'ALGO_EXIT_TRIGGER', open: false });
        expect(a1[0].entryAt).toBe(istMs('10:00', 10) + 50);

        const hh = out.haHold.trades;
        expect(hh[0]).toMatchObject({ entryPrice: 102, exitPrice: 103, exitReason: 'CTC_COST_EXIT', quantity: 65, open: false });
        expect(out.haHold.events.some((e) => e.action === 'CTC_ARMED')).toBe(true);
        expect(out.haHold.events.some((e) => e.action === 'EXIT' && e.reason === 'CTC_COST_EXIT')).toBe(true);
        expect(out.algo1.notes).toEqual([]);
    }, 60_000);

    it('applies Algo 2 universal profit in % of the account capital passed to the replay', async () => {
        const ticks = [tick('10:00', 1, 100), tick('10:00', 10, 102), tick('10:00', 30, 110), tick('10:01', 5, 111), tick('10:02', 5, 112)];
        const recording = { symbol: SYM, token: '58678', exchange: 'NFO', exchangeType: 2, source: 'ticks', day: '2026-12-18', ticks, seedBars: [] };
        const out = await runRecordingBacktest({
            recording,
            haHoldRule: {
                ...DEFAULT_HA_HOLD_RULE,
                id: 'h1',
                maxEntriesPerDay: 5,
                reentryDelaySec: 0,
                haHold: { stopBufferPts: 2, targetPts: 0 }
            },
            haHoldSettings: { risk: { universal_profit_mode: 'PERCENT', universal_profit_value: 0.05 } },
            instrument: { lotSize: 65 },
            seedBars: [{ time: Math.floor(istMs('09:59') / 1000), open: 100, high: 100, low: 100, close: 100 }],
            capital: 1_000_000 // 0.05 % = ₹500 net; at 110 gross=₹520 but net=₹456 (<₹500); at 111 gross=₹585, net=₹521 >= ₹500!
        });
        expect(out.capital).toBe(1_000_000);
        expect(out.haHold.trades).toHaveLength(1);
        expect(out.haHold.trades[0]).toMatchObject({ entryPrice: 102, exitPrice: 111, exitReason: 'HA_UNIVERSAL_PROFIT', grossPnl: 585 });
        expect(out.haHold.trades[0].charges).toBeGreaterThan(60);
        expect(out.haHold.trades[0].netPnl).toBeGreaterThanOrEqual(500);
        expect(out.haHold.events.some((e) => e.action === 'UNIVERSAL_PROFIT_HIT')).toBe(true);
    }, 60_000);

    it('skips an algo that was not picked', async () => {
        const recording = { symbol: SYM, token: '58678', exchange: 'NFO', exchangeType: 2, source: 'ticks', day: '2026-12-18', ticks: [tick('10:00', 1, 100)], seedBars: [] };
        const calls = [];
        const out = await runRecordingBacktest({
            recording,
            haHoldRule: { ...DEFAULT_HA_HOLD_RULE, id: 'h1' },
            run: async (job) => { calls.push(job.algo); return { algo: job.algo, trades: [] }; }
        });
        expect(calls).toEqual(['haHold']);
        expect(out.algo1).toBeNull();
        expect(out.haHold).toEqual({ algo: 'haHold', trades: [] });
    });
});
