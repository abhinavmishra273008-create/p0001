import { describe, expect, it } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { CentralSignalManager } from '../src/accounts/signalManager.js';
import { AlgoRuleStore } from '../src/accounts/algoRuleStore.js';
import { MultiAccountManager } from '../src/accounts/multiAccountManager.js';
import { PaperBroker } from '../src/broker/paperBroker.js';
import { BrokerRouter } from '../src/broker/brokerAdapter.js';
import { RiskManagementService } from '../src/services/riskManagementService.js';
import { InstrumentMasterService } from '../src/services/instrumentMasterService.js';
import { paperHoldingsFrom } from '../src/services/paperSnapshot.js';

function ist(hhmm) {
    const [hh, mm] = hhmm.split(':').map(Number);
    return new Date(Date.UTC(2026, 11, 7, 0, 0, 0) + (hh * 60 + mm - 330) * 60_000);
}

const SCHEDULE = { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' };
const flush = () => new Promise((resolve) => setTimeout(resolve, 5));

function makeMaster(symbols) {
    const master = new InstrumentMasterService();
    master.symbols = symbols;
    master.indexSymbols();
    return master;
}

function harness(dir, { symbols, ticks, risk = {} }) {
    const master = makeMaster(symbols);
    const paperBroker = new PaperBroker(10_000_000);
    const primaryRouter = new BrokerRouter({ paperBroker });
    const riskConfig = { sl_enabled: false, ...risk };
    const settingsStore = { getSettings: () => ({ settings: { risk: riskConfig } }) };
    const riskService = new RiskManagementService({ brokerRouter: primaryRouter, settingsStore, instrumentService: master });
    const subscribed = [];
    const manager = new CentralSignalManager({
        accountManager: new MultiAccountManager({ store: { load: async () => [], save: async () => {} } }),
        primaryRouter,
        instrumentService: master,
        optionChainService: { getOptionChain: async () => null },
        getLatestTicks: () => ticks,
        riskService,
        subscribeSymbol: (inst) => { subscribed.push(inst); },
        ruleStore: new AlgoRuleStore(path.join(dir, 'rules.json'))
    });
    return { manager, paperBroker, riskService, riskConfig, subscribed, master };
}

const RELIANCE = { symbol: 'RELIANCE-EQ', token: '2885', name: 'RELIANCE', expiry: '', strike: null, lotSize: 1, instrumentType: '', exchangeType: 1, exchange: 'NSE' };

describe('time-independent automation (enter at start, exit by risk or time)', () => {
    it('enters at start time, ignores red candles, exits on stop loss, re-enters after the delay and stops at the daily limit', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'auto-life-'));
        try {
            const ticks = { 'RELIANCE-EQ': { tick: { ltp: 1300 } } };
            const { manager, paperBroker, riskService } = harness(dir, { symbols: [RELIANCE], ticks, risk: { sl_enabled: true, sl_points: 10 } });
            await manager.init();
            await manager.saveRule({ id: 'rel', enabled: true, tradingsymbol: 'RELIANCE-EQ', maxEntriesPerDay: 2, reentryDelaySec: 30, schedule: SCHEDULE });

            await manager.refreshScheduleStates(ist('09:10'));
            expect(paperBroker.orders).toHaveLength(0);
            expect(manager.ruleStates.get('rel')).toBe('WAITING_FOR_START_TIME');

            await manager.refreshScheduleStates(ist('09:21'));
            expect(paperBroker.orders).toHaveLength(1);
            expect(paperBroker.orders[0].transactiontype).toBe('BUY');
            expect(manager.ruleStates.get('rel')).toBe('IN_POSITION');

            // Red candles on any timeframe do not close the trade.
            for (const interval of ['ONE_MINUTE', 'TWO_MINUTE', 'FIVE_MINUTE']) {
                await manager.processCandleEvent({ type: 'candle:final', symbol: 'RELIANCE-EQ', interval, now: ist('09:40'), candle: { time: 600, open: 1305, close: 1295 } });
            }
            expect(paperBroker.orders).toHaveLength(1);

            // Stop loss (entry 1300 - 10) closes it.
            await riskService.processTick('RELIANCE-EQ', 1289);
            await flush();
            expect(paperBroker.positions).toHaveLength(0);
            expect(manager.ruleStates.get('rel')).toBe('SCANNING_GREEN_ENTRY');

            // Inside the re-entry delay: no new trade.
            await manager.refreshScheduleStates(ist('10:00'));
            expect(paperBroker.orders).toHaveLength(2);

            manager.lastExitAt.set('rel', Date.now() - 31_000);
            await manager.refreshScheduleStates(ist('10:01'));
            expect(paperBroker.orders).toHaveLength(3);
            expect(manager.ruleStates.get('rel')).toBe('IN_POSITION');

            await riskService.processTick('RELIANCE-EQ', 1280);
            await flush();
            expect(manager.ruleStates.get('rel')).toBe('MAX_TRADES_DONE');
            manager.lastExitAt.set('rel', Date.now() - 60_000);
            await manager.refreshScheduleStates(ist('10:30'));
            expect(paperBroker.orders).toHaveLength(4);

            // Every entry and exit is logged for the chart markers, with the exit reason.
            const log = manager.getStatus().tradeLog.filter((t) => t.ruleId === 'rel');
            expect(log.map((t) => [t.side, t.reason])).toEqual([
                ['BUY', 'ENTRY'], ['SELL', 'SL_HIT'], ['BUY', 'ENTRY'], ['SELL', 'SL_HIT']
            ]);
            expect(log[0]).toMatchObject({ symbol: 'RELIANCE-EQ', price: 1300 });
            expect(log[1].price).toBeGreaterThan(0);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('squares off at the time limit from the clock, even with no ticks and while risk is halted', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'auto-sqoff-'));
        try {
            const ticks = { 'RELIANCE-EQ': { tick: { ltp: 1300 } } };
            const { manager, paperBroker, riskService } = harness(dir, { symbols: [RELIANCE], ticks });
            await manager.init();
            await manager.saveRule({ id: 'rel', enabled: true, tradingsymbol: 'RELIANCE-EQ', schedule: SCHEDULE });
            await manager.refreshScheduleStates(ist('09:25'));
            expect(manager.ruleStates.get('rel')).toBe('IN_POSITION');

            // A halt locks new entries but must not orphan the open position.
            riskService.halted = true;
            riskService.haltReason = 'CONSECUTIVE_SL_LIMIT';
            riskService.emit('risk:locked', { reason: 'CONSECUTIVE_SL_LIMIT' });
            expect(manager.ruleStates.get('rel')).toBe('IN_POSITION');

            await manager.refreshScheduleStates(ist('15:16'));
            expect(paperBroker.orders).toHaveLength(2);
            expect(paperBroker.orders[0].transactiontype).toBe('SELL');
            expect(paperBroker.positions).toHaveLength(0);
            expect(manager.ruleStates.get('rel')).toBe('SQUARED_OFF');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('never lets the timeframe, chart type or candle modes affect trading', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'auto-no-timeframe-'));
        try {
            const ticks = { 'RELIANCE-EQ': { tick: { ltp: 1300 } } };
            const { manager, paperBroker } = harness(dir, { symbols: [RELIANCE], ticks });
            await manager.init();
            // A client asking for candle/indicator trading gets start-time entry / risk-only exit.
            const saved = await manager.saveRule({
                id: 'rel', enabled: true, tradingsymbol: 'RELIANCE-EQ', timeframe: 'FIVE_MINUTE', chartType: 'heikin',
                signalSource: 'SPOT', schedule: SCHEDULE,
                entryTrigger: { mode: 'CANDLE_GREEN_CLOSE' }, exitTrigger: { mode: 'INDICATOR' }
            });
            expect(saved.entryTrigger.mode).toBe('IMMEDIATE');
            expect(saved.exitTrigger.mode).toBe('RISK_ONLY');
            expect(saved.signalSource).toBe('CONTRACT');
            // Timeframe and chart type are kept for the chart only.
            expect(saved.timeframe).toBe('FIVE_MINUTE');
            expect(saved.chartType).toBe('heikin');

            // Green candles before the start time do not enter.
            for (const interval of ['ONE_MINUTE', 'FIVE_MINUTE', 'FIFTEEN_MINUTE']) {
                await manager.processCandleEvent({ type: 'candle:final', symbol: 'RELIANCE-EQ', interval, now: ist('09:10'), candle: { time: 100, open: 1290, close: 1310 } });
            }
            expect(paperBroker.orders).toHaveLength(0);

            // The clock enters at the start time with no candle at all.
            await manager.refreshScheduleStates(ist('09:20'));
            expect(paperBroker.orders).toHaveLength(1);

            // Red candles on any timeframe never exit; only risk or square-off does.
            for (const interval of ['ONE_MINUTE', 'FIVE_MINUTE', 'FIFTEEN_MINUTE']) {
                await manager.processCandleEvent({ type: 'candle:final', symbol: 'RELIANCE-EQ', interval, now: ist('09:40'), candle: { time: 900, open: 1300, close: 1250 } });
            }
            expect(paperBroker.orders).toHaveLength(1);
            expect(manager.ruleStates.get('rel')).toBe('IN_POSITION');

            await manager.refreshScheduleStates(ist('15:15'));
            expect(paperBroker.orders).toHaveLength(2);
            expect(manager.ruleStates.get('rel')).toBe('SQUARED_OFF');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('automation master switch', () => {
    it('master OFF pauses every rule without rewriting their own switches; ON resumes them', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'auto-master-'));
        try {
            const INFY = { symbol: 'INFY-EQ', token: '1594', name: 'INFY', expiry: '', strike: null, lotSize: 1, instrumentType: '', exchangeType: 1, exchange: 'NSE' };
            const ticks = { 'RELIANCE-EQ': { tick: { ltp: 1300 } }, 'INFY-EQ': { tick: { ltp: 1500 } } };
            const { manager, paperBroker } = harness(dir, { symbols: [RELIANCE, INFY], ticks });
            await manager.init();
            await manager.saveRule({ id: 'rel', enabled: true, tradingsymbol: 'RELIANCE-EQ', schedule: SCHEDULE });
            await manager.saveRule({ id: 'infy', enabled: false, tradingsymbol: 'INFY-EQ', schedule: SCHEDULE });

            const off = await manager.setMasterEnabled(false);
            expect(off.masterEnabled).toBe(false);
            expect(off.rules.find((r) => r.id === 'rel').enabled).toBe(true);
            expect(off.ruleStates.rel).toBe('DISABLED');
            await manager.refreshScheduleStates(ist('10:00'));
            expect(paperBroker.orders).toHaveLength(0);

            const on = await manager.setMasterEnabled(true);
            expect(on.masterEnabled).toBe(true);
            // Only the rule that was switched on runs; INFY stays off.
            expect(on.rules.find((r) => r.id === 'infy').enabled).toBe(false);
            await manager.refreshScheduleStates(ist('10:00'));
            expect(paperBroker.orders.map((o) => o.tradingsymbol)).toEqual(['RELIANCE-EQ']);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('master ON with every rule switched off switches the configured rules on', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'auto-master-on-'));
        try {
            const ticks = { 'RELIANCE-EQ': { tick: { ltp: 1300 } } };
            const { manager } = harness(dir, { symbols: [RELIANCE], ticks });
            await manager.init();
            await manager.saveRule({ id: 'rel', enabled: false, tradingsymbol: 'RELIANCE-EQ', schedule: SCHEDULE });
            await manager.setMasterEnabled(false);
            const status = await manager.setMasterEnabled(true);
            expect(status.rules[0].enabled).toBe(true);
            expect(status.activeRuleCount).toBe(1);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('any underlying, not only NIFTY', () => {
    it('subscribes the spot and both legs of a BANKNIFTY CE+PE rule and enters both from the clock', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'auto-bnf-'));
        try {
            const symbols = [
                { symbol: 'Nifty Bank', token: '99926009', name: 'BANKNIFTY', expiry: '', strike: null, lotSize: 1, instrumentType: 'AMXIDX', exchangeType: 1, exchange: 'NSE' },
                { symbol: 'BANKNIFTY30DEC2652000CE', token: '61001', name: 'BANKNIFTY', expiry: '30DEC2026', strike: 52000, lotSize: 30, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' },
                { symbol: 'BANKNIFTY30DEC2652000PE', token: '61002', name: 'BANKNIFTY', expiry: '30DEC2026', strike: 52000, lotSize: 30, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' }
            ];
            const ticks = {
                'Nifty Bank': { tick: { ltp: 52010 } },
                BANKNIFTY30DEC2652000CE: { tick: { ltp: 310 } },
                BANKNIFTY30DEC2652000PE: { tick: { ltp: 295 } }
            };
            const { manager, paperBroker, subscribed } = harness(dir, { symbols, ticks });
            await manager.init();
            await manager.saveRule({
                id: 'bnf', enabled: true, lots: 1, schedule: SCHEDULE,
                strikeSelection: { enabled: true, underlying: 'BANKNIFTY', optionType: 'BOTH', mode: 'ATM_OFFSET', moneyness: 'ATM' }
            });
            await flush();

            const required = manager.getRequiredInstruments().map((i) => i.symbol);
            expect(required).toEqual(expect.arrayContaining(['Nifty Bank', 'BANKNIFTY30DEC2652000CE', 'BANKNIFTY30DEC2652000PE']));
            expect(subscribed.map((i) => i.symbol)).toContain('Nifty Bank');

            await manager.refreshScheduleStates(ist('09:21'));
            expect(paperBroker.positions.map((p) => p.tradingsymbol).sort()).toEqual([
                'BANKNIFTY30DEC2652000CE',
                'BANKNIFTY30DEC2652000PE'
            ]);
            expect(paperBroker.positions[0].quantity).toBe(30);
            // Paper positions carry display fields for the positions table.
            expect(paperBroker.positions[0].strikePrice).toBe(52000);
            expect(paperBroker.positions[0].expiryDate).toBe('30DEC2026');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('rule store migration', () => {
    it('moves saved candle rules (v1 and v2 files) to start-time entry and risk-only exit and keeps the master on', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'auto-migrate-'));
        try {
            const file = path.join(dir, 'rules.json');
            writeFileSync(file, JSON.stringify({
                version: 1,
                rules: [{ id: 'old', enabled: true, tradingsymbol: 'SBIN-EQ', entryTrigger: { mode: 'CANDLE_GREEN_TICK' }, exitTrigger: { mode: 'CANDLE_RED_TICK_START' } }]
            }));
            const store = new AlgoRuleStore(file);
            const [rule] = await store.load();
            expect(rule.entryTrigger.mode).toBe('IMMEDIATE');
            expect(rule.exitTrigger.mode).toBe('RISK_ONLY');
            expect(store.masterEnabled).toBe(true);

            const file2 = path.join(dir, 'rules-v2.json');
            writeFileSync(file2, JSON.stringify({
                version: 2,
                masterEnabled: true,
                rules: [{ id: 'v2', enabled: true, tradingsymbol: 'SBIN-EQ', signalSource: 'SPOT', entryTrigger: { mode: 'INDICATOR' }, exitTrigger: { mode: 'CANDLE_RED_CLOSE' } }]
            }));
            const [rule2] = await new AlgoRuleStore(file2).load();
            expect(rule2.entryTrigger.mode).toBe('IMMEDIATE');
            expect(rule2.exitTrigger.mode).toBe('RISK_ONLY');
            expect(rule2.signalSource).toBe('CONTRACT');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('paper broker positions', () => {
    it('keeps the average price when adding to and partly closing a position', async () => {
        const broker = new PaperBroker(1_000_000);
        await broker.placeOrder({ tradingsymbol: 'SBIN-EQ', transactiontype: 'BUY', ordertype: 'MARKET', quantity: 10, price: 100 });
        await broker.placeOrder({ tradingsymbol: 'SBIN-EQ', transactiontype: 'BUY', ordertype: 'MARKET', quantity: 10, price: 110 });
        expect(broker.positions[0].buyavgprice).toBe(105);
        await broker.placeOrder({ tradingsymbol: 'SBIN-EQ', transactiontype: 'SELL', ordertype: 'MARKET', quantity: 5, price: 120 });
        expect(broker.positions[0].buyavgprice).toBe(105);
        expect(broker.positions[0].netqty).toBe(15);
        expect(broker.realizedPnl).toBe(75);
    });

    it('shows DELIVERY paper positions as holdings', async () => {
        const broker = new PaperBroker(1_000_000);
        await broker.placeOrder({ tradingsymbol: 'TCS-EQ', transactiontype: 'BUY', ordertype: 'MARKET', producttype: 'DELIVERY', quantity: 2, price: 4000 });
        await broker.placeOrder({ tradingsymbol: 'SBIN-EQ', transactiontype: 'BUY', ordertype: 'MARKET', producttype: 'INTRADAY', quantity: 2, price: 800 });
        broker.updateLtp('TCS-EQ', 4100);
        const holdings = paperHoldingsFrom(broker.positions);
        expect(holdings).toHaveLength(1);
        expect(holdings[0]).toMatchObject({ tradingsymbol: 'TCS-EQ', quantity: 2, averageprice: 4000, ltp: 4100, profitandloss: 200 });
    });
});
