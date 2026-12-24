import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    TickRecorder,
    isWithinIstMarketHours,
    parseRecordingMeta,
    readRecordingBundle,
    readTickFile
} from '../src/stream/tickRecorder.js';

function istMs(hhmm, sec = 0, day = 18) {
    // 2026-12-18 is a Friday
    const [hh, mm] = hhmm.split(':').map(Number);
    return Date.UTC(2026, 11, day, 0, 0, 0) + (hh * 60 + mm - 330) * 60_000 + sec * 1_000;
}

describe('Phase 4: Backend Recording (09:15-15:30 IST, Bid/Ask/OI/Vol/Trades/Exits, Gaps, Status)', () => {
    it('auto-records from 09:15 to 15:30 IST on weekdays and stops outside market hours', () => {
        expect(isWithinIstMarketHours(istMs('09:14', 59))).toBe(false);
        expect(isWithinIstMarketHours(istMs('09:15', 0))).toBe(true);
        expect(isWithinIstMarketHours(istMs('12:00', 0))).toBe(true);
        expect(isWithinIstMarketHours(istMs('15:30', 0))).toBe(true);
        expect(isWithinIstMarketHours(istMs('15:31', 0))).toBe(false);
        // Saturday 2026-12-19
        expect(isWithinIstMarketHours(istMs('11:00', 0, 19))).toBe(false);

        const dir = mkdtempSync(path.join(os.tmpdir(), 'p4-hours-'));
        try {
            const rec = new TickRecorder({ dir, autoMarketHours: true });
            expect(rec.getDisplayStatus(istMs('09:10', 0))).toBe('Stopped');
            expect(rec.getDisplayStatus(istMs('10:00', 0))).toBe('Recording');
            rec.recordFeedState('RECONNECTING', istMs('10:01', 0));
            expect(rec.getDisplayStatus(istMs('10:01', 5))).toBe('Reconnecting');
            rec.recordFeedState('LIVE', istMs('10:01', 20));
            expect(rec.getDisplayStatus(istMs('10:01', 21))).toBe('Recording');
            expect(rec.getDisplayStatus(istMs('15:35', 0))).toBe('Stopped');
        } finally {
            rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
        }
    });

    it('saves LTP, bid, ask, OI, volume, trades, exits, and explicit GAPs (never fakes data) and persists pinned contracts across restart', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'p4-rec-'));
        try {
            const ticksDir = path.join(dir, 'ticks');
            const stateFile = path.join(dir, 'recorder-state.json');
            const rec = new TickRecorder({ dir: ticksDir, autoMarketHours: true, gapThresholdMs: 5_000, stateFile });
            const sym = 'NIFTY22DEC2625800CE';
            const peSym = 'NIFTY22DEC2625800PE';
            const inst = { symbol: sym, token: '58678', exchange: 'NFO', exchangeType: 2 };

            // Pin CE & PE (like opening option chain / dual charts)
            expect(rec.pinContracts([inst, { symbol: peSym, token: '58679', exchange: 'NFO', exchangeType: 2 }])).toBe(2);
            expect(rec.getPinnedInstruments(istMs('10:00', 0)).map((p) => p.symbol)).toEqual([sym, peSym]);

            // Record tick 1 with bestFive depth + OI + volume
            rec.record(inst, {
                ltp: 120.5,
                volume: 45000,
                openInterest: 1250000,
                lastTradedQty: 75,
                exchangeTimestamp: istMs('10:00', 1),
                bestFive: [
                    { flag: 1, price: 120.25, qty: 150, orders: 2 },
                    { flag: 0, price: 120.75, qty: 225, orders: 3 }
                ]
            }, istMs('10:00', 1));

            // Record a trade entry and exit
            rec.recordTradeEvent({
                symbol: sym, strategyId: 'haHold', tradeId: 'A2-1',
                side: 'BUY', quantity: 75, fillPrice: 120.75, triggerPrice: 120.5
            }, istMs('10:00', 2));

            // Simulate a 12-second tick gap (> 5s threshold) -> must log explicit GAP, NEVER fake ticks!
            rec.record(inst, {
                ltp: 125.0, bid: 124.8, ask: 125.2, openInterest: 1255000, volume: 47000,
                exchangeTimestamp: istMs('10:00', 14)
            }, istMs('10:00', 14));

            // Simulate feed disconnect -> reconnect -> logs FEED_DISCONNECT GAP
            rec.recordFeedState('DISCONNECTED', istMs('10:00', 20));
            rec.recordFeedState('LIVE', istMs('10:00', 35));

            rec.recordTradeEvent({
                symbol: sym, strategyId: 'haHold', tradeId: 'A2-1',
                side: 'SELL', quantity: 75, fillPrice: 124.8, triggerPrice: 125.0, exitReason: 'PROFIT_TARGET_HIT'
            }, istMs('10:00', 36));

            await rec.flush();
            const state = rec.getState(istMs('10:00', 40));
            expect(state.lastSavedAt).toBeGreaterThan(0);
            expect(state.gapsLogged).toBeGreaterThanOrEqual(2);
            expect(state.recordedTrades).toBe(2);

            const file = path.join(ticksDir, `${sym}-2026-12-18.jsonl`);
            const bundle = await readRecordingBundle(file);
            // Exactly 2 real ticks — NO fake ticks invented during the gaps!
            expect(bundle.ticks).toHaveLength(2);
            expect(bundle.ticks[0]).toMatchObject({
                ltp: 120.5, bid: 120.25, ask: 120.75, oi: 1250000, v: 45000
            });
            expect(bundle.ticks[1]).toMatchObject({
                ltp: 125.0, bid: 124.8, ask: 125.2, oi: 1255000, v: 47000
            });
            expect(bundle.gaps.map((g) => g.reason)).toEqual(['TICK_GAP', 'FEED_DISCONNECT']);
            expect(bundle.trades.map((t) => t.type)).toEqual(['TRADE', 'EXIT']);
            expect(bundle.trades[1]).toMatchObject({ fillPrice: 124.8, exitReason: 'PROFIT_TARGET_HIT' });

            // readTickFile returns strictly real ticks (never gap/trade lines)
            const pureTicks = await readTickFile(file);
            expect(pureTicks).toHaveLength(2);

            // Restart restores pinned contracts (continues after tab close/refresh/restart)
            const restarted = new TickRecorder({ dir: ticksDir, autoMarketHours: true, stateFile });
            await restarted.loadState();
            expect(restarted.getPinnedInstruments(istMs('10:05', 0)).map((p) => p.symbol)).toEqual([sym, peSym]);

            // Date & contract metadata parsing for Replay filtering
            expect(parseRecordingMeta(`${sym}-2026-12-18.jsonl`, 'ticks')).toEqual({ contract: sym, date: '2026-12-18' });
        } finally {
            rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
        }
    });
});
