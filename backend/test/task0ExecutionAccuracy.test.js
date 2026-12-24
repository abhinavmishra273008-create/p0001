import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { ExecutionTimelineTracker } from '../src/services/executionTimelineTracker.js';
import { ClockSyncMonitor } from '../src/services/clockSyncMonitor.js';
import { DurableOrderStore } from '../src/services/durableOrderStore.js';
import { RiskManagementService } from '../src/services/riskManagementService.js';
import { OrderFillTracker } from '../src/services/orderFillTracker.js';
import { OrderStreamClient } from '../src/stream/orderStreamClient.js';
import { MultiAccountManager } from '../src/accounts/multiAccountManager.js';
import { CentralSignalManager, marketableLimitPrice } from '../src/accounts/signalManager.js';
import { AlgoRuleStore } from '../src/accounts/algoRuleStore.js';
import { HaHoldManager } from '../src/accounts/haHoldManager.js';
import { HaHoldRuleStore } from '../src/accounts/haHoldRuleStore.js';
import { PaperBroker } from '../src/broker/paperBroker.js';
import { BrokerRouter } from '../src/broker/brokerAdapter.js';
import { InstrumentMasterService } from '../src/services/instrumentMasterService.js';
import { CandleAggregator } from '../src/stream/candleAggregator.js';
import { TickRecorder, readRecordingBundle } from '../src/stream/tickRecorder.js';
import { cloneDefaultIndicatorSettings } from '../../shared/indicators/defaults.js';

function makeTempDir(prefix = 'task0-test-') {
    return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMaster() {
    const master = new InstrumentMasterService();
    master.symbols = [
        { symbol: 'NIFTY22DEC2625750CE', token: '58666', name: 'NIFTY', expiry: '22DEC2026', strike: 25750, lotSize: 65, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' },
        { symbol: 'NIFTY22DEC2625750PE', token: '58667', name: 'NIFTY', expiry: '22DEC2026', strike: 25750, lotSize: 65, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' }
    ];
    master.indexSymbols();
    return master;
}

describe('Task 0: Trade Execution Accuracy, Slippage Guards & Millisecond Timelines', () => {
    it('records full ms execution timeline, updates on confirmFill, persists NDJSON, and summarizes median/worst', async () => {
        const dir = makeTempDir();
        try {
            const logFile = path.join(dir, 'timelines.jsonl');
            const tracker = new ExecutionTimelineTracker({ filePath: logFile });

            const t0 = performance.now();
            const r1 = tracker.record({
                tradeId: 'T1',
                orderId: 'ORD-1',
                strategyId: 'haHold',
                symbol: 'NIFTY22DEC2625750CE',
                side: 'BUY',
                quantity: 65,
                reason: 'CANDLE_GREEN_TICK',
                orderType: 'LIMIT',
                status: 'SUBMITTED',
                triggerSetAt: 1_700_000_000_000,
                tickReceivedAt: 1_700_000_000_010,
                tickReceivedPerf: t0,
                conditionMatchedAt: 1_700_000_000_011,
                conditionMatchedPerf: t0 + 0.4,
                orderSentAt: 1_700_000_000_012,
                orderSentPerf: t0 + 1.2,
                brokerAcceptedAt: 1_700_000_000_014,
                brokerAcceptedPerf: t0 + 2.5,
                fillAt: null,
                fillPerf: null,
                triggerPrice: 100,
                orderPrice: 101,
                fillPrice: null
            });

            expect(r1.triggerToOrderMs).toBeCloseTo(1.2, 2);
            expect(r1.orderToBrokerAckMs).toBeCloseTo(1.3, 2);
            expect(r1.fillPrice).toBeNull();

            // Simulate delayed broker fill confirmation arriving 215ms after order send
            const confirmed = tracker.confirmFill({
                orderId: 'ORD-1',
                fillPrice: 100.35,
                fillAt: 1_700_000_000_227,
                fillPerf: t0 + 216.2
            });
            expect(confirmed).toBeTruthy();
            expect(confirmed.fillPrice).toBe(100.35);
            expect(confirmed.slippagePts).toBe(0.35);
            expect(confirmed.slippagePct).toBe(0.35);
            expect(confirmed.orderToFillMs).toBeCloseTo(215.0, 1);

            const summary = tracker.getSummary();
            expect(summary.count).toBe(1);
            expect(summary.filledCount).toBe(1);
            expect(summary.triggerToOrderMs.median).toBeCloseTo(1.2, 2);
            expect(summary.orderToFillMs.worst).toBeCloseTo(215.0, 1);
            expect(summary.slippagePts.median).toBe(0.35);

            await tracker.flush();
            const lines = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
            expect(lines.length).toBeGreaterThanOrEqual(2);
            expect(lines[lines.length - 1].fillPrice).toBe(100.35);
            expect(lines[lines.length - 1].fillIst).toMatch(/\+05:30$/);
        } finally {
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
    });

    it('DurableOrderStore writes crash-safe WAL, recovers before compaction, and blocks duplicates in O(1)', async () => {
        const dir = makeTempDir();
        try {
            const filePath = path.join(dir, 'order-intents.json');
            const store1 = new DurableOrderStore({ filePath, compactDelayMs: 60_000 });
            const i1 = await store1.createIntent({
                intentId: 'int-1',
                accountId: 'PRIMARY',
                idempotencyKey: 'algo1:leg1:BUY:100',
                params: { tradingsymbol: 'NIFTY22DEC2625750CE', quantity: '65' }
            });
            // Duplicate idempotencyKey returns existing intent in O(1)
            const dup = await store1.createIntent({
                intentId: 'int-2',
                accountId: 'PRIMARY',
                idempotencyKey: 'algo1:leg1:BUY:100',
                params: { tradingsymbol: 'NIFTY22DEC2625750CE', quantity: '65' }
            });
            expect(dup.intentId).toBe('int-1');
            await store1.markSubmitted('int-1', 'BRK-999', { status: true });

            // Simulate hard crash BEFORE snapshot compaction: reload fresh store from disk + WAL
            const store2 = new DurableOrderStore({ filePath });
            await store2.load();
            const restored = await store2.getIntent('int-1');
            expect(restored).toBeTruthy();
            expect(restored.status).toBe('SUBMITTED');
            expect(restored.brokerOrderId).toBe('BRK-999');
            const dupAfterRestart = await store2.createIntent({
                intentId: 'int-3',
                accountId: 'PRIMARY',
                idempotencyKey: 'algo1:leg1:BUY:100',
                params: {}
            });
            expect(dupAfterRestart.intentId).toBe('int-1');

            await store1.flush();
            await store2.flush();
        } finally {
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
    });

    it('RiskManagementService.placeExit sends automated LIMIT with slippage protection (never MARKET) and caps wide-spread panic exit', async () => {
        const dir = makeTempDir();
        try {
            const master = makeMaster();
            const paperBroker = new PaperBroker(500_000, { instrumentService: master });
            const router = new BrokerRouter({ paperBroker });
            const sentOrders = [];
            const origPlace = router.placeOrder.bind(router);
            router.placeOrder = async (p, o) => {
                sentOrders.push({ ...p });
                return origPlace(p, o);
            };
            const settingsStore = { getSettings: () => ({ settings: { risk: { sl_enabled: true, sl_points: 5 } } }) };
            const tracker = new ExecutionTimelineTracker({ filePath: null });
            const risk = new RiskManagementService({
                brokerRouter: router,
                settingsStore,
                instrumentService: master,
                timelineTracker: tracker,
                maxSlippagePct: 1.0,
                getLiveLtp: () => 95
            });
            risk.stateFile = path.join(dir, 'risk.json');
            const orderStore = new DurableOrderStore({ filePath: path.join(dir, 'intents.json') });
            risk.setOrderStore(orderStore);

            const sym = 'NIFTY22DEC2625750CE';
            paperBroker.updateQuote(sym, { ltp: 100, bid: 99.8, ask: 100.2 });
            await router.placeOrder({
                tradingsymbol: sym, symboltoken: '58666', exchange: 'NFO',
                transactiontype: 'BUY', ordertype: 'LIMIT', automated: true, producttype: 'INTRADAY', quantity: 65, price: 101
            });
            risk.registerEntry({ symbol: sym, side: 'BUY', quantity: 65, entryPrice: 100.2, exchange: 'NFO', token: '58666' });

            // Panic spread drop: LTP=95 hits SL=95.2, bid plunges to 89.0 (-6 pts below trigger!)
            paperBroker.updateQuote(sym, { ltp: 95, bid: 89.0, ask: 96.0 });
            await risk.processTick(sym, 95, { tickReceivedAt: Date.now(), tickReceivedPerf: performance.now() });

            const exitOrder = sentOrders[sentOrders.length - 1];
            expect(exitOrder.ordertype).toBe('LIMIT');
            expect(exitOrder.automated).toBe(true);
            expect(exitOrder.variety).toBe('NORMAL');
            expect(Number(exitOrder.price)).toBe(marketableLimitPrice(95, 'SELL', 0.05, { maxSlippagePct: 1.0 }));
            expect(Number(exitOrder.price)).toBe(94.05);

            // Did NOT bleed 6 pts at bid=89! Order is resting at 94.05 protecting slippage to <= 0.95 pts.
            expect(paperBroker.closedPositions.length).toBe(0);
            expect(paperBroker.orders[0].status).toBe('trigger pending');

            // Bid recovers to 94.20 -> resting LIMIT fills at 94.05 (<= 0.95 pts slippage instead of 6.00 pts)
            paperBroker.updateQuote(sym, { ltp: 94.3, bid: 94.2, ask: 94.5 });
            expect(paperBroker.closedPositions.length).toBe(1);
            expect(paperBroker.closedPositions[0].exitPrice).toBe(94.05);
            expect(95 - paperBroker.closedPositions[0].exitPrice).toBeCloseTo(0.95, 2);

            expect(tracker.getRecent(5).length).toBe(1);
            expect(tracker.getRecent(5)[0].orderType).toBe('LIMIT');
            await orderStore.flush();
        } finally {
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
    });

    it('RiskManagementService.placeStrategyPartialExit uses automated LIMIT + DurableOrderStore + leaves other strategy untouched', async () => {
        const dir = makeTempDir();
        try {
            const master = makeMaster();
            const paperBroker = new PaperBroker(500_000, { instrumentService: master });
            const router = new BrokerRouter({ paperBroker });
            const sentOrders = [];
            const origPlace = router.placeOrder.bind(router);
            router.placeOrder = async (p, o) => {
                sentOrders.push({ ...p });
                return origPlace(p, o);
            };
            const settingsStore = { getSettings: () => ({ settings: { risk: { sl_enabled: true, sl_points: 5 } } }) };
            const risk = new RiskManagementService({
                brokerRouter: router,
                settingsStore,
                instrumentService: master,
                maxSlippagePct: 1.0
            });
            risk.stateFile = path.join(dir, 'risk.json');
            const orderStore = new DurableOrderStore({ filePath: path.join(dir, 'intents.json') });
            risk.setOrderStore(orderStore);

            const sym = 'NIFTY22DEC2625750CE';
            paperBroker.updateQuote(sym, { ltp: 100, bid: 99.8, ask: 100.2 });
            await router.placeOrder({
                tradingsymbol: sym, symboltoken: '58666', exchange: 'NFO',
                transactiontype: 'BUY', ordertype: 'LIMIT', automated: true, producttype: 'INTRADAY', quantity: 130, price: 101
            });
            risk.registerEntry({ symbol: sym, side: 'BUY', quantity: 65, entryPrice: 100.2, exchange: 'NFO', token: '58666', strategyId: 'algo1', manageOwnStops: false });
            risk.registerEntry({ symbol: sym, side: 'BUY', quantity: 65, entryPrice: 100.2, exchange: 'NFO', token: '58666', strategyId: 'haHold', manageOwnStops: true });

            paperBroker.updateQuote(sym, { ltp: 95, bid: 94.8, ask: 95.2 });
            await risk.processTick(sym, 95);

            const exitOrder = sentOrders[sentOrders.length - 1];
            expect(exitOrder.ordertype).toBe('LIMIT');
            expect(exitOrder.automated).toBe(true);
            expect(Number(exitOrder.quantity)).toBe(65);
            expect(risk.getStrategyQuantity(sym, 'algo1')).toBe(0);
            expect(risk.getStrategyQuantity(sym, 'haHold')).toBe(65);
            expect(orderStore.intents.size).toBe(1);
            await orderStore.flush();
        } finally {
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
    });

    it('MultiAccountManager blocks wide-spread entries when ask exceeds maxSlippagePct or maxSlippagePts, while allowing exits', async () => {
        const master = makeMaster();
        const paperBroker = new PaperBroker(500_000, { instrumentService: master });
        const router = new BrokerRouter({ paperBroker });
        const manager = new MultiAccountManager({ store: { load: async () => [], save: async () => {} } });
        manager.setSlippageLimits({ maxSlippagePct: 1.0, maxSlippagePts: 2.0 });

        const sym = 'NIFTY22DEC2625750CE';
        const resBlocked = await manager.executeOrder({
            primaryRouter: router,
            entryPrice: 100,
            marketQuote: { ltp: 100, bid: 99.5, ask: 104.0 }, // +4.0 pts / +4.0% > max 1.0% / 2.0 pts
            params: {
                tradingsymbol: sym, symboltoken: '58666', exchange: 'NFO',
                transactiontype: 'BUY', ordertype: 'LIMIT', automated: true, producttype: 'INTRADAY',
                quantity: '65', price: '101'
            }
        });
        expect(resBlocked.status).toBe('REJECTED');
        expect(resBlocked.error).toContain('MAX_SLIPPAGE_EXCEEDED');

        // Within limits -> succeeds
        const resOk = await manager.executeOrder({
            primaryRouter: router,
            entryPrice: 100,
            marketQuote: { ltp: 100, bid: 99.8, ask: 100.5 }, // +0.5% <= 1.0%
            params: {
                tradingsymbol: sym, symboltoken: '58666', exchange: 'NFO',
                transactiontype: 'BUY', ordertype: 'LIMIT', automated: true, producttype: 'INTRADAY',
                quantity: '65', price: '101'
            }
        });
        expect(resOk.status).toBe('SUBMITTED');
        expect(resOk.orderSentPerf).toBeGreaterThan(0);
        expect(resOk.brokerAcceptedPerf).toBeGreaterThanOrEqual(resOk.orderSentPerf);
    });

    it('risk:fill_abandoned unlocks HaHoldManager fillConfirmed so live C2C never gets permanently disabled on fill timeout', async () => {
        const dir = makeTempDir();
        try {
            const master = makeMaster();
            const liveLikeRouter = {
                isPaperMode: () => false,
                placeOrder: async () => ({ status: true, data: { orderid: 'LIVE-101', fillPrice: null } })
            };
            const settingsStore = { getSettings: () => ({ settings: cloneDefaultIndicatorSettings() }) };
            const risk = new RiskManagementService({
                brokerRouter: liveLikeRouter,
                settingsStore,
                instrumentService: master
            });
            risk.stateFile = path.join(dir, 'risk.json');
            const latestTicks = { NIFTY22DEC2625750CE: { tick: { ltp: 100, bid: 99.8, ask: 100.2 }, updatedAt: Date.now(), stale: false } };
            const haRuleStore = new HaHoldRuleStore(path.join(dir, 'hh-rules.json'));
            const haHold = new HaHoldManager({
                accountManager: new MultiAccountManager({ store: { load: async () => [], save: async () => {} } }),
                primaryRouter: liveLikeRouter,
                instrumentService: master,
                getLatestTicks: () => latestTicks,
                riskService: risk,
                ruleStore: haRuleStore,
                stateFile: path.join(dir, 'hh-state.json')
            });
            await haHold.init();
            await haHold.saveSettings({ risk: { ctc_enabled: true, ctc_trigger_points: 5, ctc_lock_points: 0 } });
            await haHold.saveRule({
                id: 'r-live-c2c',
                enabled: true,
                lots: 1,
                tradingsymbol: 'NIFTY22DEC2625750CE',
                symboltoken: '58666',
                exchange: 'NFO',
                maxEntriesPerDay: 10,
                reentryDelaySec: 0,
                schedule: { startTime: '00:00', noNewEntryAfter: '23:58', squareOffTime: '23:59' },
                haHold: { initialStopEnabled: false, stopBufferPts: null, targetPts: 30 }
            });

            // Enter in live mode (fillConfirmed starts false awaiting fill confirmation)
            const tEntry = Date.now();
            await haHold.dispatchEntry(haRuleStore.rules[0], { time: Math.floor(tEntry / 60_000) * 60, open: 98, high: 100, low: 98, close: 100 }, { nowMs: tEntry });
            const entry = haHold.activeEntries.get('r-live-c2c');
            expect(entry).toBeTruthy();
            expect(entry.fillConfirmed).toBe(false);

            // Simulate pending fill timeout in RiskManagementService -> emits risk:fill_abandoned
            risk.registerEntry({
                symbol: 'NIFTY22DEC2625750CE',
                side: 'BUY',
                quantity: 65,
                entryPrice: 100,
                exchange: 'NFO',
                token: '58666',
                strategyId: 'haHold',
                manageOwnStops: true,
                pendingFill: { orderId: 'LIVE-101', at: Date.now() - 25_000, quantity: 65, strategyId: 'haHold' }
            });
            risk.abandonPendingFill({ symbol: 'NIFTY22DEC2625750CE', orderId: 'LIVE-101', reason: 'FILL_NOT_CONFIRMED_IN_TIME' });

            expect(entry.fillConfirmed).toBe(true);
            expect(haHold.alerts.some((a) => a.code === 'FILL_TIMEOUT_FALLBACK_INTERIM')).toBe(true);

            // Now C2C arms at +5 (105) and exits on return to 100!
            await haHold.processTick('NIFTY22DEC2625750CE', 106, tEntry + 2000);
            expect(entry.ctcArmed).toBe(true);
            await haHold.processTick('NIFTY22DEC2625750CE', 100, tEntry + 3000);
            expect(haHold.activeEntries.has('r-live-c2c')).toBe(false);
            const lastSell = haHold.tradeLog[haHold.tradeLog.length - 1];
            expect(lastSell.exitReason).toBe('CTC_COST_EXIT');
        } finally {
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
    });

    it('OrderFillTracker fast initialPollMs confirms a 120ms live fill in <400ms (vs >1000ms) and updates ExecutionTimelineTracker', async () => {
        const timeline = new ExecutionTimelineTracker({ filePath: null });
        const sentPerf = performance.now();
        timeline.record({
            orderId: 'FAST-1',
            strategyId: 'algo1',
            symbol: 'NIFTY22DEC2625750CE',
            side: 'BUY',
            quantity: 65,
            triggerPrice: 100,
            orderSentAt: Date.now(),
            orderSentPerf: sentPerf,
            brokerAcceptedPerf: sentPerf + 2
        });

        const fillReadyAt = sentPerf + 120;
        let delayMs = 0;
        await new Promise((resolve) => {
            const fakeRisk = {
                applyFill: () => {
                    delayMs = performance.now() - sentPerf;
                    resolve();
                    return true;
                }
            };
            const fakeRouter = {
                getOrderStatus: async () => (performance.now() >= fillReadyAt
                    ? { data: { orderid: 'FAST-1', status: 'complete', averageprice: 100.2, filledshares: 65 } }
                    : { data: { orderid: 'FAST-1', status: 'open', averageprice: 0, filledshares: 0 } })
            };
            const tracker = new OrderFillTracker({
                riskService: fakeRisk,
                timelineTracker: timeline,
                getRouter: () => fakeRouter,
                initialPollMs: 150,
                pollMs: 1000
            });
            tracker.track({ symbol: 'NIFTY22DEC2625750CE', orderId: 'FAST-1', quantity: 65 });
        });

        expect(delayMs).toBeGreaterThanOrEqual(115);
        expect(delayMs).toBeLessThan(450);
        const rec = timeline.getRecent(1)[0];
        expect(rec.fillPrice).toBe(100.2);
        expect(rec.slippagePts).toBe(0.2);
    });

    it('OrderStreamClient terminates half-open zombie socket when heartbeat silence exceeds 65s', () => {
        vi.useFakeTimers();
        try {
            const client = new OrderStreamClient({ getValidSession: async () => ({}) }, {});
            const terminate = vi.fn();
            const ping = vi.fn();
            client.ws = { readyState: 1, terminate, ping };
            client.lastMessageAt = Date.now() - 70_000;
            client.startPing();
            vi.advanceTimersByTime(30_000);
            expect(terminate).toHaveBeenCalledTimes(1);
            expect(ping).not.toHaveBeenCalled();
            client.stopPing();
        } finally {
            vi.useRealTimers();
        }
    });

    it('ClockSyncMonitor tracks IST exchange skew and alerts when drift exceeds threshold', () => {
        const alerts = [];
        const mon = new ClockSyncMonitor({
            warnThresholdMs: 2000,
            onAlert: (a) => alerts.push(a)
        });
        const now = Date.now();
        mon.recordExchangeSample(now - 350, now);
        expect(mon.getHealth().status).toBe('OK');
        expect(alerts.length).toBe(0);

        mon.recordExchangeSample(now - 4500, now);
        expect(mon.getHealth().status).toBe('DRIFT_WARNING');
        expect(alerts.length).toBe(1);
        expect(alerts[0].code).toBe('CLOCK_DRIFT_WARNING');
    });

    it('emits trade:recorded for every BUY/SELL (both Algo 1 & Algo 2) including simultaneous CE+PE exits, and manualStartEntry works', async () => {
        const dir = makeTempDir();
        try {
            const master = makeMaster();
            const paperBroker = new PaperBroker(500_000, { instrumentService: master });
            const router = new BrokerRouter({ paperBroker });
            const settingsStore = { getSettings: () => ({ settings: cloneDefaultIndicatorSettings() }) };
            const risk = new RiskManagementService({ brokerRouter: router, settingsStore, instrumentService: master });
            risk.stateFile = path.join(dir, 'risk.json');
            const latestTicks = {
                NIFTY22DEC2625750CE: { tick: { ltp: 100, bid: 99.8, ask: 100.2 }, updatedAt: Date.now(), stale: false },
                NIFTY22DEC2625750PE: { tick: { ltp: 110, bid: 109.8, ask: 110.2 }, updatedAt: Date.now(), stale: false }
            };
            paperBroker.updateQuote('NIFTY22DEC2625750CE', latestTicks.NIFTY22DEC2625750CE.tick);
            paperBroker.updateQuote('NIFTY22DEC2625750PE', latestTicks.NIFTY22DEC2625750PE.tick);

            const recorder = new TickRecorder({ dir: path.join(dir, 'ticks'), enabled: true, autoMarketHours: false });
            const aggregator = new CandleAggregator(path.join(dir, 'candles'));
            aggregator.persistLiveCandle = async () => {};

            const haHold = new HaHoldManager({
                accountManager: new MultiAccountManager({ store: { load: async () => [], save: async () => {} } }),
                primaryRouter: router,
                instrumentService: master,
                getLatestTicks: () => latestTicks,
                riskService: risk,
                ruleStore: new HaHoldRuleStore(path.join(dir, 'hh-rules.json')),
                candleAggregator: aggregator,
                stateFile: path.join(dir, 'hh-state.json')
            });
            await haHold.init();
            haHold.on('trade:recorded', (row) => recorder.recordTradeEvent(row));

            // Test manualStartEntry bug fix
            await haHold.saveRule({
                id: 'r-manual',
                enabled: true,
                lots: 1,
                tradingsymbol: 'NIFTY22DEC2625750CE',
                symboltoken: '58666',
                exchange: 'NFO',
                maxEntriesPerDay: 10,
                reentryDelaySec: 0,
                schedule: { startTime: '00:00', noNewEntryAfter: '23:58', squareOffTime: '23:59' },
                haHold: { initialStopEnabled: false, stopBufferPts: null, targetPts: 5 }
            });
            const mRes = await haHold.manualStartEntry('r-manual');
            expect(mRes.status).toBe('SUBMITTED');
            expect(haHold.activeEntries.has('r-manual')).toBe(true);

            // Exit manually -> both ENTRY and EXIT recorded with netPnl
            latestTicks.NIFTY22DEC2625750CE.tick = { ltp: 106, bid: 105.8, ask: 106.2 };
            paperBroker.updateQuote('NIFTY22DEC2625750CE', latestTicks.NIFTY22DEC2625750CE.tick);
            await haHold.manualExitLeg('r-manual');

            // Algo 1 also emits trade:recorded with netPnl on SELL
            const algo1Events = [];
            const algo1 = new CentralSignalManager({
                accountManager: new MultiAccountManager({ store: { load: async () => [], save: async () => {} } }),
                primaryRouter: router,
                instrumentService: master,
                getLatestTicks: () => latestTicks,
                riskService: risk,
                ruleStore: new AlgoRuleStore(path.join(dir, 'a1-rules.json')),
                candleAggregator: aggregator
            });
            await algo1.init();
            algo1.on('trade:recorded', (row) => {
                algo1Events.push(row);
                recorder.recordTradeEvent(row);
            });
            await algo1.saveRule({
                id: 'a1-1',
                enabled: true,
                lots: 1,
                tradingsymbol: 'NIFTY22DEC2625750PE',
                symboltoken: '58667',
                exchange: 'NFO',
                schedule: { startTime: '00:00', noNewEntryAfter: '23:58', squareOffTime: '23:59' }
            });
            await algo1.dispatchAlgoEntry(algo1.ruleStore.rules[0], { time: Math.floor(Date.now() / 60_000) * 60, open: 109, high: 110, low: 109, close: 110 });
            latestTicks.NIFTY22DEC2625750PE.tick = { ltp: 115, bid: 114.8, ask: 115.2 };
            paperBroker.updateQuote('NIFTY22DEC2625750PE', latestTicks.NIFTY22DEC2625750PE.tick);
            await algo1.dispatchAlgoExit(algo1.ruleStore.rules[0], 'ALGO_EXIT_TRIGGER');

            expect(algo1Events.length).toBe(2);
            expect(algo1Events[1].side).toBe('SELL');
            expect(algo1Events[1].grossPnl).toBeGreaterThan(0);
            expect(algo1Events[1].charges).toBeGreaterThan(0);
            expect(algo1Events[1].netPnl).toBeLessThan(algo1Events[1].grossPnl);

            await recorder.flush();
            const tickDir = path.join(dir, 'ticks');
            const files = readdirSync(tickDir).map((f) => path.join(tickDir, f));
            const ceFile = files.find((f) => f.includes('25750CE'));
            const peFile = files.find((f) => f.includes('25750PE'));
            expect(ceFile).toBeTruthy();
            expect(peFile).toBeTruthy();
            const ceBundle = await readRecordingBundle(ceFile);
            const peBundle = await readRecordingBundle(peFile);
            expect(ceBundle.trades.length).toBe(2);
            expect(peBundle.trades.length).toBe(2);
            expect(ceBundle.trades[1].exitReason).toBe('MANUAL_EXIT');
            expect(peBundle.trades[1].exitReason).toBe('ALGO_EXIT_TRIGGER');
        } finally {
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
    });
});
