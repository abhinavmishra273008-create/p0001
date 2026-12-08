import { describe, expect, it, vi } from 'vitest';
import { CentralSignalManager } from '../src/accounts/signalManager.js';
import { AlgoRuleStore } from '../src/accounts/algoRuleStore.js';
import { MultiAccountManager } from '../src/accounts/multiAccountManager.js';
import { PaperBroker } from '../src/broker/paperBroker.js';
import { BrokerRouter } from '../src/broker/brokerAdapter.js';
import { RiskManagementService } from '../src/services/riskManagementService.js';
import { InstrumentMasterService } from '../src/services/instrumentMasterService.js';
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

    it('resolves ITM1-5 / OTM1-5 and Delta strikes for CE & PE and executes on Spot candle', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'algo-strike-'));
        try {
            const paperBroker = new PaperBroker(500000);
            const primaryRouter = new BrokerRouter({ paperBroker });
            const strikes = [24300, 24350, 24400, 24450, 24500, 24550, 24600, 24650, 24700, 24750, 24800];
            const options = strikes.flatMap((strike) => ([
                { symbol: `NIFTY26DEC${strike}CE`, token: `CE${strike}`, exchange: 'NFO', expiry: '26DEC2026', strike, lotSize: 75 },
                { symbol: `NIFTY26DEC${strike}PE`, token: `PE${strike}`, exchange: 'NFO', expiry: '26DEC2026', strike, lotSize: 75 }
            ]));
            const spotInst = { symbol: 'Nifty 50', token: '99926000', exchange: 'NSE', lotSize: 1 };
            const instrumentService = {
                getBySymbol: (sym) => sym === 'Nifty 50' ? spotInst : options.find((o) => o.symbol === sym) || null,
                getByExchangeToken: (ex, tok) => tok === '99926000' ? spotInst : options.find((o) => o.token === tok) || null,
                getSpotInstrument: () => spotInst,
                getExpiries: () => ['26DEC2026'],
                getOptionsByUnderlyingAndExpiry: () => options
            };
            const optionChainService = {
                getOptionChain: async () => ({
                    spotPrice: 24550,
                    atmStrike: 24550,
                    rows: [
                        { strikePrice: 24450, ce: { symbol: 'NIFTY26DEC24450CE', token: 'CE24450', delta: 0.72, lotSize: 75 }, pe: { symbol: 'NIFTY26DEC24450PE', token: 'PE24450', delta: -0.28, lotSize: 75 } },
                        { strikePrice: 24550, ce: { symbol: 'NIFTY26DEC24550CE', token: 'CE24550', delta: 0.51, lotSize: 75 }, pe: { symbol: 'NIFTY26DEC24550PE', token: 'PE24550', delta: -0.49, lotSize: 75 } },
                        { strikePrice: 24700, ce: { symbol: 'NIFTY26DEC24700CE', token: 'CE24700', delta: 0.29, lotSize: 75 }, pe: { symbol: 'NIFTY26DEC24700PE', token: 'PE24700', delta: -0.71, lotSize: 75 } }
                    ]
                })
            };
            const ruleStore = new AlgoRuleStore(path.join(dir, 'rules.json'));
            const manager = new CentralSignalManager({
                accountManager: new MultiAccountManager({ store: { load: async () => [], save: async () => {} } }),
                primaryRouter,
                instrumentService,
                optionChainService,
                getLatestTicks: () => ({
                    'Nifty 50': { tick: { ltp: 24550 } },
                    NIFTY26DEC24400CE: { tick: { ltp: 210 } },
                    NIFTY26DEC24700CE: { tick: { ltp: 85 } }
                }),
                ruleStore
            });
            await manager.init();

            // ITM3 Call from ATM 24550 -> 24550 - 3*50 = 24400CE
            const itm3Ce = await manager.resolveStrikeForRule({
                strikeSelection: { enabled: true, underlying: 'NIFTY', optionType: 'CE', mode: 'ATM_OFFSET', moneyness: 'ITM3' }
            });
            expect(itm3Ce.ok).toBe(true);
            expect(itm3Ce.contract.symbol).toBe('NIFTY26DEC24400CE');

            // OTM3 Put from ATM 24550 -> 24550 - 3*50 = 24400PE
            const otm3Pe = await manager.resolveStrikeForRule({
                strikeSelection: { enabled: true, underlying: 'NIFTY', optionType: 'PE', mode: 'ATM_OFFSET', moneyness: 'OTM3' }
            });
            expect(otm3Pe.ok).toBe(true);
            expect(otm3Pe.contract.symbol).toBe('NIFTY26DEC24400PE');

            // Delta 0.30 for CE -> 24700CE (delta 0.29); Delta 0.30 for PE -> 24450PE (delta -0.28)
            const deltaCe = await manager.resolveStrikeForRule({
                strikeSelection: { enabled: true, underlying: 'NIFTY', optionType: 'CE', mode: 'DELTA', targetDelta: 0.3 }
            });
            expect(deltaCe.ok).toBe(true);
            expect(deltaCe.contract.symbol).toBe('NIFTY26DEC24700CE');

            const deltaPe = await manager.resolveStrikeForRule({
                strikeSelection: { enabled: true, underlying: 'NIFTY', optionType: 'PE', mode: 'DELTA', targetDelta: 0.3 }
            });
            expect(deltaPe.ok).toBe(true);
            expect(deltaPe.contract.symbol).toBe('NIFTY26DEC24450PE');

            // Spot 5-minute green candle triggers BUY on Delta-resolved CE option, then red candle exits that CE option
            await manager.saveRule({
                id: 'spot-delta-rule',
                enabled: true,
                lots: 1,
                signalSource: 'SPOT',
                timeframe: 'FIVE_MINUTE',
                strikeSelection: { enabled: true, underlying: 'NIFTY', optionType: 'CE', mode: 'DELTA', targetDelta: 0.3 },
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' },
                entryTrigger: { mode: 'CANDLE_GREEN_CLOSE', tickBufferPoints: 0 },
                exitTrigger: { mode: 'CANDLE_RED_CLOSE', tickBufferPoints: 0 }
            });

            await manager.processCandleEvent({
                type: 'candle:final', symbol: 'Nifty 50', interval: 'FIVE_MINUTE',
                now: createIstTimestamp('10:15'), candle: { time: 900, open: 24530, close: 24555 }
            });
            expect(paperBroker.orders).toHaveLength(1);
            expect(paperBroker.orders[0].tradingsymbol).toBe('NIFTY26DEC24700CE');
            expect(paperBroker.orders[0].transactiontype).toBe('BUY');

            await manager.processCandleEvent({
                type: 'candle:final', symbol: 'Nifty 50', interval: 'FIVE_MINUTE',
                now: createIstTimestamp('10:20'), candle: { time: 1200, open: 24555, close: 24540 }
            });
            expect(paperBroker.orders).toHaveLength(2);
            expect(paperBroker.orders[0].tradingsymbol).toBe('NIFTY26DEC24700CE');
            expect(paperBroker.orders[0].transactiontype).toBe('SELL');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('supports Heikin Ashi, OHLC, and Line chart types in algo automation rules', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'algo-charttype-'));
        try {
            const paperBroker = new PaperBroker(100000);
            const primaryRouter = new BrokerRouter({ paperBroker });
            const inst = { symbol: 'SBIN-EQ', token: '3045', exchange: 'NSE', lotSize: 1 };
            const instrumentService = {
                getBySymbol: () => inst,
                getByExchangeToken: () => inst
            };
            const history = [
                // Prior strong bearish bar -> HA open stays high (~105)
                { time: 60, open: 110, high: 112, low: 98, close: 100 }
            ];
            const candleAggregator = { getHistory: () => history };
            const ruleStore = new AlgoRuleStore(path.join(dir, 'rules.json'));
            const manager = new CentralSignalManager({
                accountManager: new MultiAccountManager({ store: { load: async () => [], save: async () => {} } }),
                primaryRouter,
                instrumentService,
                getLatestTicks: () => ({ 'SBIN-EQ': { tick: { ltp: 102 } } }),
                ruleStore,
                candleAggregator
            });
            await manager.init();

            // Heikin Ashi rule: raw bar is slightly green (open 99 -> close 102), but HA close is 100.75 < HA open 105 -> must NOT enter!
            await manager.saveRule({
                id: 'ha-rule',
                enabled: true,
                chartType: 'heikin',
                tradingsymbol: 'SBIN-EQ',
                timeframe: 'ONE_MINUTE',
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' },
                entryTrigger: { mode: 'CANDLE_GREEN_CLOSE', tickBufferPoints: 0 },
                exitTrigger: { mode: 'CANDLE_RED_CLOSE', tickBufferPoints: 0 }
            });
            await manager.processCandleEvent({
                type: 'candle:final', symbol: 'SBIN-EQ', interval: 'ONE_MINUTE',
                now: createIstTimestamp('10:00'),
                candle: { time: 120, open: 99, high: 103, low: 99, close: 102 }
            });
            expect(paperBroker.orders).toHaveLength(0);

            // Switch to Line chart: close 102 > previous close 100 -> bullish, enters BUY!
            await manager.saveRule({
                id: 'ha-rule',
                enabled: true,
                chartType: 'line',
                tradingsymbol: 'SBIN-EQ',
                timeframe: 'ONE_MINUTE',
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' },
                entryTrigger: { mode: 'CANDLE_GREEN_CLOSE', tickBufferPoints: 0 },
                exitTrigger: { mode: 'CANDLE_RED_CLOSE', tickBufferPoints: 0 }
            });
            await manager.processCandleEvent({
                type: 'candle:final', symbol: 'SBIN-EQ', interval: 'ONE_MINUTE',
                now: createIstTimestamp('10:01'),
                candle: { time: 120, open: 103, high: 103, low: 101, close: 102 }
            });
            expect(paperBroker.orders).toHaveLength(1);
            expect(paperBroker.orders[0].transactiontype).toBe('BUY');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('automates newly listed IPO stocks and non-watchlist F&O stock options simultaneously', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'algo-ipos-'));
        try {
            const master = new InstrumentMasterService();
            master.symbols = [
                { symbol: 'SWIGGY-EQ', token: '90001', name: 'SWIGGY LTD', expiry: '', strike: null, lotSize: 1, instrumentType: '', exchangeType: 1, exchange: 'NSE' },
                { symbol: 'NTPCGREEN-BE', token: '90002', name: 'NTPC GREEN ENERGY', expiry: '', strike: null, lotSize: 1, instrumentType: '', exchangeType: 1, exchange: 'NSE' },
                { symbol: '544280', token: '544280', name: 'HYUNDAI MOTOR INDIA', expiry: '', strike: null, lotSize: 1, instrumentType: '', exchangeType: 3, exchange: 'BSE' },
                { symbol: 'RELIANCE-EQ', token: '2885', name: 'RELIANCE', expiry: '', strike: null, lotSize: 1, instrumentType: '', exchangeType: 1, exchange: 'NSE' },
                { symbol: 'RELIANCE26DEC1300CE', token: '70001', name: 'RELIANCE', expiry: '26DEC2026', strike: 1300, lotSize: 500, instrumentType: 'OPTSTK', exchangeType: 2, exchange: 'NFO' },
                { symbol: 'RELIANCE26DEC1320CE', token: '70002', name: 'RELIANCE', expiry: '26DEC2026', strike: 1320, lotSize: 500, instrumentType: 'OPTSTK', exchangeType: 2, exchange: 'NFO' }
            ];
            master.indexSymbols();

            // Search by IPO company name finds BSE / NSE-BE / NSE-EQ IPOs cleanly
            expect(master.search('HYUNDAI')[0].symbol).toBe('544280');
            expect(master.search('NTPC GREEN')[0].symbol).toBe('NTPCGREEN-BE');
            expect(master.getSpotInstrument('NTPCGREEN')?.symbol).toBe('NTPCGREEN-BE');

            const paperBroker = new PaperBroker(1000000);
            const primaryRouter = new BrokerRouter({ paperBroker });
            const optionChainService = {
                getOptionChain: async (underlying) => (
                    underlying === 'RELIANCE' ? { spotPrice: 1302, atmStrike: 1300, rows: [] } : null
                )
            };
            const ruleStore = new AlgoRuleStore(path.join(dir, 'rules.json'));
            const manager = new CentralSignalManager({
                accountManager: new MultiAccountManager({ store: { load: async () => [], save: async () => {} } }),
                primaryRouter,
                instrumentService: master,
                optionChainService,
                // Note: RELIANCE-EQ is NOT in latestTicks — spotPrice comes from optionChainService fallback!
                getLatestTicks: () => ({
                    'SWIGGY-EQ': { tick: { ltp: 465 } },
                    '544280': { tick: { ltp: 1850 } },
                    RELIANCE26DEC1300CE: { tick: { ltp: 28 } }
                }),
                ruleStore
            });
            await manager.init();

            await manager.saveRule({
                id: 'ipo-nse',
                enabled: true,
                tradingsymbol: 'SWIGGY-EQ',
                timeframe: 'ONE_MINUTE',
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
            });
            await manager.saveRule({
                id: 'ipo-bse',
                enabled: true,
                tradingsymbol: '544280',
                timeframe: 'ONE_MINUTE',
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
            });
            const relRule = await manager.saveRule({
                id: 'stock-opt',
                enabled: true,
                timeframe: 'ONE_MINUTE',
                strikeSelection: { enabled: true, underlying: 'RELIANCE', optionType: 'CE', mode: 'ATM_OFFSET', moneyness: 'ATM' },
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
            });
            expect(relRule.tradingsymbol).toBe('RELIANCE26DEC1300CE');

            const tNow = createIstTimestamp('10:05');
            await manager.processCandleEvent({
                type: 'candle:tick', symbol: 'SWIGGY-EQ', interval: 'ONE_MINUTE', now: tNow,
                candle: { time: 600, open: 460, close: 465 }
            });
            await manager.processCandleEvent({
                type: 'candle:tick', symbol: '544280', interval: 'ONE_MINUTE', now: tNow,
                candle: { time: 600, open: 1840, close: 1850 }
            });
            await manager.processCandleEvent({
                type: 'candle:tick', symbol: 'RELIANCE26DEC1300CE', interval: 'ONE_MINUTE', now: tNow,
                candle: { time: 600, open: 25, close: 28 }
            });

            expect(paperBroker.orders).toHaveLength(3);
            expect(paperBroker.positions.map((p) => p.tradingsymbol).sort()).toEqual([
                '544280',
                'RELIANCE26DEC1300CE',
                'SWIGGY-EQ'
            ]);

            await manager.deleteRule('ipo-bse');
            expect(manager.getStatus().rules).toHaveLength(2);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('runs Automation and Risk Management simultaneously without double-exits and supports live SL sync & unhalt', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'algo-risk-sim-'));
        try {
            const paperBroker = new PaperBroker(100000);
            const primaryRouter = new BrokerRouter({ paperBroker });
            const liveRiskConfig = {
                sl_enabled: false,
                sl_points: 10,
                ctc_enabled: false,
                ctc_trigger_points: 10,
                pl_enabled: false,
                pl_trigger_amount: 500,
                pl_lock_amount: 250,
                ue_enabled: false,
                ue_max_loss: 5000,
                ue_max_profit: 0,
                csl_enabled: true,
                csl_max_count: 1
            };
            const settingsStore = { getSettings: () => ({ settings: { risk: liveRiskConfig } }) };
            const inst = { symbol: 'SBIN-EQ', token: '3045', exchange: 'NSE', lotSize: 1 };
            const inst2 = { symbol: 'INFY-EQ', token: '1594', exchange: 'NSE', lotSize: 1 };
            const instrumentService = {
                getBySymbol: (s) => (s === 'SBIN-EQ' ? inst : s === 'INFY-EQ' ? inst2 : null),
                getByExchangeToken: (_ex, tok) => (tok === '3045' ? inst : tok === '1594' ? inst2 : null)
            };
            const activeCandles = new Map([['SBIN-EQ:ONE_MINUTE', { time: 1000, open: 800, close: 805 }]]);
            const candleAggregator = {
                getHistory: () => [],
                getActiveCandle: (sym, tf) => activeCandles.get(`${sym}:${tf}`) || null
            };
            const riskService = new RiskManagementService({
                brokerRouter: primaryRouter,
                settingsStore,
                instrumentService
            });
            const ruleStore = new AlgoRuleStore(path.join(dir, 'rules.json'));
            const manager = new CentralSignalManager({
                accountManager: new MultiAccountManager({ store: { load: async () => [], save: async () => {} } }),
                primaryRouter,
                instrumentService,
                getLatestTicks: () => ({
                    'SBIN-EQ': { tick: { ltp: 805 } },
                    'INFY-EQ': { tick: { ltp: 1510 } }
                }),
                riskService,
                ruleStore,
                candleAggregator
            });
            await manager.init();

            await manager.saveRule({
                id: 'r-sbin',
                enabled: true,
                tradingsymbol: 'SBIN-EQ',
                timeframe: 'ONE_MINUTE',
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
            });
            await manager.saveRule({
                id: 'r-infy',
                enabled: true,
                tradingsymbol: 'INFY-EQ',
                timeframe: 'ONE_MINUTE',
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
            });

            const tActive = createIstTimestamp('10:10');
            // Enter BOTH positions simultaneously even though csl_max_count = 1 (0 SL hits so far)
            await manager.processCandleEvent({
                type: 'candle:tick', symbol: 'SBIN-EQ', interval: 'ONE_MINUTE', now: tActive,
                candle: { time: 1000, open: 800, close: 805 }
            });
            await manager.processCandleEvent({
                type: 'candle:tick', symbol: 'INFY-EQ', interval: 'ONE_MINUTE', now: tActive,
                candle: { time: 1000, open: 1500, close: 1510 }
            });
            expect(paperBroker.positions).toHaveLength(2);
            expect(riskService.positions.get('SBIN-EQ')?.stopLoss).toBeNull();

            // Enable Stop Loss live while positions are already open -> sync updates open positions immediately
            liveRiskConfig.sl_enabled = true;
            liveRiskConfig.sl_points = 10;
            riskService.syncOpenPositionsWithSettings();
            expect(riskService.positions.get('SBIN-EQ')?.stopLoss).toBe(795);

            // Simultaneous tick drops SBIN-EQ to 794 (hits SL = 795 AND red candle tick < 800 concurrently)
            await Promise.all([
                riskService.processTick('SBIN-EQ', 794),
                manager.processCandleEvent({
                    type: 'candle:tick', symbol: 'SBIN-EQ', interval: 'ONE_MINUTE', now: tActive,
                    candle: { time: 1000, open: 800, close: 794 }
                })
            ]);

            // Exactly 1 SELL exit order placed for SBIN-EQ (no duplicate short!)
            const sbinOrders = paperBroker.orders.filter((o) => o.tradingsymbol === 'SBIN-EQ');
            expect(sbinOrders).toHaveLength(2); // 1 BUY + 1 SELL
            expect(paperBroker.positions.find((p) => p.tradingsymbol === 'SBIN-EQ')).toBeUndefined();

            // csl_max_count = 1 -> Risk halted & rules locked
            expect(riskService.halted).toBe(true);
            expect(manager.ruleStates.get('r-sbin')).toBe('RISK_LOCKED');

            // Unlock risk halt under automation -> rules unlock immediately
            riskService.resetHalt();
            expect(riskService.halted).toBe(false);
            expect(manager.ruleStates.get('r-sbin')).toBe('WAITING_FOR_START_TIME');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('runs Call (CE) and Put (PE) simultaneously on their respective option candles (Green = entry, Red = exit)', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'algo-both-contract-'));
        try {
            const master = new InstrumentMasterService();
            master.symbols = [
                { symbol: 'NIFTY', token: '99926000', name: 'NIFTY', expiry: '', strike: null, lotSize: 1, instrumentType: 'AMXIDX', exchangeType: 1, exchange: 'NSE' },
                { symbol: 'NIFTY26DEC24500CE', token: '81001', name: 'NIFTY', expiry: '26DEC2026', strike: 24500, lotSize: 75, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' },
                { symbol: 'NIFTY26DEC24500PE', token: '81002', name: 'NIFTY', expiry: '26DEC2026', strike: 24500, lotSize: 75, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' }
            ];
            master.indexSymbols();

            const paperBroker = new PaperBroker(1000000);
            const primaryRouter = new BrokerRouter({ paperBroker });
            const optionChainService = {
                getOptionChain: async () => ({ spotPrice: 24505, atmStrike: 24500, rows: [] })
            };
            const ticks = {
                NIFTY: { tick: { ltp: 24505 } },
                NIFTY26DEC24500CE: { tick: { ltp: 155 } },
                NIFTY26DEC24500PE: { tick: { ltp: 148 } }
            };
            const subscribedTokens = [];
            const ruleStore = new AlgoRuleStore(path.join(dir, 'rules.json'));
            const manager = new CentralSignalManager({
                accountManager: new MultiAccountManager({ store: { load: async () => [], save: async () => {} } }),
                primaryRouter,
                instrumentService: master,
                optionChainService,
                getLatestTicks: () => ticks,
                subscribeSymbol: (inst) => { subscribedTokens.push(inst.symbol); },
                ruleStore
            });
            await manager.init();

            await manager.saveRule({
                id: 'dual-opt',
                enabled: true,
                lots: 1,
                signalSource: 'CONTRACT',
                timeframe: 'ONE_MINUTE',
                strikeSelection: {
                    enabled: true,
                    underlying: 'NIFTY',
                    optionType: 'BOTH',
                    mode: 'ATM_OFFSET',
                    moneyness: 'ATM'
                },
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
            });
            await new Promise((resolve) => setTimeout(resolve, 15));

            expect(subscribedTokens).toContain('NIFTY26DEC24500CE');
            expect(subscribedTokens).toContain('NIFTY26DEC24500PE');

            const t1 = createIstTimestamp('10:01');
            // 1) Green candle on Call -> enters CE; Red candle on Put -> PE does not enter
            await manager.processCandleEvent({
                type: 'candle:tick', symbol: 'NIFTY26DEC24500CE', interval: 'ONE_MINUTE', now: t1,
                candle: { time: 1000, open: 150, close: 155 }
            });
            await manager.processCandleEvent({
                type: 'candle:tick', symbol: 'NIFTY26DEC24500PE', interval: 'ONE_MINUTE', now: t1,
                candle: { time: 1000, open: 152, close: 148 }
            });
            expect(paperBroker.positions.map((p) => p.tradingsymbol)).toEqual(['NIFTY26DEC24500CE']);
            expect(manager.getStatus().ruleStates['dual-opt:CE']).toBe('IN_POSITION');
            expect(manager.getStatus().ruleStates['dual-opt:PE']).toBe('SCANNING_GREEN_ENTRY');

            // 2) Next minute: Red candle on Call -> exits CE; Green candle on Put -> enters PE
            const t2 = createIstTimestamp('10:02');
            ticks.NIFTY26DEC24500CE.tick.ltp = 146;
            ticks.NIFTY26DEC24500PE.tick.ltp = 160;
            await manager.processCandleEvent({
                type: 'candle:tick', symbol: 'NIFTY26DEC24500CE', interval: 'ONE_MINUTE', now: t2,
                candle: { time: 1060, open: 155, close: 146 }
            });
            await manager.processCandleEvent({
                type: 'candle:tick', symbol: 'NIFTY26DEC24500PE', interval: 'ONE_MINUTE', now: t2,
                candle: { time: 1060, open: 148, close: 160 }
            });
            expect(paperBroker.positions.map((p) => p.tradingsymbol)).toEqual(['NIFTY26DEC24500PE']);
            expect(manager.getStatus().ruleStates['dual-opt:CE']).toBe('SCANNING_GREEN_ENTRY');
            expect(manager.getStatus().ruleStates['dual-opt:PE']).toBe('IN_POSITION');

            // 3) Next minute: Green candle on Call while Put also stays Green -> BOTH CE and PE open simultaneously
            const t3 = createIstTimestamp('10:03');
            ticks.NIFTY26DEC24500CE.tick.ltp = 152;
            ticks.NIFTY26DEC24500PE.tick.ltp = 164;
            await manager.processCandleEvent({
                type: 'candle:tick', symbol: 'NIFTY26DEC24500CE', interval: 'ONE_MINUTE', now: t3,
                candle: { time: 1120, open: 146, close: 152 }
            });
            await manager.processCandleEvent({
                type: 'candle:tick', symbol: 'NIFTY26DEC24500PE', interval: 'ONE_MINUTE', now: t3,
                candle: { time: 1120, open: 160, close: 164 }
            });
            expect(paperBroker.positions.map((p) => p.tradingsymbol).sort()).toEqual([
                'NIFTY26DEC24500CE',
                'NIFTY26DEC24500PE'
            ]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('flips between Call (CE) and Put (PE) on Spot candle when optionType is BOTH and signalSource is SPOT', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'algo-both-spot-'));
        try {
            const master = new InstrumentMasterService();
            master.symbols = [
                { symbol: 'NIFTY', token: '99926000', name: 'NIFTY', expiry: '', strike: null, lotSize: 1, instrumentType: 'AMXIDX', exchangeType: 1, exchange: 'NSE' },
                { symbol: 'NIFTY26DEC24500CE', token: '81001', name: 'NIFTY', expiry: '26DEC2026', strike: 24500, lotSize: 75, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' },
                { symbol: 'NIFTY26DEC24500PE', token: '81002', name: 'NIFTY', expiry: '26DEC2026', strike: 24500, lotSize: 75, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' }
            ];
            master.indexSymbols();

            const paperBroker = new PaperBroker(1000000);
            const primaryRouter = new BrokerRouter({ paperBroker });
            const optionChainService = {
                getOptionChain: async () => ({ spotPrice: 24505, atmStrike: 24500, rows: [] })
            };
            const ticks = {
                NIFTY: { tick: { ltp: 24510 } },
                NIFTY26DEC24500CE: { tick: { ltp: 160 } },
                NIFTY26DEC24500PE: { tick: { ltp: 140 } }
            };
            const ruleStore = new AlgoRuleStore(path.join(dir, 'rules.json'));
            const manager = new CentralSignalManager({
                accountManager: new MultiAccountManager({ store: { load: async () => [], save: async () => {} } }),
                primaryRouter,
                instrumentService: master,
                optionChainService,
                getLatestTicks: () => ticks,
                ruleStore
            });
            await manager.init();

            await manager.saveRule({
                id: 'spot-dual',
                enabled: true,
                lots: 1,
                signalSource: 'SPOT',
                timeframe: 'ONE_MINUTE',
                strikeSelection: {
                    enabled: true,
                    underlying: 'NIFTY',
                    optionType: 'BOTH',
                    mode: 'ATM_OFFSET',
                    moneyness: 'ATM'
                },
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
            });

            // 1) Spot Green candle -> enters CE
            await manager.processCandleEvent({
                type: 'candle:tick', symbol: 'NIFTY', interval: 'ONE_MINUTE', now: createIstTimestamp('10:05'),
                candle: { time: 2000, open: 24500, close: 24515 }
            });
            expect(paperBroker.positions.map((p) => p.tradingsymbol)).toEqual(['NIFTY26DEC24500CE']);

            // 2) Next Spot Red candle -> exits CE and enters PE
            await manager.processCandleEvent({
                type: 'candle:tick', symbol: 'NIFTY', interval: 'ONE_MINUTE', now: createIstTimestamp('10:06'),
                candle: { time: 2060, open: 24515, close: 24490 }
            });
            expect(paperBroker.positions.map((p) => p.tradingsymbol)).toEqual(['NIFTY26DEC24500PE']);

            // 3) Next Spot Green candle -> exits PE and enters CE
            await manager.processCandleEvent({
                type: 'candle:tick', symbol: 'NIFTY', interval: 'ONE_MINUTE', now: createIstTimestamp('10:07'),
                candle: { time: 2120, open: 24490, close: 24520 }
            });
            expect(paperBroker.positions.map((p) => p.tradingsymbol)).toEqual(['NIFTY26DEC24500CE']);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
