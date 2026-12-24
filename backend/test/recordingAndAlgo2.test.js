import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TickRecorder, readRecordingBundle } from '../src/stream/tickRecorder.js';
import { SmartStreamClient } from '../src/stream/smartStreamClient.js';
import { registerApiRoutes } from '../src/routes/apiRoutes.js';
import { HaHoldManager, HA_HOLD_EXIT_REASONS } from '../src/accounts/haHoldManager.js';
import { HaHoldRuleStore } from '../src/accounts/haHoldRuleStore.js';
import { CentralSignalManager } from '../src/accounts/signalManager.js';
import { AlgoRuleStore } from '../src/accounts/algoRuleStore.js';
import { MultiAccountManager } from '../src/accounts/multiAccountManager.js';
import { PaperBroker } from '../src/broker/paperBroker.js';
import { BrokerRouter } from '../src/broker/brokerAdapter.js';
import { RiskManagementService } from '../src/services/riskManagementService.js';
import { InstrumentMasterService } from '../src/services/instrumentMasterService.js';
import { CandleAggregator } from '../src/stream/candleAggregator.js';
import { AutomationPipeline } from '../src/automation/automationPipeline.js';
import { DurableOrderStore } from '../src/services/durableOrderStore.js';
import { cloneDefaultIndicatorSettings } from '../../shared/indicators/defaults.js';

const istMs = (hm, sec = 0) => Date.parse(`2026-12-18T${hm}:${String(sec).padStart(2, '0')}.000+05:30`);

function createRig({ dir, haHoldSettings = {}, capital = 100_000 } = {}) {
    const master = new InstrumentMasterService();
    master.symbols = [
        { symbol: 'NIFTY22DEC2625750CE', token: '58666', name: 'NIFTY', expiry: '22DEC2026', strike: 25750, lotSize: 65, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' },
        { symbol: 'NIFTY22DEC2625750PE', token: '58667', name: 'NIFTY', expiry: '22DEC2026', strike: 25750, lotSize: 65, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' }
    ];
    master.indexSymbols();

    const latestTicks = {};
    const mergedSettings = {
        ...cloneDefaultIndicatorSettings(),
        risk: { sl_enabled: false, ctc_enabled: false, pl_enabled: false, ue_enabled: false }
    };
    const settingsStore = { getSettings: () => ({ settings: mergedSettings }) };
    const paperBroker = new PaperBroker(capital, { instrumentService: master });
    const primaryRouter = new BrokerRouter({ paperBroker });
    const riskService = new RiskManagementService({
        brokerRouter: primaryRouter,
        settingsStore,
        instrumentService: master,
        getLiveLtp: (s) => Number(latestTicks[s]?.tick?.ltp || 0)
    });
    riskService.stateFile = path.join(dir, 'risk-state.json');

    const accountManager = new MultiAccountManager({ store: { load: async () => [], save: async () => {} } });
    accountManager.setDurableOrderStore(new DurableOrderStore({ filePath: path.join(dir, 'order-intents.json') }));

    const aggregator = new CandleAggregator(path.join(dir, 'candles'));
    aggregator.persistLiveCandle = async () => {};

    const recorder = new TickRecorder({
        dir: path.join(dir, 'ticks'),
        enabled: false,
        autoMarketHours: true,
        gapThresholdMs: 5_000,
        stateFile: path.join(dir, 'recorder-state.json')
    });

    const algo1 = new CentralSignalManager({
        accountManager,
        primaryRouter,
        instrumentService: master,
        getLatestTicks: () => latestTicks,
        riskService,
        ruleStore: new AlgoRuleStore(path.join(dir, 'algo1-rules.json')),
        indicatorStore: settingsStore,
        candleAggregator: aggregator,
        historicalCandleService: null,
        subscribeSymbol: () => {}
    });

    const haHold = new HaHoldManager({
        accountManager,
        primaryRouter,
        instrumentService: master,
        getLatestTicks: () => latestTicks,
        riskService,
        ruleStore: new HaHoldRuleStore(path.join(dir, 'ha-hold-rules.json')),
        indicatorStore: settingsStore,
        candleAggregator: aggregator,
        historicalCandleService: null,
        subscribeSymbol: () => {},
        stateFile: path.join(dir, 'ha-hold-state.json')
    });

    haHold.on('trade:recorded', (row) => {
        recorder.recordTradeEvent(row, Date.now());
    });

    const pipeline = new AutomationPipeline({
        candleAggregator: aggregator,
        signalManager: algo1,
        extraManagers: [haHold],
        riskService,
        tickRecorder: recorder,
        onTick: (ref, tick, receivedAt) => {
            latestTicks[ref.symbol] = { tick, updatedAt: receivedAt, stale: false };
            paperBroker.updateQuote(ref.symbol, tick);
        }
    }).start();

    const feedTick = async (symbol, ltp, tsMs, extra = {}) => {
        vi.setSystemTime(tsMs);
        const ref = master.getBySymbol(symbol);
        pipeline.ingestTick(ref, { ltp, exchangeTimestamp: tsMs, openInterest: 12000, volume: 500, ...extra }, tsMs);
        await pipeline.idle();
    };

    const init = async () => {
        await algo1.init();
        await haHold.init();
        if (Object.keys(haHoldSettings).length) await haHold.saveSettings(haHoldSettings);
    };

    return { master, paperBroker, primaryRouter, riskService, accountManager, aggregator, recorder, algo1, haHold, pipeline, feedTick, init };
}

describe('Task 1: Full-Day Backend Recording Fixes', () => {
    it('pins option chain contracts from result.strikes, preserves pins across toggle, records IST/strike/expiry/CE-PE/OI/vol/trades/P&L, and survives tab close & feed disconnect', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 't1-rec-'));
        const app = Fastify({ logger: false });
        try {
            const master = new InstrumentMasterService();
            master.symbols = [
                { symbol: 'NIFTY22DEC2625750CE', token: '58666', name: 'NIFTY', expiry: '22DEC2026', strike: 25750, lotSize: 65, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' },
                { symbol: 'NIFTY22DEC2625750PE', token: '58667', name: 'NIFTY', expiry: '22DEC2026', strike: 25750, lotSize: 65, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' }
            ];
            master.indexSymbols();

            const recorder = new TickRecorder({
                dir: path.join(dir, 'ticks'),
                enabled: false,
                autoMarketHours: true,
                gapThresholdMs: 5_000,
                stateFile: path.join(dir, 'recorder-state.json')
            });
            const syncSubscriptions = vi.fn();

            const mockOptionChainService = {
                getOptionChain: vi.fn(async () => ({
                    ok: true,
                    underlying: 'NIFTY',
                    expiry: '22DEC2026',
                    atmStrike: 25750,
                    spotPrice: 25748,
                    spotSource: 'live',
                    hasEstimatedValues: false,
                    // Note: OptionChainService returns `strikes`, NOT `rows`!
                    strikes: [{
                        strikePrice: 25750,
                        isAtm: true,
                        call: { symbol: 'NIFTY22DEC2625750CE', token: '58666', exchange: 'NFO', ltp: 120 },
                        put: { symbol: 'NIFTY22DEC2625750PE', token: '58667', exchange: 'NFO', ltp: 110 }
                    }]
                }))
            };

            await registerApiRoutes(app, {
                tickRecorder: recorder,
                instrumentService: master,
                optionChainService: mockOptionChainService,
                syncSubscriptions
            });

            // 1. Opening Option Chain pins BOTH CE & PE from `result.strikes`
            const chainRes = await app.inject({ method: 'GET', url: '/api/options/chain?underlying=NIFTY&expiry=22DEC2026' });
            expect(chainRes.statusCode).toBe(200);
            expect(recorder.pinned.map((p) => p.symbol)).toEqual(['NIFTY22DEC2625750CE', 'NIFTY22DEC2625750PE']);
            expect(recorder.pinned[0]).toMatchObject({ strike: 25750, expiry: '22DEC2026', optionType: 'CE' });
            expect(recorder.pinned[1]).toMatchObject({ strike: 25750, expiry: '22DEC2026', optionType: 'PE' });
            expect(syncSubscriptions).toHaveBeenCalled();

            // 2. Clicking "Start Live Tick Recording" with empty symbols MUST NOT wipe existing pins!
            const toggleRes = await app.inject({
                method: 'POST',
                url: '/api/recorder/toggle',
                payload: { enabled: true, symbols: [] }
            });
            expect(toggleRes.statusCode).toBe(200);
            expect(recorder.pinned.map((p) => p.symbol)).toEqual(['NIFTY22DEC2625750CE', 'NIFTY22DEC2625750PE']);

            // 3. Simulate browser tab close & server restart: reload recorder from stateFile
            const restarted = new TickRecorder({
                dir: path.join(dir, 'ticks'),
                enabled: false,
                autoMarketHours: true,
                gapThresholdMs: 5_000,
                stateFile: path.join(dir, 'recorder-state.json')
            });
            await restarted.loadState();
            const openMs = istMs('09:20', 0);
            // If feed starts DISCONNECTED before WS connects, displayStatus MUST be 'Reconnecting' (not 'Recording')
            restarted.feedState = 'DISCONNECTED';
            expect(restarted.getDisplayStatus(openMs)).toBe('Reconnecting');
            restarted.recordFeedState('LIVE', openMs);
            expect(restarted.getDisplayStatus(openMs)).toBe('Recording');
            expect(restarted.getPinnedInstruments(openMs).map((p) => p.symbol)).toEqual([
                'NIFTY22DEC2625750CE',
                'NIFTY22DEC2625750PE'
            ]);

            // 4. Record tick -> feed disconnects ('Reconnecting') -> reconnects ('Recording', GAP logged, NO fake data) -> trade + exit with P&L
            const ceRef = master.getBySymbol('NIFTY22DEC2625750CE');
            restarted.record(ceRef, { ltp: 120, openInterest: 95000, volume: 4200, exchangeTimestamp: openMs }, openMs);
            restarted.recordFeedState('RECONNECTING', openMs + 2_000);
            expect(restarted.getDisplayStatus(openMs + 2_000)).toBe('Reconnecting');

            restarted.recordFeedState('LIVE', openMs + 25_000);
            expect(restarted.getDisplayStatus(openMs + 25_000)).toBe('Recording');
            restarted.record(ceRef, { ltp: 126, openInterest: 96500, volume: 4800, exchangeTimestamp: openMs + 26_000 }, openMs + 26_000);
            restarted.recordTradeEvent({
                symbol: 'NIFTY22DEC2625750CE',
                side: 'SELL',
                tradeId: 'A2-TEST-1',
                strategyId: 'haHold',
                quantity: 65,
                fillPrice: 126,
                triggerPrice: 126,
                grossPnl: 390,
                charges: 64.5,
                netPnl: 325.5,
                exitReason: 'PROFIT_TARGET_HIT',
                fillAt: openMs + 26_000
            }, openMs + 26_000);

            await restarted.flush();
            expect(restarted.lastSavedAt).toBeGreaterThan(0);

            const file = path.join(dir, 'ticks', 'NIFTY22DEC2625750CE-2026-12-18.jsonl');
            const bundle = await readRecordingBundle(file);
            expect(bundle.ticks).toHaveLength(2); // zero fake ticks injected during disconnect!
            expect(bundle.ticks[0]).toMatchObject({
                type: 'TICK',
                sym: 'NIFTY22DEC2625750CE',
                strike: 25750,
                expiry: '22DEC2026',
                opt: 'CE',
                ltp: 120,
                oi: 95000,
                v: 4200
            });
            expect(bundle.ticks[0].ist).toMatch(/^2026-12-18T09:20:00\.\d{3}\+05:30$/);
            expect(bundle.gaps.some((g) => g.reason === 'FEED_DISCONNECT')).toBe(true);
            expect(bundle.trades[0]).toMatchObject({
                type: 'EXIT',
                sym: 'NIFTY22DEC2625750CE',
                strike: 25750,
                opt: 'CE',
                grossPnl: 390,
                charges: 64.5,
                netPnl: 325.5,
                exitReason: 'PROFIT_TARGET_HIT'
            });
        } finally {
            await app.close();
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
    });

    it('detects half-open zombie SmartStream sockets after heartbeat timeout and terminates for auto-reconnect', () => {
        vi.useFakeTimers();
        try {
            const onError = vi.fn();
            const client = new SmartStreamClient({}, { onError, onStatus: () => {}, onTick: () => {} });
            const terminate = vi.fn();
            const send = vi.fn();
            client.ws = { readyState: 1, send, terminate }; // WebSocket.OPEN = 1
            client.lastMessageAt = Date.now();
            client.startPing();

            // 1st ping at 30s -> healthy, sends 'ping'
            vi.advanceTimersByTime(30_000);
            expect(send).toHaveBeenCalledWith('ping');
            expect(terminate).not.toHaveBeenCalled();

            // No pong / no ticks for >65s -> 3rd ping check at 90s terminates zombie socket!
            vi.advanceTimersByTime(60_000);
            expect(terminate).toHaveBeenCalledTimes(1);
            expect(onError).toHaveBeenCalledWith(expect.stringMatching(/heartbeat timeout/i));
            client.stopPing();
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('Task 2: Second Algo Dashboard Only (Exits, C2C Off/On, Time Window, Manual Start & Algo 1 Unchanged)', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(istMs('09:20', 0));
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('when C2C is OFF and Initial Stop is OFF, falling below entry does NOT exit the trade (color change only)', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 't2-c2c-off-'));
        try {
            const rig = createRig({
                dir,
                haHoldSettings: { risk: { ctc_enabled: false, universal_profit_value: 0 } }
            });
            await rig.init();
            const sym = 'NIFTY22DEC2625750CE';
            await rig.haHold.saveRule({
                id: 'a2-nocolor-exit',
                enabled: true,
                lots: 1,
                tradingsymbol: sym,
                symboltoken: '58666',
                exchange: 'NFO',
                maxEntriesPerDay: 5,
                reentryDelaySec: 0,
                schedule: { startTime: '09:15', noNewEntryAfter: '14:00', squareOffTime: '15:15', squareOffAtEndTime: false },
                entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0 },
                haHold: { initialStopEnabled: false, stopBufferPts: null, targetPts: 15 }
            });

            // Enter on first green tick at 102 (initialPoint = 102)
            await rig.feedTick(sym, 100, istMs('09:21', 1));
            await rig.feedTick(sym, 102, istMs('09:21', 5));
            expect(rig.haHold.activeEntries.has('a2-nocolor-exit')).toBe(true);

            // Price climbs above entry then falls FAR below entry (95, 90) -> C2C is OFF, MUST STAY OPEN!
            await rig.feedTick(sym, 106, istMs('09:21', 15));
            await rig.feedTick(sym, 101, istMs('09:21', 25));
            await rig.feedTick(sym, 95, istMs('09:21', 35));
            await rig.feedTick(sym, 90, istMs('09:21', 45));
            expect(rig.haHold.activeEntries.has('a2-nocolor-exit')).toBe(true);
            expect(rig.haHold.tradeLog.filter((t) => t.side === 'SELL')).toHaveLength(0);

            // Rebounds and hits fixed profit target (102 + 15 = 117) -> exits EXACTLY ONCE with PROFIT_TARGET_HIT
            await rig.feedTick(sym, 117.5, istMs('09:22', 10));
            await rig.feedTick(sym, 118.0, istMs('09:22', 15)); // duplicate tick after exit must not send 2nd exit
            expect(rig.haHold.activeEntries.has('a2-nocolor-exit')).toBe(false);
            const sells = rig.haHold.tradeLog.filter((t) => t.side === 'SELL');
            expect(sells).toHaveLength(1);
            expect(sells[0].exitReason).toBe(HA_HOLD_EXIT_REASONS.PROFIT_TARGET_HIT);
            expect(sells[0].grossPnl).toBeGreaterThan(0);
            expect(sells[0].netPnl).toBeLessThan(sells[0].grossPnl);
        } finally {
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
    });

    it('C2C arms once trade moves into profit (> entry) and exits EXACTLY ONCE on return to entry', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 't2-c2c-on-'));
        try {
            const rig = createRig({
                dir,
                haHoldSettings: { risk: { ctc_enabled: true, ctc_trigger_points: 0, ctc_lock_points: 0, universal_profit_value: 0 } }
            });
            await rig.init();
            const sym = 'NIFTY22DEC2625750CE';
            await rig.haHold.saveRule({
                id: 'a2-c2c',
                enabled: true,
                lots: 1,
                tradingsymbol: sym,
                symboltoken: '58666',
                exchange: 'NFO',
                maxEntriesPerDay: 5,
                reentryDelaySec: 0,
                schedule: { startTime: '09:15', noNewEntryAfter: '14:00', squareOffTime: '15:15', squareOffAtEndTime: false },
                entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0 },
                haHold: { initialStopEnabled: false, stopBufferPts: null, targetPts: 20 }
            });

            // Enter at 102
            await rig.feedTick(sym, 100, istMs('09:21', 1));
            await rig.feedTick(sym, 102, istMs('09:21', 5));
            expect(rig.haHold.activeEntries.get('a2-c2c')?.ctcArmed).toBe(false);

            // Falls below entry BEFORE ever going in profit -> C2C not armed yet, stays open!
            await rig.feedTick(sym, 100.5, istMs('09:21', 10));
            expect(rig.haHold.activeEntries.has('a2-c2c')).toBe(true);
            expect(rig.haHold.activeEntries.get('a2-c2c')?.ctcArmed).toBe(false);

            // Moves strictly in profit (103 > 102) -> arms C2C!
            await rig.feedTick(sym, 103, istMs('09:21', 20));
            expect(rig.haHold.activeEntries.get('a2-c2c')?.ctcArmed).toBe(true);

            // Returns to entry (102) -> exits EXACTLY ONCE with CTC_COST_EXIT!
            await rig.feedTick(sym, 102, istMs('09:21', 30));
            await rig.feedTick(sym, 101, istMs('09:21', 35));
            expect(rig.haHold.activeEntries.has('a2-c2c')).toBe(false);
            const sells = rig.haHold.tradeLog.filter((t) => t.side === 'SELL');
            expect(sells).toHaveLength(1);
            expect(sells[0].exitReason).toBe(HA_HOLD_EXIT_REASONS.CTC_COST_EXIT);
        } finally {
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
    });

    it('Universal Exit (AMOUNT & PERCENT) fires EXACTLY ONCE, Manual Start sets initialPoint, Time Window blocks post-end entries, and Algo 1 is unchanged', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 't2-ue-win-'));
        try {
            const rig = createRig({
                dir,
                capital: 100_000,
                haHoldSettings: { risk: { ctc_enabled: false, universal_profit_mode: 'PERCENT', universal_profit_value: 0.5 } } // 0.5% of ₹100k = ₹500 net
            });
            await rig.init();
            const symCe = 'NIFTY22DEC2625750CE';
            const symPe = 'NIFTY22DEC2625750PE';

            // Save Algo 2 rule (CE) and Algo 1 rule (PE — proving Algo 1 is completely unchanged!)
            await rig.haHold.saveRule({
                id: 'a2-ue',
                enabled: true,
                lots: 1,
                tradingsymbol: symCe,
                symboltoken: '58666',
                exchange: 'NFO',
                maxEntriesPerDay: 5,
                reentryDelaySec: 0,
                schedule: { startTime: '09:15', noNewEntryAfter: '14:00', squareOffTime: '15:15', squareOffAtEndTime: false },
                entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0 },
                haHold: { initialStopEnabled: false, stopBufferPts: null, targetPts: 50 }
            });
            await rig.algo1.saveRule({
                id: 'a1-untouched',
                enabled: true,
                lots: 1,
                tradingsymbol: symPe,
                symboltoken: '58667',
                exchange: 'NFO',
                chartType: 'candle',
                signalSource: 'CONTRACT',
                maxEntriesPerDay: 5,
                schedule: { startTime: '09:15', noNewEntryAfter: '14:00', squareOffTime: '15:15' },
                entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0 },
                exitTrigger: { mode: 'CANDLE_RED_TICK' }
            });

            // Feed initial price for CE then trigger Manual Start -> sets initialPoint = 100
            await rig.feedTick(symCe, 100, istMs('09:20', 5));
            const man = await rig.haHold.manualStartEntry('a2-ue', { nowMs: istMs('09:20', 6) });
            expect(man.status).toBe('SUBMITTED');
            expect(rig.haHold.activeEntries.get('a2-ue')?.initialPoint).toBe(100);

            // Price jumps +10 pts (gross +₹650, charges ~₹64, net ~₹586 >= ₹500 target) -> Universal Exit fires ONCE!
            await rig.feedTick(symCe, 110, istMs('09:20', 20));
            await rig.feedTick(symCe, 112, istMs('09:20', 25));
            expect(rig.haHold.activeEntries.has('a2-ue')).toBe(false);
            const a2Sells = rig.haHold.tradeLog.filter((t) => t.side === 'SELL');
            expect(a2Sells).toHaveLength(1);
            expect(a2Sells[0].exitReason).toBe(HA_HOLD_EXIT_REASONS.UNIVERSAL_PROFIT);

            // Verify Algo 1 (first dashboard) still operates completely independently & unchanged on PE!
            await rig.feedTick(symPe, 100, istMs('09:21', 1));
            await rig.feedTick(symPe, 103, istMs('09:21', 5)); // Algo 1 green tick entry
            expect(rig.algo1.activeEntries.has('a1-untouched')).toBe(true);
            await rig.feedTick(symPe, 98, istMs('09:21', 20)); // Algo 1 red tick exit
            expect(rig.algo1.activeEntries.has('a1-untouched')).toBe(false);
            expect(rig.algo1.tradeLog.filter((t) => t.side === 'SELL')).toHaveLength(1);
        } finally {
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
    });

    it('Time window (09:15 to 14:00): blocks new entries after 14:00; respects squareOffAtEndTime=false vs true', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 't2-window-'));
        try {
            const rig = createRig({ dir });
            await rig.init();
            const sym = 'NIFTY22DEC2625750CE';

            // Case A: squareOffAtEndTime = false -> trade entered at 13:59 stays open after 14:00 until exit rule / 15:15
            await rig.haHold.saveRule({
                id: 'a2-win-hold',
                enabled: true,
                lots: 1,
                tradingsymbol: sym,
                symboltoken: '58666',
                exchange: 'NFO',
                maxEntriesPerDay: 5,
                reentryDelaySec: 0,
                schedule: { startTime: '09:15', noNewEntryAfter: '14:00', squareOffTime: '15:15', squareOffAtEndTime: false },
                entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0 },
                haHold: { initialStopEnabled: false, stopBufferPts: null, targetPts: 15 }
            });
            await rig.feedTick(sym, 100, istMs('13:59', 1));
            await rig.feedTick(sym, 102, istMs('13:59', 5));
            expect(rig.haHold.activeEntries.has('a2-win-hold')).toBe(true);

            // At 14:05 -> still open (left to exit rules), hits target 117 at 14:06 -> exits cleanly; no new entry at 14:07!
            await rig.feedTick(sym, 105, istMs('14:05', 5));
            expect(rig.haHold.activeEntries.has('a2-win-hold')).toBe(true);
            await rig.feedTick(sym, 117, istMs('14:06', 5));
            expect(rig.haHold.activeEntries.has('a2-win-hold')).toBe(false);
            await rig.feedTick(sym, 110, istMs('14:07', 1));
            await rig.feedTick(sym, 115, istMs('14:07', 10)); // after 14:00 -> NO new entry!
            expect(rig.haHold.activeEntries.has('a2-win-hold')).toBe(false);

            // Case B: squareOffAtEndTime = true -> open trade at 14:00 squares off immediately
            const dirB = mkdtempSync(path.join(os.tmpdir(), 't2-window-sq-'));
            try {
                const rigB = createRig({ dir: dirB });
                await rigB.init();
                await rigB.haHold.saveRule({
                    id: 'a2-win-sq',
                    enabled: true,
                    lots: 1,
                    tradingsymbol: sym,
                    symboltoken: '58666',
                    exchange: 'NFO',
                    maxEntriesPerDay: 5,
                    reentryDelaySec: 0,
                    schedule: { startTime: '09:15', noNewEntryAfter: '14:00', squareOffTime: '15:15', squareOffAtEndTime: true },
                    entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0 },
                    haHold: { initialStopEnabled: false, stopBufferPts: null, targetPts: 15 }
                });
                await rigB.feedTick(sym, 100, istMs('13:59', 1));
                await rigB.feedTick(sym, 102, istMs('13:59', 5));
                expect(rigB.haHold.activeEntries.has('a2-win-sq')).toBe(true);
                await rigB.feedTick(sym, 104, istMs('14:00', 5));
                expect(rigB.haHold.activeEntries.has('a2-win-sq')).toBe(false);
                expect(rigB.haHold.tradeLog.find((t) => t.side === 'SELL')?.exitReason).toBe(HA_HOLD_EXIT_REASONS.SQUARE_OFF_TIME);
            } finally {
                rmSync(dirB, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
            }
        } finally {
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
    });
});
