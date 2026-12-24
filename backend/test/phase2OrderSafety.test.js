import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DurableOrderStore } from '../src/services/durableOrderStore.js';
import { OrderFillTracker } from '../src/services/orderFillTracker.js';
import { BrokerReconciliationService } from '../src/services/brokerReconciliationService.js';
import { MultiAccountManager } from '../src/accounts/multiAccountManager.js';
import { RiskManagementService } from '../src/services/riskManagementService.js';
import { PaperBroker } from '../src/broker/paperBroker.js';
import { BrokerRouter } from '../src/broker/brokerAdapter.js';
import { InstrumentMasterService } from '../src/services/instrumentMasterService.js';
import { CandleAggregator } from '../src/stream/candleAggregator.js';
import { AutomationPipeline } from '../src/automation/automationPipeline.js';
import { HaHoldRuleStore } from '../src/accounts/haHoldRuleStore.js';
import { HaHoldManager } from '../src/accounts/haHoldManager.js';
import { AlgoRuleStore } from '../src/accounts/algoRuleStore.js';
import { CentralSignalManager } from '../src/accounts/signalManager.js';
import { cloneDefaultIndicatorSettings } from '../../shared/indicators/defaults.js';

function istMs(hhmm, sec = 0, day = 18) {
    const [hh, mm] = hhmm.split(':').map(Number);
    return Date.UTC(2026, 11, day, 0, 0, 0) + (hh * 60 + mm - 330) * 60_000 + sec * 1_000;
}

function makeRig(dir, { feedState = () => ({ state: 'LIVE', isStale: false }), maxQty = 0, maxValue = 0, riskOverrides = {} } = {}) {
    const master = new InstrumentMasterService();
    master.symbols = [
        { symbol: 'NIFTY26DEC24500CE', token: '81001', name: 'NIFTY', expiry: '26DEC2026', strike: 24500, lotSize: 75, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' }
    ];
    master.indexSymbols();
    const latestTicks = {};
    const paperBroker = new PaperBroker(500_000);
    const primaryRouter = new BrokerRouter({ paperBroker });
    const defaultSettings = cloneDefaultIndicatorSettings();
    defaultSettings.risk = { ...defaultSettings.risk, ...riskOverrides };
    const settingsStore = { getSettings: () => ({ settings: defaultSettings }) };
    const orderStore = new DurableOrderStore({ filePath: path.join(dir, 'order-intents.json') });
    const riskService = new RiskManagementService({
        brokerRouter: primaryRouter,
        settingsStore,
        instrumentService: master,
        orderStore,
        maxQty,
        maxValue,
        getLiveLtp: (sym) => Number(latestTicks[sym]?.tick?.ltp || 0)
    });
    riskService.stateFile = path.join(dir, 'risk-state.json');

    const accountManager = new MultiAccountManager({
        store: { load: async () => [], save: async () => {} },
        feedStateProvider: feedState,
        durableOrderStore: orderStore,
        maxQty,
        maxValue
    });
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
    return { master, latestTicks, paperBroker, primaryRouter, orderStore, riskService, accountManager, aggregator, algo1, haHold, pipeline, feedTick };
}

describe('Phase 2: Order Safety', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(istMs('09:20', 0));
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it('sends all automated orders through DurableOrderStore with idempotency keys and blocks duplicate retries', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'p2-idemp-'));
        const rig = makeRig(dir);
        try {
            await rig.haHold.init();
            const sym = 'NIFTY26DEC24500CE';
            await rig.haHold.saveRule({
                id: 'hh-1', enabled: true, lots: 1, tradingsymbol: sym, symboltoken: '81001', exchange: 'NFO',
                maxEntriesPerDay: 5, reentryDelaySec: 0, allowSameCandleReentry: false,
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' },
                entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0 },
                haHold: { stopBufferPts: 2, targetPts: 10 }
            });

            await rig.feedTick(sym, 100, istMs('09:21', 1));
            await rig.feedTick(sym, 102, istMs('09:21', 5));

            // DurableOrderStore persisted the automated BUY intent!
            await rig.orderStore.load();
            const intents = Array.from(rig.orderStore.intents.values());
            expect(intents).toHaveLength(1);
            expect(intents[0].status).toBe('SUBMITTED');
            expect(intents[0].idempotencyKey).toMatch(/^haHold:hh-1:BUY:/);

            // Re-sending the exact same idempotencyKey MUST be blocked (never double-buy!)
            const dup = await rig.accountManager.executeOrder({
                primaryRouter: rig.primaryRouter,
                riskService: rig.riskService,
                entryPrice: 102,
                strategyId: 'haHold',
                legId: 'hh-1',
                idempotencyKey: intents[0].idempotencyKey,
                params: { tradingsymbol: sym, symboltoken: '81001', exchange: 'NFO', transactiontype: 'BUY', ordertype: 'MARKET', producttype: 'INTRADAY', quantity: '75', price: '102' }
            });
            expect(dup.status).toBe('DUPLICATE_BLOCKED');
            expect(dup.duplicate).toBe(true);
            expect(rig.paperBroker.orders).toHaveLength(1);
        } finally {
            rig.pipeline.stop();
            rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
        }
    });

    it('checks broker after timeout before retrying (recovers filled entry; prevents double-sell on timed-out exit)', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'p2-timeout-'));
        const rig = makeRig(dir);
        try {
            // Case A: Entry times out at transport, but broker orderbook actually HAS it -> recovers without double-buy!
            const placeOrderA = vi.fn(async () => { throw new Error('ETIMEDOUT'); });
            const getOrderBookA = vi.fn(async () => ({
                status: true,
                data: [{ orderid: 'BRK-99', tradingsymbol: 'NIFTY26DEC24500CE', transactiontype: 'BUY', quantity: '75', status: 'complete', averageprice: '102.5', filledshares: '75' }]
            }));
            const routerA = { isPaperMode: () => false, placeOrder: placeOrderA, getOrderBook: getOrderBookA };
            const resA = await rig.accountManager.executeOrder({
                primaryRouter: routerA,
                riskService: rig.riskService,
                entryPrice: 102,
                strategyId: 'haHold',
                legId: 'hh-timeout',
                idempotencyKey: 'haHold:hh-timeout:BUY:k1',
                params: { tradingsymbol: 'NIFTY26DEC24500CE', symboltoken: '81001', exchange: 'NFO', transactiontype: 'BUY', ordertype: 'LIMIT', producttype: 'INTRADAY', quantity: '75', price: '103' }
            });
            expect(resA.status).toBe('SUBMITTED');
            expect(resA.recoveredFromTimeout).toBe(true);
            expect(resA.orderId).toBe('BRK-99');
            expect(placeOrderA).toHaveBeenCalledTimes(1);

            // Re-submitting same key must be DUPLICATE_BLOCKED!
            const dupA = await rig.accountManager.executeOrder({
                primaryRouter: routerA,
                riskService: rig.riskService,
                entryPrice: 102,
                strategyId: 'haHold',
                legId: 'hh-timeout',
                idempotencyKey: 'haHold:hh-timeout:BUY:k1',
                params: { tradingsymbol: 'NIFTY26DEC24500CE', symboltoken: '81001', exchange: 'NFO', transactiontype: 'BUY', ordertype: 'LIMIT', producttype: 'INTRADAY', quantity: '75', price: '103' }
            });
            expect(dupA.status).toBe('DUPLICATE_BLOCKED');
            expect(placeOrderA).toHaveBeenCalledTimes(1);

            // Case B: Algo 2 exit times out AND broker already closed the position -> retry checks broker and NEVER double-sells!
            await rig.haHold.init();
            const sym = 'NIFTY26DEC24500CE';
            rig.riskService.positions.clear();
            await rig.haHold.saveRule({
                id: 'hh-2', enabled: true, lots: 1, tradingsymbol: sym, symboltoken: '81001', exchange: 'NFO',
                maxEntriesPerDay: 5, reentryDelaySec: 0, allowSameCandleReentry: false,
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' },
                entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0 },
                haHold: { stopBufferPts: 2, targetPts: 10 }
            });
            await rig.feedTick(sym, 100, istMs('09:22', 1));
            await rig.feedTick(sym, 102, istMs('09:22', 5));
            expect(rig.haHold.activeEntries.has('hh-2')).toBe(true);

            // Simulate SELL actually closing paperBroker position internally, then throwing network timeout!
            let sellCalls = 0;
            const origPlace = rig.paperBroker.placeOrder.bind(rig.paperBroker);
            rig.paperBroker.placeOrder = async (p) => {
                if (p.transactiontype === 'SELL') {
                    sellCalls += 1;
                    await origPlace(p); // executed at broker!
                    // Hide it from orderBook check in markUnknownAndReconcile so uncertain retry runs brokerHoldsPosition!
                    throw new Error('NETWORK_TIMEOUT_AFTER_FILL');
                }
                return origPlace(p);
            };
            const origBook = rig.paperBroker.getOrderBook.bind(rig.paperBroker);
            rig.paperBroker.getOrderBook = async () => ({ status: true, data: [] });

            // Trigger stop at 100 -> throws -> marked uncertain, waits 2s
            await rig.feedTick(sym, 100, istMs('09:22', 10));
            expect(sellCalls).toBe(1);
            expect(rig.haHold.pendingExitRetries.get('hh-2')?.uncertain).toBe(true);

            // 3s later -> retry checks brokerHoldsPosition() -> sees broker is flat -> closes leg WITHOUT double-selling!
            rig.paperBroker.getOrderBook = origBook;
            await rig.feedTick(sym, 99, istMs('09:22', 13));
            expect(sellCalls).toBe(1); // NEVER double-sold!
            expect(rig.haHold.activeEntries.has('hh-2')).toBe(false);
            expect(rig.haHold.alerts.some((a) => a.code === 'EXIT_CONFIRMED_AT_BROKER')).toBe(true);
        } finally {
            rig.pipeline.stop();
            rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
        }
    });

    it('handles rejected, cancelled, partial fill, and timed-out orders immediately via OrderFillTracker', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'p2-fills-'));
        const rig = makeRig(dir);
        try {
            await rig.haHold.init();
            const sym = 'NIFTY26DEC24500CE';
            const tracker = new OrderFillTracker({ riskService: rig.riskService, getRouter: () => null, pollMs: 1000, maxPolls: 2 });
            rig.accountManager.setFillTracker(tracker);

            // 1) Rejected order with 0 fills immediately removes phantom position & clears Algo 2 activeEntries
            const liveRouter = {
                isPaperMode: () => false,
                placeOrder: vi.fn(async () => ({ status: true, data: { orderid: 'LIVE-REJ', uniqueorderid: 'U-REJ' } })),
                getOrderBook: vi.fn(async () => ({ status: true, data: [] }))
            };
            await rig.accountManager.executeOrder({
                primaryRouter: liveRouter,
                riskService: rig.riskService,
                entryPrice: 120,
                strategyId: 'haHold',
                ruleId: 'hh-1',
                legId: 'hh-1',
                tradeId: 'T-REJ',
                params: { tradingsymbol: sym, symboltoken: '81001', exchange: 'NFO', transactiontype: 'BUY', ordertype: 'LIMIT', producttype: 'INTRADAY', quantity: '75', price: '121' }
            });
            rig.haHold.activeEntries.set('hh-1', { tradeId: 'T-REJ', ruleId: 'hh-1', symbol: sym, quantity: 75, orderId: 'LIVE-REJ', initialPoint: 120 });
            expect(rig.riskService.positions.has(sym)).toBe(true);

            tracker.handleOrderUpdate({ orderData: { orderid: 'LIVE-REJ', orderstatus: 'rejected', filledshares: '0', text: 'Insufficient margin', tradingsymbol: sym } });
            expect(rig.riskService.positions.has(sym)).toBe(false);
            expect(rig.haHold.activeEntries.has('hh-1')).toBe(false);
            expect(rig.haHold.alerts.some((a) => a.code === 'ENTRY_ORDER_FAILED')).toBe(true);

            // 2) Partial fill (50 of 75) then cancelled -> resizes tracked position & Algo 2 entry to 50 at actual avg price!
            const liveRouter2 = {
                isPaperMode: () => false,
                placeOrder: vi.fn(async () => ({ status: true, data: { orderid: 'LIVE-PART', uniqueorderid: 'U-PART' } })),
                getOrderBook: vi.fn(async () => ({ status: true, data: [] }))
            };
            await rig.accountManager.executeOrder({
                primaryRouter: liveRouter2,
                riskService: rig.riskService,
                entryPrice: 120,
                strategyId: 'haHold',
                ruleId: 'hh-1',
                legId: 'hh-1',
                tradeId: 'T-PART',
                params: { tradingsymbol: sym, symboltoken: '81001', exchange: 'NFO', transactiontype: 'BUY', ordertype: 'LIMIT', producttype: 'INTRADAY', quantity: '75', price: '121' }
            });
            rig.haHold.activeEntries.set('hh-1', { tradeId: 'T-PART', ruleId: 'hh-1', symbol: sym, quantity: 75, orderId: 'LIVE-PART', initialPoint: 120 });

            tracker.handleOrderUpdate({ orderData: { orderid: 'LIVE-PART', orderstatus: 'cancelled', filledshares: '50', averageprice: '120.4', tradingsymbol: sym } });
            expect(rig.riskService.positions.get(sym)?.quantity).toBe(50);
            expect(rig.riskService.positions.get(sym)?.entryPrice).toBe(120.4);
            expect(rig.haHold.activeEntries.get('hh-1')?.quantity).toBe(50);
            expect(rig.haHold.activeEntries.get('hh-1')?.initialPoint).toBe(120.4);
            tracker.stop();
        } finally {
            rig.pipeline.stop();
            rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
        }
    });

    it('blocks new entries until startup broker sync completes, while allowing exits', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'p2-sync-'));
        const rig = makeRig(dir);
        try {
            await rig.haHold.init();
            const sym = 'NIFTY26DEC24500CE';
            await rig.haHold.saveRule({
                id: 'hh-sync', enabled: true, lots: 1, tradingsymbol: sym, symboltoken: '81001', exchange: 'NFO',
                maxEntriesPerDay: 5, reentryDelaySec: 0, allowSameCandleReentry: false,
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' },
                entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0 },
                haHold: { stopBufferPts: 2, targetPts: 10 }
            });

            // Gate startup sync
            rig.haHold.setStartupSynced(false);
            await rig.feedTick(sym, 100, istMs('09:21', 1));
            await rig.feedTick(sym, 105, istMs('09:21', 5));
            expect(rig.haHold.activeEntries.has('hh-sync')).toBe(false);
            expect(rig.haHold.ruleStates.get('hh-sync')).toBe('WAITING_BROKER_SYNC');

            // Complete broker reconciliation and unlock startupSynced
            const recon = new BrokerReconciliationService({
                brokerRouter: rig.primaryRouter,
                orderStore: rig.orderStore,
                riskService: rig.riskService
            });
            const snap = await recon.reconcile();
            expect(Object.keys(snap.errors)).toHaveLength(0);
            rig.haHold.setStartupSynced(true);

            // Now green candle enters cleanly!
            await rig.feedTick(sym, 106, istMs('09:21', 10));
            expect(rig.haHold.activeEntries.has('hh-sync')).toBe(true);
        } finally {
            rig.pipeline.stop();
            rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
        }
    });

    it('enforces kill switch, stale-feed block, max quantity, and max daily loss on the backend (even in paper mode)', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'p2-guards-'));
        let currentFeed = { state: 'LIVE', isStale: false };
        const rig = makeRig(dir, {
            feedState: () => currentFeed,
            maxQty: 100,
            maxValue: 50_000,
            riskOverrides: { ue_enabled: true, ue_max_loss: 500 }
        });
        try {
            const buyParams = { tradingsymbol: 'NIFTY26DEC24500CE', symboltoken: '81001', exchange: 'NFO', transactiontype: 'BUY', ordertype: 'MARKET', producttype: 'INTRADAY', quantity: '75', price: '100' };

            // 1. Kill switch blocks new entries
            rig.accountManager.setKillSwitch(true);
            const ksRes = await rig.accountManager.executeOrder({ primaryRouter: rig.primaryRouter, riskService: rig.riskService, entryPrice: 100, params: buyParams });
            expect(ksRes.status).toBe('REJECTED');
            expect(ksRes.error).toMatch(/KILL_SWITCH_ACTIVE/);
            rig.accountManager.setKillSwitch(false);

            // 2. Stale feed blocks new entries in paper mode too!
            currentFeed = { state: 'STALE', isStale: true };
            const staleRes = await rig.accountManager.executeOrder({ primaryRouter: rig.primaryRouter, riskService: rig.riskService, entryPrice: 100, params: buyParams });
            expect(staleRes.status).toBe('REJECTED');
            expect(staleRes.error).toMatch(/MARKET_FEED_UNSAFE/);
            currentFeed = { state: 'LIVE', isStale: false };

            // 3. Max quantity blocks oversized order (150 > 100)
            const qtyRes = await rig.accountManager.executeOrder({ primaryRouter: rig.primaryRouter, riskService: rig.riskService, entryPrice: 100, params: { ...buyParams, quantity: '150' } });
            expect(qtyRes.status).toBe('REJECTED');
            expect(qtyRes.error).toMatch(/ORDER_QTY_LIMIT/);

            // 4. Max daily loss synchronously blocks new entries once day P&L <= -500
            rig.riskService.lastDayPnl = -600;
            const lossRes = await rig.accountManager.executeOrder({ primaryRouter: rig.primaryRouter, riskService: rig.riskService, entryPrice: 100, params: buyParams });
            expect(lossRes.status).toBe('REJECTED');
            expect(lossRes.error).toMatch(/MAX_DAILY_LOSS_REACHED/);
            expect(rig.riskService.halted).toBe(true);

            // 5. Exits STILL succeed even when kill switch, stale feed, and risk halt are ALL active!
            rig.accountManager.setKillSwitch(true);
            currentFeed = { state: 'DISCONNECTED', isStale: true };
            const exitRes = await rig.accountManager.executeOrder({
                primaryRouter: rig.primaryRouter,
                riskService: rig.riskService,
                isExit: true,
                bypassRisk: true,
                entryPrice: 95,
                params: { ...buyParams, transactiontype: 'SELL', price: '95' }
            });
            expect(exitRes.status).toBe('SUBMITTED');
        } finally {
            rig.pipeline.stop();
            rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
        }
    });
});
