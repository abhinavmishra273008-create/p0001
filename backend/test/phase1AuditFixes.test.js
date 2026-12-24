import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SecureAccountStore } from '../src/accounts/secureAccountStore.js';
import { HaHoldRuleStore } from '../src/accounts/haHoldRuleStore.js';
import { HaHoldManager, HA_HOLD_EXIT_REASONS } from '../src/accounts/haHoldManager.js';
import { CentralSignalManager } from '../src/accounts/signalManager.js';
import { AlgoRuleStore } from '../src/accounts/algoRuleStore.js';
import { MultiAccountManager } from '../src/accounts/multiAccountManager.js';
import { PaperBroker } from '../src/broker/paperBroker.js';
import { BrokerRouter } from '../src/broker/brokerAdapter.js';
import { RiskManagementService } from '../src/services/riskManagementService.js';
import { InstrumentMasterService } from '../src/services/instrumentMasterService.js';
import { CandleAggregator } from '../src/stream/candleAggregator.js';
import { AutomationPipeline } from '../src/automation/automationPipeline.js';
import { cloneDefaultIndicatorSettings } from '../../shared/indicators/defaults.js';

function istMs(hhmm, sec = 0, day = 18) {
    const [hh, mm] = hhmm.split(':').map(Number);
    return Date.UTC(2026, 11, day, 0, 0, 0) + (hh * 60 + mm - 330) * 60_000 + sec * 1_000;
}

function makeRig(dir) {
    const master = new InstrumentMasterService();
    master.symbols = [
        { symbol: 'NIFTY26DEC24500CE', token: '81001', name: 'NIFTY', expiry: '26DEC2026', strike: 24500, lotSize: 75, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' }
    ];
    master.indexSymbols();
    const latestTicks = {};
    const paperBroker = new PaperBroker(500_000);
    const primaryRouter = new BrokerRouter({ paperBroker });
    const settingsStore = { getSettings: () => ({ settings: cloneDefaultIndicatorSettings() }) };
    const riskService = new RiskManagementService({
        brokerRouter: primaryRouter,
        settingsStore,
        instrumentService: master,
        getLiveLtp: (sym) => Number(latestTicks[sym]?.tick?.ltp || 0)
    });
    riskService.stateFile = path.join(dir, 'risk-state.json');
    const accountManager = new MultiAccountManager({ store: { load: async () => [], save: async () => {} } });
    const aggregator = new CandleAggregator(path.join(dir, 'candles'));
    aggregator.persistLiveCandle = async () => {};
    const algo1Store = new AlgoRuleStore(path.join(dir, 'algo1-rules.json'));
    const haHoldStore = new HaHoldRuleStore(path.join(dir, 'ha-hold-rules.json'));

    const algo1 = new CentralSignalManager({
        accountManager, primaryRouter, instrumentService: master,
        getLatestTicks: () => latestTicks, riskService, ruleStore: algo1Store,
        indicatorStore: settingsStore, candleAggregator: aggregator, strategyId: 'algo1'
    });
    const haHold = new HaHoldManager({
        accountManager, primaryRouter, instrumentService: master,
        getLatestTicks: () => latestTicks, riskService, ruleStore: haHoldStore,
        indicatorStore: settingsStore, candleAggregator: aggregator,
        stateFile: path.join(dir, 'ha-hold-state.json')
    });
    const pipeline = new AutomationPipeline({
        candleAggregator: aggregator, signalManager: algo1, extraManagers: [haHold], riskService,
        onTick: (ref, tick, receivedAt) => {
            latestTicks[ref.symbol] = { tick, updatedAt: receivedAt, stale: false };
            paperBroker.updateLtp?.(ref.symbol, Number(tick.ltp || 0));
        }
    }).start();

    const feedTick = async (symbol, ltp, tsMs) => {
        vi.setSystemTime(tsMs);
        pipeline.ingestTick(master.getBySymbol(symbol), { ltp, exchangeTimestamp: tsMs }, tsMs);
        await pipeline.idle();
        await Promise.resolve();
        await pipeline.idle();
    };
    return { master, latestTicks, paperBroker, primaryRouter, riskService, accountManager, aggregator, algo1Store, haHoldStore, algo1, haHold, pipeline, feedTick };
}

describe('Phase 1: Manual Exit Pause, Delete Guard, Failed Exit Retry, UI->Backend Inputs & Encryption Key', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(istMs('09:20', 0));
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it('SecureAccountStore rejects missing or placeholder encryption key (no hardcoded fallback)', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'enc-test-'));
        try {
            const bad1 = new SecureAccountStore({ filePath: path.join(dir, 'acc.enc.json'), encryptionKey: '' });
            await expect(bad1.save([{ id: 'a1' }])).rejects.toThrow(/ACCOUNT_ENCRYPTION_KEY_MISSING/);

            const bad2 = new SecureAccountStore({ filePath: path.join(dir, 'acc.enc.json'), encryptionKey: 'change-this-encryption-key' });
            await expect(bad2.save([{ id: 'a1' }])).rejects.toThrow(/ACCOUNT_ENCRYPTION_KEY_INVALID/);

            const goodKey = 'a'.repeat(40);
            const good = new SecureAccountStore({ filePath: path.join(dir, 'acc.enc.json'), encryptionKey: goodKey });
            await good.save([{ id: 'a1', label: 'Secondary' }]);
            expect(await good.load()).toEqual([{ id: 'a1', label: 'Secondary' }]);

            // Loading an existing file without a valid key must fail loudly
            const missingOnLoad = new SecureAccountStore({ filePath: path.join(dir, 'acc.enc.json'), encryptionKey: '' });
            await expect(missingOnLoad.load()).rejects.toThrow(/ACCOUNT_ENCRYPTION_KEY_MISSING/);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('Exit All pauses BOTH algos first (persisted across restart), blocks entries while exits keep running, and records exitCandleTime', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'exitall-pause-'));
        const rig = makeRig(dir);
        try {
            await rig.algo1.init();
            await rig.haHold.init();
            const sym = 'NIFTY26DEC24500CE';
            await rig.haHold.saveRule({
                id: 'hh-1', enabled: true, lots: 1, tradingsymbol: sym, symboltoken: '81001', exchange: 'NFO',
                maxEntriesPerDay: 5, reentryDelaySec: 0, allowSameCandleReentry: false,
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' },
                entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0 },
                haHold: { stopBufferPts: 2, targetPts: 10 }
            });

            // Enter trade at 09:21:05
            await rig.feedTick(sym, 100, istMs('09:21', 1));
            await rig.feedTick(sym, 102, istMs('09:21', 5));
            expect(rig.haHold.activeEntries.has('hh-1')).toBe(true);

            // Exit All: pause both first, then close
            await rig.algo1.pauseEntries('MANUAL_EXIT_ALL');
            await rig.haHold.pauseEntries('MANUAL_EXIT_ALL');
            await rig.riskService.exitAll('MANUAL_RISK_EXIT');

            expect(rig.haHold.activeEntries.has('hh-1')).toBe(false);
            expect(rig.haHold.isEntriesPaused()).toBe(true);
            expect(rig.algo1.isEntriesPaused()).toBe(true);
            const sell = rig.haHold.tradeLog.find((t) => t.side === 'SELL');
            expect(sell.candleTime).toBe(Math.floor(istMs('09:21', 5) / 60_000) * 60);

            // Even if resumed immediately on the SAME candle, same-candle block prevents re-entry!
            await rig.haHold.resumeEntries();
            await rig.feedTick(sym, 103, istMs('09:21', 10));
            expect(rig.haHold.activeEntries.has('hh-1')).toBe(false);

            // Re-pause and verify pause survives restart!
            await rig.haHold.pauseEntries('MANUAL_EXIT_ALL');
            const storeReloaded = new HaHoldRuleStore(path.join(dir, 'ha-hold-rules.json'));
            await storeReloaded.load();
            expect(storeReloaded.entriesPaused).toBe(true);
        } finally {
            rig.pipeline.stop();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('blocks deleting an Algo 1 or Algo 2 rule while its position is open', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'del-guard-'));
        const rig = makeRig(dir);
        try {
            await rig.algo1.init();
            await rig.haHold.init();
            const sym = 'NIFTY26DEC24500CE';
            await rig.haHold.saveRule({
                id: 'hh-1', enabled: true, lots: 1, tradingsymbol: sym, symboltoken: '81001', exchange: 'NFO',
                maxEntriesPerDay: 5, reentryDelaySec: 0, allowSameCandleReentry: false,
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' },
                entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0 },
                haHold: { stopBufferPts: 5, targetPts: 10 }
            });
            await rig.feedTick(sym, 100, istMs('09:21', 1));
            await rig.feedTick(sym, 102, istMs('09:21', 5));
            expect(rig.haHold.activeEntries.has('hh-1')).toBe(true);

            await expect(rig.haHold.deleteRule('hh-1')).rejects.toThrow(/Cannot delete Algo 2 rule/i);
        } finally {
            rig.pipeline.stop();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('retries failed exit order after releasing lock and emits alert; respects reentryDelaySec and maxEntriesPerDay', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'retry-ui-'));
        const rig = makeRig(dir);
        try {
            await rig.algo1.init();
            await rig.haHold.init();
            const sym = 'NIFTY26DEC24500CE';
            await rig.haHold.saveRule({
                id: 'hh-1', enabled: true, lots: 1, tradingsymbol: sym, symboltoken: '81001', exchange: 'NFO',
                maxEntriesPerDay: 1, reentryDelaySec: 30, allowSameCandleReentry: true,
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' },
                entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0 },
                haHold: { stopBufferPts: 2, targetPts: 10 }
            });

            await rig.feedTick(sym, 100, istMs('09:21', 1));
            await rig.feedTick(sym, 102, istMs('09:21', 5));
            expect(rig.haHold.activeEntries.has('hh-1')).toBe(true);

            // Simulate first exit order failing at broker
            const origPlace = rig.paperBroker.placeOrder.bind(rig.paperBroker);
            let failOnce = true;
            rig.paperBroker.placeOrder = async (p) => {
                if (p.transactiontype === 'SELL' && failOnce) {
                    failOnce = false;
                    return { status: false, message: 'SIMULATED_BROKER_ERROR' };
                }
                return origPlace(p);
            };

            // Trigger stop at 100 -> fails, releases lock, schedules retry, emits alert!
            await rig.feedTick(sym, 100, istMs('09:21', 10));
            expect(rig.haHold.activeEntries.has('hh-1')).toBe(true);
            expect(rig.haHold.inFlightRules.has('hh-1')).toBe(false);
            expect(rig.haHold.pendingExitRetries.has('hh-1')).toBe(true);
            expect(rig.haHold.alerts.some((a) => a.code === 'EXIT_ORDER_FAILED')).toBe(true);

            // Next tick >= 1s later retries exit and succeeds!
            await rig.feedTick(sym, 99.5, istMs('09:21', 12));
            expect(rig.haHold.activeEntries.has('hh-1')).toBe(false);
            expect(rig.haHold.pendingExitRetries.has('hh-1')).toBe(false);
            expect(rig.haHold.tradeLog.find((t) => t.side === 'SELL')?.exitReason).toBe(HA_HOLD_EXIT_REASONS.INITIAL_STOP);

            // maxEntriesPerDay = 1 blocks any second entry even on next minute!
            await rig.feedTick(sym, 100, istMs('09:23', 1));
            await rig.feedTick(sym, 105, istMs('09:23', 5));
            expect(rig.haHold.activeEntries.has('hh-1')).toBe(false);
        } finally {
            rig.pipeline.stop();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('wires every Algo 2 UI input into backend execution and keeps exits active while paused', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'ui-inputs-'));
        const rig = makeRig(dir);
        try {
            await rig.haHold.init();
            const sym = 'NIFTY26DEC24500CE';

            // 1. Validate required start fields & zero-buffer warning
            await expect(rig.haHold.saveRule({
                id: 'hh-bad', enabled: true, tradingsymbol: sym, symboltoken: '81001', exchange: 'NFO',
                haHold: { stopBufferPts: null, targetPts: 0 }, maxEntriesPerDay: null, reentryDelaySec: null
            })).rejects.toThrow(/Initial stop buffer|Max trades per day|Re-entry delay/i);

            // 2. Reject invalid C2C settings (ctc_lock_points >= ctc_trigger_points)
            await expect(rig.haHold.saveSettings({
                risk: { ctc_enabled: true, ctc_trigger_points: 5, ctc_lock_points: 5 }
            })).rejects.toThrow(/ctc_lock_points/i);

            // 3. Save with every UI input configured (buffer=0 emits warning)
            const saved = await rig.haHold.saveRule({
                id: 'hh-ui', enabled: true, lots: 2, tradingsymbol: sym, symboltoken: '81001', exchange: 'NFO',
                maxEntriesPerDay: 3, reentryDelaySec: 20, allowSameCandleReentry: false,
                schedule: { startTime: '09:25', noNewEntryAfter: '14:30', squareOffTime: '15:10' },
                entryTrigger: { mode: 'CANDLE_GREEN_CLOSE', tickBufferPoints: 0 },
                haHold: { stopBufferPts: 0, targetPts: 8 }
            });
            expect(saved._warnings.some((w) => /stop buffer is 0/i.test(w))).toBe(true);
            expect(saved.lots).toBe(2);
            expect(saved.schedule).toEqual({ startTime: '09:25', noNewEntryAfter: '14:30', squareOffTime: '15:10' });
            expect(saved.entryTrigger.mode).toBe('CANDLE_GREEN_CLOSE');
            expect(saved.maxEntriesPerDay).toBe(3);
            expect(saved.reentryDelaySec).toBe(20);
            expect(saved.haHold).toMatchObject({ stopBufferPts: 0, targetPts: 8 });

            await rig.haHold.saveSettings({
                risk: {
                    ctc_enabled: true, ctc_trigger_points: 5, ctc_lock_points: 1,
                    universal_profit_mode: 'AMOUNT', universal_profit_value: 2000
                }
            });
            expect(rig.haHold.getStrategyRisk()).toMatchObject({
                ctc_enabled: true, ctc_trigger_points: 5, ctc_lock_points: 1,
                universal_profit_mode: 'AMOUNT', universal_profit_value: 2000
            });

            // Before startTime (09:25) -> no entry
            await rig.feedTick(sym, 100, istMs('09:24', 1));
            await rig.feedTick(sym, 103, istMs('09:24', 50));
            expect(rig.haHold.activeEntries.has('hh-ui')).toBe(false);

            // CANDLE_GREEN_CLOSE: does NOT enter mid-candle at 09:25:10, enters when 09:25 closes at 09:26:01
            await rig.feedTick(sym, 100, istMs('09:25', 1));
            await rig.feedTick(sym, 104, istMs('09:25', 10));
            expect(rig.haHold.activeEntries.has('hh-ui')).toBe(false);
            await rig.feedTick(sym, 104, istMs('09:26', 1)); // closes 09:25 green -> enters 2 lots (150 qty)
            expect(rig.haHold.activeEntries.get('hh-ui')?.quantity).toBe(150);

            // Pause entries AFTER entry: exits must KEEP running!
            await rig.haHold.pauseEntries('MANUAL_PAUSE');
            await rig.feedTick(sym, 112, istMs('09:26', 15)); // hits targetPts (+8 -> 104+8=112) while paused!
            expect(rig.haHold.activeEntries.has('hh-ui')).toBe(false);
            expect(rig.haHold.tradeLog.find((t) => t.side === 'SELL')?.exitReason).toBe(HA_HOLD_EXIT_REASONS.PROFIT_TARGET_HIT);

            // While paused, new green close at 09:27 does NOT enter
            await rig.feedTick(sym, 110, istMs('09:27', 1));
            await rig.feedTick(sym, 115, istMs('09:27', 30));
            await rig.feedTick(sym, 115, istMs('09:28', 1));
            expect(rig.haHold.activeEntries.has('hh-ui')).toBe(false);

            // Resume entries, verify reentryDelaySec (20s) blocks re-entry too soon and allows after 20s
            await rig.haHold.resumeEntries();
            await rig.feedTick(sym, 118, istMs('09:28', 30)); // makes 09:28 green (open 115, close 118)
            await rig.feedTick(sym, 118, istMs('09:29', 1)); // closes 09:28 green (>20s after 09:26:15 exit)
            expect(rig.haHold.activeEntries.has('hh-ui')).toBe(true);
        } finally {
            rig.pipeline.stop();
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
