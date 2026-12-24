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

// These tests cover start-time entry / risk-only exit; candle rules set their own modes.
const START_TIME_MODES = { entryTrigger: { mode: 'IMMEDIATE' }, exitTrigger: { mode: 'RISK_ONLY' } };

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
            const saved = await manager.saveRule({ ...START_TIME_MODES,
                id: 'default',
                enabled: true,
                tradingsymbol: 'SBIN-EQ',
                timeframe: 'ONE_MINUTE',
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
            });
            expect(saved.symboltoken).toBe('3045');
            expect(subscribeSymbol).toHaveBeenCalledTimes(1);

            // The clock enters with a MARKET BUY fill in PaperBroker.
            await manager.refreshScheduleStates(new Date(createIstTimestamp('10:00')));
            expect(paperBroker.orders).toHaveLength(1);
            expect(paperBroker.orders[0].status).toBe('complete');
            expect(paperBroker.positions).toHaveLength(1);
            // Position quantity defaults to 1 broker lot (lotSize = 1 -> 1 unit), not doubled
            expect(riskService.positions.get('SBIN-EQ')?.quantity).toBe(1);

            // A second clock tick while in position does not add to it.
            await manager.refreshScheduleStates(new Date(createIstTimestamp('10:01')));
            expect(paperBroker.orders).toHaveLength(1);

            // An algo exit closes it once, and the risk book is cleared too.
            await manager.dispatchAlgoExit(manager.ruleStore.rules[0], 'MANUAL_RISK_EXIT');
            expect(paperBroker.orders).toHaveLength(2);
            expect(paperBroker.positions).toHaveLength(0);
            expect(riskService.positions.has('SBIN-EQ')).toBe(false);
        } finally {
            await new Promise((r) => setTimeout(r, 20));
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
    });

    it('enforces IST schedule windows, LIMIT live orders and square-off without duplicate risk exits', async () => {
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

            const ticks = { 'SBIN-EQ': { tick: { ltp: 810 } } };
            const manager = new CentralSignalManager({
                accountManager, primaryRouter, instrumentService, getLatestTicks: () => ticks, riskService, ruleStore
            });
            await manager.init();
            await manager.saveRule({ ...START_TIME_MODES,
                id: 'close-rule', enabled: true, tradingsymbol: 'SBIN-EQ', timeframe: 'ONE_MINUTE',
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
            });

            // After noNewEntryAfter (14:50): must stay NO_NEW_ENTRIES and never enter
            await manager.refreshScheduleStates(new Date(createIstTimestamp('14:50')));
            expect(placed).toHaveLength(0);
            expect(manager.ruleStates.get('close-rule')).toBe('NO_NEW_ENTRIES');

            // Before startTime (09:16): stays WAITING_FOR_START_TIME
            await manager.refreshScheduleStates(new Date(createIstTimestamp('09:16')));
            expect(placed).toHaveLength(0);
            expect(manager.ruleStates.get('close-rule')).toBe('WAITING_FOR_START_TIME');

            // Start time: LIVE LIMIT entry at the live price
            await manager.refreshScheduleStates(new Date(createIstTimestamp('10:00')));
            expect(placed).toHaveLength(1);
            expect(placed[0].ordertype).toBe('LIMIT');
            // Marketable LIMIT: 1% through the market so it fills at once (best price still applies).
            expect(placed[0].price).toBe('818.1');
            expect(manager.ruleStates.get('close-rule')).toBe('IN_POSITION');

            // At squareOffTime (15:15): exits with positive LIMIT price and transitions to SQUARED_OFF
            ticks['SBIN-EQ'].tick.ltp = 815;
            await manager.refreshScheduleStates(new Date(createIstTimestamp('15:15')));
            expect(placed).toHaveLength(2);
            expect(placed[1].transactiontype).toBe('SELL');
            expect(placed[1].ordertype).toBe('LIMIT');
            expect(placed[1].price).toBe('806.85');
            expect(manager.ruleStates.get('close-rule')).toBe('SQUARED_OFF');

            // Risk force exit event must NOT place a second duplicate exit order
            await manager.handleRiskForceExit({ symbol: 'SBIN-EQ', reason: 'SL_HIT' });
            expect(placed).toHaveLength(2);
        } finally {
            await new Promise((r) => setTimeout(r, 20));
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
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
            const ticks = { NIFTY26DEC25000CE: { tick: { ltp: 210 } } };
            const manager = new CentralSignalManager({
                accountManager: new MultiAccountManager({ store: { load: async () => [], save: async () => {} } }),
                primaryRouter,
                instrumentService,
                getLatestTicks: () => ticks,
                riskService,
                ruleStore
            });
            await manager.init();

            // Default 1 lot -> 75 units (even > 50)
            await manager.saveRule({ ...START_TIME_MODES,
                id: 'lot-rule', enabled: true, tradingsymbol: 'NIFTY26DEC25000CE', timeframe: 'ONE_MINUTE',
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
            });
            await manager.refreshScheduleStates(new Date(createIstTimestamp('10:30')));
            expect(paperBroker.orders[0].quantity).toBe(75);

            // Exit, increase lots to 100 (= 7,500 units @ ₹1000 = ₹75,00,000) -> no upper bound
            await manager.dispatchAlgoExit(manager.ruleStore.rules[0], 'MANUAL_RISK_EXIT');
            await manager.saveRule({ ...START_TIME_MODES,
                id: 'lot-rule', enabled: true, lots: 100, tradingsymbol: 'NIFTY26DEC25000CE', timeframe: 'ONE_MINUTE',
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
            });
            ticks.NIFTY26DEC25000CE.tick.ltp = 1010;
            manager.lastExitAt.set('lot-rule', 0);
            await manager.refreshScheduleStates(new Date(createIstTimestamp('10:32')));
            expect(paperBroker.orders[0].quantity).toBe(7500);
        } finally {
            await new Promise((r) => setTimeout(r, 20));
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
    });

    it('resolves ITM1-5 / OTM1-5 and Delta strikes for CE & PE and trades the resolved contract on the clock', async () => {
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

            // At the start time the rule buys the Delta-resolved CE and holds it; square-off sells it.
            await manager.saveRule({ ...START_TIME_MODES,
                id: 'delta-rule',
                enabled: true,
                lots: 1,
                timeframe: 'FIVE_MINUTE',
                strikeSelection: { enabled: true, underlying: 'NIFTY', optionType: 'CE', mode: 'DELTA', targetDelta: 0.3 },
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
            });

            await manager.refreshScheduleStates(new Date(createIstTimestamp('10:15')));
            expect(paperBroker.orders).toHaveLength(1);
            expect(paperBroker.orders[0].tradingsymbol).toBe('NIFTY26DEC24700CE');
            expect(paperBroker.orders[0].transactiontype).toBe('BUY');

            // Spot candles of any colour do not close it.
            await manager.processCandleEvent({
                type: 'candle:final', symbol: 'Nifty 50', interval: 'FIVE_MINUTE',
                now: createIstTimestamp('10:20'), candle: { time: 1200, open: 24555, close: 24540 }
            });
            expect(paperBroker.orders).toHaveLength(1);

            await manager.refreshScheduleStates(new Date(createIstTimestamp('15:15')));
            expect(paperBroker.orders).toHaveLength(2);
            expect(paperBroker.orders[0].tradingsymbol).toBe('NIFTY26DEC24700CE');
            expect(paperBroker.orders[0].transactiontype).toBe('SELL');
        } finally {
            await new Promise((r) => setTimeout(r, 20));
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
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

            await manager.saveRule({ ...START_TIME_MODES,
                id: 'ipo-nse',
                enabled: true,
                tradingsymbol: 'SWIGGY-EQ',
                timeframe: 'ONE_MINUTE',
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
            });
            await manager.saveRule({ ...START_TIME_MODES,
                id: 'ipo-bse',
                enabled: true,
                tradingsymbol: '544280',
                timeframe: 'ONE_MINUTE',
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
            });
            const relRule = await manager.saveRule({ ...START_TIME_MODES,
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

            // Deleting a rule while its position is open must be blocked (409)
            await expect(manager.deleteRule('ipo-bse')).rejects.toThrow(/Cannot delete Algo 1 rule/i);

            // Exit the ipo-bse position first, then rule deletion succeeds cleanly
            await manager.dispatchAlgoExit(
                manager.ruleStore.rules.find((r) => r.id === 'ipo-bse'),
                'ALGO_EXIT_TRIGGER',
                null,
                { time: 660, close: 1845 },
                { legKey: 'ipo-bse' }
            );
            await manager.deleteRule('ipo-bse');
            expect(manager.getStatus().rules).toHaveLength(2);
        } finally {
            await new Promise((r) => setTimeout(r, 20));
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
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

            await manager.saveRule({ ...START_TIME_MODES,
                id: 'r-sbin',
                enabled: true,
                tradingsymbol: 'SBIN-EQ',
                timeframe: 'ONE_MINUTE',
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
            });
            await manager.saveRule({ ...START_TIME_MODES,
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
            await new Promise((r) => setTimeout(r, 20));
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
    });

    it('runs Call (CE) and Put (PE) together from the start time; candles never move them, risk closes each leg on its own', async () => {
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
            const settingsStore = { getSettings: () => ({ settings: { risk: { sl_enabled: true, sl_points: 10 } } }) };
            const riskService = new RiskManagementService({ brokerRouter: primaryRouter, settingsStore, instrumentService: master });
            const subscribedTokens = [];
            const ruleStore = new AlgoRuleStore(path.join(dir, 'rules.json'));
            const manager = new CentralSignalManager({
                accountManager: new MultiAccountManager({ store: { load: async () => [], save: async () => {} } }),
                primaryRouter,
                instrumentService: master,
                optionChainService,
                getLatestTicks: () => ticks,
                riskService,
                subscribeSymbol: (inst) => { subscribedTokens.push(inst.symbol); },
                ruleStore
            });
            await manager.init();

            await manager.saveRule({ ...START_TIME_MODES,
                id: 'dual-opt',
                enabled: true,
                lots: 1,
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

            // 1) Start time: both legs bought together.
            await manager.refreshScheduleStates(new Date(createIstTimestamp('09:20')));
            expect(paperBroker.positions.map((p) => p.tradingsymbol).sort()).toEqual([
                'NIFTY26DEC24500CE',
                'NIFTY26DEC24500PE'
            ]);
            expect(manager.getStatus().ruleStates['dual-opt:CE']).toBe('IN_POSITION');
            expect(manager.getStatus().ruleStates['dual-opt:PE']).toBe('IN_POSITION');

            // 2) Red candles on either leg do nothing.
            for (const symbol of ['NIFTY26DEC24500CE', 'NIFTY26DEC24500PE']) {
                await manager.processCandleEvent({
                    type: 'candle:final', symbol, interval: 'ONE_MINUTE', now: createIstTimestamp('10:02'),
                    candle: { time: 1060, open: 160, close: 140 }
                });
            }
            expect(paperBroker.orders).toHaveLength(2);

            // 3) SL on CE closes only CE; PE keeps running.
            await riskService.processTick('NIFTY26DEC24500CE', 144);
            await new Promise((resolve) => setTimeout(resolve, 5));
            expect(paperBroker.positions.filter((p) => Number(p.netqty) !== 0).map((p) => p.tradingsymbol)).toEqual(['NIFTY26DEC24500PE']);
            expect(manager.getStatus().ruleStates['dual-opt:CE']).toBe('SCANNING_GREEN_ENTRY');
            expect(manager.getStatus().ruleStates['dual-opt:PE']).toBe('IN_POSITION');
        } finally {
            await new Promise((r) => setTimeout(r, 20));
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
    });

    it('records Initial (ENTRY) and Final (EXIT) trades with candleTime, broadcasts them on algo:status, and persists across restarts', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'algo-tradelog-'));
        try {
            const master = new InstrumentMasterService();
            master.symbols = [
                { symbol: 'NIFTY', token: '99926000', name: 'NIFTY', expiry: '', strike: null, lotSize: 1, instrumentType: 'AMXIDX', exchangeType: 1, exchange: 'NSE' },
                { symbol: 'NIFTY26DEC24500CE', token: '81001', name: 'NIFTY', expiry: '26DEC2026', strike: 24500, lotSize: 75, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' }
            ];
            master.indexSymbols();

            const paperBroker = new PaperBroker(500000);
            const primaryRouter = new BrokerRouter({ paperBroker });
            const ticks = {
                NIFTY: { tick: { ltp: 24505 } },
                NIFTY26DEC24500CE: { tick: { ltp: 152 } }
            };
            const ruleStore = new AlgoRuleStore(path.join(dir, 'rules.json'));
            const manager = new CentralSignalManager({
                accountManager: new MultiAccountManager({ store: { load: async () => [], save: async () => {} } }),
                primaryRouter,
                instrumentService: master,
                getLatestTicks: () => ticks,
                ruleStore
            });
            const broadcasts = [];
            manager.on('algo:status', (evt) => broadcasts.push(evt));
            await manager.init();

            await manager.saveRule({
                id: 'ce-chart',
                enabled: true,
                lots: 1,
                signalSource: 'CONTRACT',
                timeframe: 'ONE_MINUTE',
                strikeSelection: {
                    enabled: true,
                    underlying: 'NIFTY',
                    optionType: 'CE',
                    mode: 'EXACT_STRIKE',
                    strikePrice: 24500
                },
                entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0 },
                exitTrigger: { mode: 'CANDLE_RED_TICK_START', tickBufferPoints: 0 },
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
            });

            await manager.processCandleEvent({
                type: 'candle:tick',
                symbol: 'NIFTY26DEC24500CE',
                interval: 'ONE_MINUTE',
                now: createIstTimestamp('10:01'),
                candle: { time: 3000, open: 148, close: 152 }
            });

            ticks.NIFTY26DEC24500CE.tick.ltp = 165;
            await manager.processCandleEvent({
                type: 'candle:tick',
                symbol: 'NIFTY26DEC24500CE',
                interval: 'ONE_MINUTE',
                now: createIstTimestamp('10:02'),
                candle: { time: 3060, open: 170, close: 165 }
            });
            await manager.tradeLogWriteQueue;

            const lastBroadcast = broadcasts[broadcasts.length - 1];
            expect(lastBroadcast.tradeLog).toHaveLength(2);
            expect(lastBroadcast.tradeLog[0]).toMatchObject({
                ruleId: 'ce-chart',
                symbol: 'NIFTY26DEC24500CE',
                side: 'BUY',
                price: 152,
                reason: 'ENTRY',
                candleTime: 3000
            });
            expect(lastBroadcast.tradeLog[1]).toMatchObject({
                ruleId: 'ce-chart',
                symbol: 'NIFTY26DEC24500CE',
                side: 'SELL',
                price: 165,
                reason: 'ALGO_EXIT_TRIGGER',
                candleTime: 3060
            });

            // Restart a fresh manager on the same trading day -> Initial & Final marks persist
            const restarted = new CentralSignalManager({
                accountManager: new MultiAccountManager({ store: { load: async () => [], save: async () => {} } }),
                primaryRouter,
                instrumentService: master,
                getLatestTicks: () => ticks,
                ruleStore: new AlgoRuleStore(path.join(dir, 'rules.json'))
            });
            restarted.dayKey = manager.dayKey;
            await restarted.init();
            expect(restarted.getStatus().tradeLog).toHaveLength(2);
        } finally {
            await new Promise((r) => setTimeout(r, 20));
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
    });
});
