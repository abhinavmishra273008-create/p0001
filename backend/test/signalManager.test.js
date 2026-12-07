import { describe, expect, it, vi } from 'vitest';
import { CentralSignalManager } from '../src/accounts/signalManager.js';
import { AlgoRuleStore } from '../src/accounts/algoRuleStore.js';
import { MultiAccountManager } from '../src/accounts/multiAccountManager.js';
import { PaperBroker } from '../src/broker/paperBroker.js';
import { BrokerRouter } from '../src/broker/brokerAdapter.js';
import { RiskManagementService } from '../src/services/riskManagementService.js';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';

function createHarness() {
    const account = {
        id: 'ACC-1', label: 'Paper Account', enabled: true, quantity: 2, lotSize: 25,
        lastError: null,
        sessionManager: { getValidSession: async () => ({}) },
        brokerRouter: {
            isPaperMode: () => true,
            placeOrder: async (params) => ({ status: true, data: { orderid: 'PAPER-1' }, params })
        }
    };
    const accountManager = { accounts: new Map([[account.id, account]]) };
    const instrumentService = { getBySymbol: (symbol) => ({ symbol, token: '123', exchange: 'NFO' }) };
    const manager = new CentralSignalManager({ accountManager, instrumentService, getLatestTicks: () => ({}) });
    return { manager, account };
}

function createIstTimestamp(hhmm) {
    // Construct a deterministic UTC timestamp corresponding to YYYY-MM-DD HH:MM IST (+05:30)
    const [hh, mm] = hhmm.split(':').map(Number);
    const utcMinutes = hh * 60 + mm - 330;
    const base = new Date(Date.UTC(2026, 11, 7, 0, 0, 0));
    return new Date(base.getTime() + utcMinutes * 60_000).getTime();
}

describe('CentralSignalManager', () => {
    it('distributes BUY quantity and lot size to enabled accounts', async () => {
        const { manager } = createHarness();
        const result = await manager.executeSignal({ signalId: 'signal-1', symbol: 'NIFTY25DEC25000CE', side: 'BUY', quantity: 2 });
        expect(result.results).toHaveLength(1);
        expect(result.results[0].quantity).toBe(50);
        expect(result.results[0].status).toBe('SUBMITTED');
    });

    it('blocks signals while stop all is active', async () => {
        const { manager } = createHarness();
        manager.setStopAll(true);
        await expect(manager.executeSignal({ signalId: 'signal-2', symbol: 'NIFTY25DEC25000CE', side: 'SELL' })).rejects.toThrow('stop');
    });

    it('deduplicates an identical signal id', async () => {
        const { manager } = createHarness();
        const first = await manager.executeSignal({ signalId: 'duplicate-1', symbol: 'NIFTY25DEC25000CE', side: 'EXIT' });
        const second = await manager.executeSignal({ signalId: 'duplicate-1', symbol: 'NIFTY25DEC25000CE', side: 'EXIT' });
        expect(first.duplicate).toBe(false);
        expect(second.duplicate).toBe(true);
    });

    it('routes primary paper algo entries/exits cleanly without double-counting position size', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'algo-test-'));
        try {
            const paperBroker = new PaperBroker(10000);
            const primaryRouter = new BrokerRouter({ paperBroker });
            const settingsStore = { getSettings: () => ({ settings: { risk: { sl_enabled: false }, useLiveCandle: false } }) };
            const instrumentService = {
                getBySymbol: (sym) => sym === 'SBIN-EQ' ? { symbol: 'SBIN-EQ', token: '3045', exchange: 'NSE', lotSize: 1 } : null,
                getByExchangeToken: (ex, tok) => tok === '3045' ? { symbol: 'SBIN-EQ', token: '3045', exchange: 'NSE', lotSize: 1 } : null
            };
            const riskService = new RiskManagementService({ brokerRouter: primaryRouter, settingsStore, instrumentService });
            const accountManager = new MultiAccountManager({ store: { load: async () => [], save: async () => {} } });
            const ruleStore = new AlgoRuleStore(path.join(dir, 'rules.json'));
            const subscribeSymbol = vi.fn();

            const manager = new CentralSignalManager({
                accountManager,
                primaryRouter,
                instrumentService,
                getLatestTicks: () => ({ 'SBIN-EQ': { tick: { ltp: 805 } } }),
                riskService,
                ruleStore,
                indicatorStore: settingsStore,
                subscribeSymbol
            });
            await manager.init();
            const saved = await manager.saveRule({
                id: 'default',
                enabled: true,
                tradingsymbol: 'SBIN-EQ',
                timeframe: 'ONE_MINUTE',
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' },
                entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0 },
                exitTrigger: { mode: 'CANDLE_RED_TICK_START', tickBufferPoints: 0 }
            });
            expect(saved.symboltoken).toBe('3045');
            expect(subscribeSymbol).toHaveBeenCalledTimes(1);

            const tActive = createIstTimestamp('10:00');
            // Unrelated symbol must never trigger the rule
            await manager.processCandleEvent({
                type: 'candle:tick', symbol: 'INFY-EQ', interval: 'ONE_MINUTE', now: tActive,
                candle: { time: 1000, open: 100, close: 105 }
            });
            expect(paperBroker.orders).toHaveLength(0);

            // Flat opening tick (open === close) must NOT enter
            await manager.processCandleEvent({
                type: 'candle:tick', symbol: 'SBIN-EQ', interval: 'ONE_MINUTE', now: tActive,
                candle: { time: 1000, open: 800, close: 800 }
            });
            expect(paperBroker.orders).toHaveLength(0);

            // Green tick triggers MARKET BUY fill in PaperBroker
            await manager.processCandleEvent({
                type: 'candle:tick', symbol: 'SBIN-EQ', interval: 'ONE_MINUTE', now: tActive,
                candle: { time: 1000, open: 800, close: 805 }
            });
            expect(paperBroker.orders).toHaveLength(1);
            expect(paperBroker.orders[0].status).toBe('complete');
            expect(paperBroker.positions).toHaveLength(1);
            // Position quantity defaults to 1 broker lot (lotSize = 1 -> 1 unit), not doubled
            expect(riskService.positions.get('SBIN-EQ')?.quantity).toBe(1);

            // Red tick in same candle triggers MARKET SELL exit and does not whip-reenter on next green tick of same candle
            await manager.processCandleEvent({
                type: 'candle:tick', symbol: 'SBIN-EQ', interval: 'ONE_MINUTE', now: tActive,
                candle: { time: 1000, open: 800, close: 798 }
            });
            expect(paperBroker.orders).toHaveLength(2);
            expect(paperBroker.positions).toHaveLength(0);
            expect(riskService.positions.has('SBIN-EQ')).toBe(false);

            await manager.processCandleEvent({
                type: 'candle:tick', symbol: 'SBIN-EQ', interval: 'ONE_MINUTE', now: tActive,
                candle: { time: 1000, open: 800, close: 804 }
            });
            expect(paperBroker.orders).toHaveLength(2);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('enforces IST schedule windows, CANDLE_GREEN_CLOSE, and square-off without duplicate risk exits', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'algo-sched-'));
        try {
            const placed = [];
            const primaryRouter = {
                isPaperMode: () => false,
                placeOrder: vi.fn(async (params) => {
                    placed.push(params);
                    return { status: true, data: { orderid: `LIVE-${placed.length}` } };
                })
            };
            const instrumentService = {
                getBySymbol: () => ({ symbol: 'SBIN-EQ', token: '3045', exchange: 'NSE', lotSize: 1 }),
                getByExchangeToken: () => ({ symbol: 'SBIN-EQ', token: '3045', exchange: 'NSE', lotSize: 1 })
            };
            const settingsStore = { getSettings: () => ({ settings: { risk: { sl_enabled: false } } }) };
            const riskService = new RiskManagementService({ brokerRouter: primaryRouter, settingsStore, instrumentService });
            const accountManager = new MultiAccountManager({ store: { load: async () => [], save: async () => {} } });
            const ruleStore = new AlgoRuleStore(path.join(dir, 'rules.json'));

            const manager = new CentralSignalManager({
                accountManager, primaryRouter, instrumentService, getLatestTicks: () => ({}), riskService, ruleStore
            });
            await manager.init();
            await manager.saveRule({
                id: 'close-rule', enabled: true, tradingsymbol: 'SBIN-EQ', timeframe: 'ONE_MINUTE',
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' },
                entryTrigger: { mode: 'CANDLE_GREEN_CLOSE', tickBufferPoints: 0 },
                exitTrigger: { mode: 'CANDLE_RED_CLOSE', tickBufferPoints: 0 }
            });

            // After noNewEntryAfter (14:50): must stay NO_NEW_ENTRIES and never enter
            await manager.processCandleEvent({
                type: 'candle:final', symbol: 'SBIN-EQ', interval: 'ONE_MINUTE',
                now: createIstTimestamp('14:50'), candle: { time: 200, open: 800, close: 810 }
            });
            expect(placed).toHaveLength(0);
            expect(manager.ruleStates.get('close-rule')).toBe('NO_NEW_ENTRIES');

            // Before startTime (09:16): stays WAITING_FOR_START_TIME
            await manager.processCandleEvent({
                type: 'candle:final', symbol: 'SBIN-EQ', interval: 'ONE_MINUTE',
                now: createIstTimestamp('09:16'), candle: { time: 210, open: 800, close: 810 }
            });
            expect(placed).toHaveLength(0);
            expect(manager.ruleStates.get('close-rule')).toBe('WAITING_FOR_START_TIME');

            // Inside active window (10:00): tick update must NOT trigger CANDLE_GREEN_CLOSE
            await manager.processCandleEvent({
                type: 'candle:tick', symbol: 'SBIN-EQ', interval: 'ONE_MINUTE',
                now: createIstTimestamp('10:00'), candle: { time: 220, open: 800, close: 810 }
            });
            expect(placed).toHaveLength(0);

            // Finalized green candle triggers LIVE LIMIT entry with positive price
            await manager.processCandleEvent({
                type: 'candle:final', symbol: 'SBIN-EQ', interval: 'ONE_MINUTE',
                now: createIstTimestamp('10:01'), candle: { time: 220, open: 800, close: 810 }
            });
            expect(placed).toHaveLength(1);
            expect(placed[0].ordertype).toBe('LIMIT');
            expect(placed[0].price).toBe('810');
            expect(manager.ruleStates.get('close-rule')).toBe('IN_POSITION');

            // At squareOffTime (15:15): exits with positive LIMIT price and transitions to SQUARED_OFF
            await manager.processCandleEvent({
                type: 'candle:tick', symbol: 'SBIN-EQ', interval: 'ONE_MINUTE',
                now: createIstTimestamp('15:15'), candle: { time: 300, open: 812, close: 815 }
            });
            expect(placed).toHaveLength(2);
            expect(placed[1].transactiontype).toBe('SELL');
            expect(placed[1].ordertype).toBe('LIMIT');
            expect(placed[1].price).toBe('815');
            expect(manager.ruleStates.get('close-rule')).toBe('SQUARED_OFF');

            // Risk force exit event must NOT place a second duplicate exit order
            await manager.handleRiskForceExit({ symbol: 'SBIN-EQ', reason: 'SL_HIT' });
            expect(placed).toHaveLength(2);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('evaluates INDICATOR mode using SMA cross up/down on candle history', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'algo-ind-'));
        try {
            const paperBroker = new PaperBroker(10000);
            const primaryRouter = new BrokerRouter({ paperBroker });
            const instrumentService = {
                getBySymbol: () => ({ symbol: 'NIFTY-IND', token: '999', exchange: 'NSE', lotSize: 1 }),
                getByExchangeToken: () => ({ symbol: 'NIFTY-IND', token: '999', exchange: 'NSE', lotSize: 1 })
            };
            const indicatorStore = {
                getSettings: () => ({
                    settings: {
                        useLiveCandle: false,
                        sma: {
                            enabled: true,
                            source: 'close',
                            lines: [
                                { id: 'sma1', period: 3, enabled: true },
                                { id: 'sma2', period: 5, enabled: true }
                            ]
                        }
                    }
                })
            };
            const history = [
                { time: 60, open: 100, high: 101, low: 99, close: 100 },
                { time: 120, open: 100, high: 100, low: 98, close: 98 },
                { time: 180, open: 98, high: 98, low: 95, close: 96 },
                { time: 240, open: 96, high: 96, low: 94, close: 94 },
                { time: 300, open: 94, high: 95, low: 93, close: 94 }
            ];
            const candleAggregator = { getHistory: () => history };
            const ruleStore = new AlgoRuleStore(path.join(dir, 'rules.json'));
            const manager = new CentralSignalManager({
                accountManager: new MultiAccountManager({ store: { load: async () => [], save: async () => {} } }),
                primaryRouter,
                instrumentService,
                getLatestTicks: () => ({}),
                ruleStore,
                indicatorStore,
                candleAggregator
            });
            await manager.init();
            await manager.saveRule({
                id: 'ind-rule', enabled: true, tradingsymbol: 'NIFTY-IND', timeframe: 'ONE_MINUTE',
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' },
                entryTrigger: { mode: 'INDICATOR', indicatorCondition: 'SMA_CROSS_UP' },
                exitTrigger: { mode: 'INDICATOR', indicatorCondition: 'SMA_CROSS_DOWN' }
            });

            // Flat close: fast SMA (3) still below slow SMA (5) -> no entry
            await manager.processCandleEvent({
                type: 'candle:final', symbol: 'NIFTY-IND', interval: 'ONE_MINUTE',
                now: createIstTimestamp('11:00'),
                candle: { time: 360, open: 94, high: 95, low: 94, close: 94 }
            });
            expect(paperBroker.orders).toHaveLength(0);

            // Sharp rise finishes bar -> SMA(3) crosses above SMA(5) -> enters BUY
            history.push({ time: 360, open: 94, high: 95, low: 94, close: 94 });
            await manager.processCandleEvent({
                type: 'candle:final', symbol: 'NIFTY-IND', interval: 'ONE_MINUTE',
                now: createIstTimestamp('11:01'),
                candle: { time: 420, open: 94, high: 120, low: 94, close: 120 }
            });
            expect(paperBroker.orders).toHaveLength(1);
            expect(manager.ruleStates.get('ind-rule')).toBe('IN_POSITION');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('uses 1 broker lot by default and scales lots freely with no upper bound', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'algo-lots-'));
        try {
            const paperBroker = new PaperBroker(1000000);
            const primaryRouter = new BrokerRouter({ paperBroker });
            const instrumentService = {
                getBySymbol: () => ({ symbol: 'NIFTY26DEC25000CE', token: '555', exchange: 'NFO', lotSize: 75 }),
                getByExchangeToken: () => ({ symbol: 'NIFTY26DEC25000CE', token: '555', exchange: 'NFO', lotSize: 75 })
            };
            const settingsStore = { getSettings: () => ({ settings: { risk: { sl_enabled: false } } }) };
            const riskService = new RiskManagementService({ brokerRouter: primaryRouter, settingsStore, instrumentService });
            const ruleStore = new AlgoRuleStore(path.join(dir, 'rules.json'));
            const manager = new CentralSignalManager({
                accountManager: new MultiAccountManager({ store: { load: async () => [], save: async () => {} } }),
                primaryRouter,
                instrumentService,
                getLatestTicks: () => ({}),
                riskService,
                ruleStore
            });
            await manager.init();

            // Default 1 lot -> 75 units (even > 50)
            await manager.saveRule({
                id: 'lot-rule', enabled: true, tradingsymbol: 'NIFTY26DEC25000CE', timeframe: 'ONE_MINUTE',
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
            });
            await manager.processCandleEvent({
                type: 'candle:tick', symbol: 'NIFTY26DEC25000CE', interval: 'ONE_MINUTE',
                now: createIstTimestamp('10:30'), candle: { time: 500, open: 200, close: 210 }
            });
            expect(paperBroker.orders[0].quantity).toBe(75);

            // Exit, increase lots to 100 (= 7,500 units @ ₹1000 = ₹75,00,000) -> no upper bound
            await manager.processCandleEvent({
                type: 'candle:tick', symbol: 'NIFTY26DEC25000CE', interval: 'ONE_MINUTE',
                now: createIstTimestamp('10:31'), candle: { time: 500, open: 200, close: 195 }
            });
            await manager.saveRule({
                id: 'lot-rule', enabled: true, lots: 100, tradingsymbol: 'NIFTY26DEC25000CE', timeframe: 'ONE_MINUTE',
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
            });
            await manager.processCandleEvent({
                type: 'candle:tick', symbol: 'NIFTY26DEC25000CE', interval: 'ONE_MINUTE',
                now: createIstTimestamp('10:32'), candle: { time: 560, open: 1000, close: 1010 }
            });
            expect(paperBroker.orders[0].quantity).toBe(7500);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
