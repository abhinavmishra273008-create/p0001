// Test rig: the real CandleAggregator + CentralSignalManager + RiskManagementService + PaperBroker,
// driven by hand-built ticks under a fake clock. Only event plumbing lives here; every decision
// is made by the production modules.
import { vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { CentralSignalManager } from '../../src/accounts/signalManager.js';
import { AlgoRuleStore } from '../../src/accounts/algoRuleStore.js';
import { MultiAccountManager } from '../../src/accounts/multiAccountManager.js';
import { PaperBroker } from '../../src/broker/paperBroker.js';
import { BrokerRouter } from '../../src/broker/brokerAdapter.js';
import { RiskManagementService } from '../../src/services/riskManagementService.js';
import { InstrumentMasterService } from '../../src/services/instrumentMasterService.js';
import { CandleAggregator } from '../../src/stream/candleAggregator.js';
import { cloneDefaultIndicatorSettings } from '../../../shared/indicators/defaults.js';

/** Epoch ms for an IST wall-clock time on 2026-12-16. */
export function istMs(hhmm, sec = 0, ms = 0) {
    const [hh, mm] = hhmm.split(':').map(Number);
    return Date.UTC(2026, 11, 16, 0, 0, 0) + ((hh * 60 + mm - 330) * 60 + sec) * 1000 + ms;
}

export const BASE_RULE = {
    id: 'r1',
    enabled: true,
    lots: 1,
    signalSource: 'CONTRACT',
    chartType: 'candle',
    exchange: 'NSE',
    tradingsymbol: 'SBIN-EQ',
    symboltoken: '3045',
    timeframe: 'ONE_MINUTE',
    maxEntriesPerDay: 0,
    schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' },
    entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0, indicatorCondition: 'SMA_CROSS_UP' },
    exitTrigger: { mode: 'CANDLE_RED_TICK_START', tickBufferPoints: 0, indicatorCondition: 'SMA_CROSS_DOWN' },
    strikeSelection: { enabled: false, underlying: 'NIFTY', expiry: '', optionType: 'CE', mode: 'ATM_OFFSET', moneyness: 'ATM', targetDelta: 0.5, strikePrice: 0 }
};

export function createRig({ risk = {}, indicator = {}, historicalCandleService = null } = {}) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(istMs('09:15'));
    const dir = mkdtempSync(path.join(os.tmpdir(), 'algo-rig-'));
    const master = new InstrumentMasterService();
    master.symbols = [
        { symbol: 'SBIN-EQ', token: '3045', name: 'SBIN', expiry: '', strike: null, lotSize: 1, instrumentType: '', exchangeType: 1, exchange: 'NSE' },
        { symbol: 'Nifty 50', token: '99926000', name: 'NIFTY', expiry: '', strike: null, lotSize: 1, instrumentType: 'AMXIDX', exchangeType: 1, exchange: 'NSE' }
    ];
    master.indexSymbols();

    const settings = { ...cloneDefaultIndicatorSettings(), ...indicator, risk: { ...risk } };
    const settingsStore = { getSettings: () => ({ settings }) };
    const ticks = {};
    const paperBroker = new PaperBroker(10_000_000);
    const primaryRouter = new BrokerRouter({ paperBroker });
    const riskService = new RiskManagementService({ brokerRouter: primaryRouter, settingsStore, instrumentService: master });
    const ruleStore = new AlgoRuleStore(path.join(dir, 'rules.json'));
    const aggregator = new CandleAggregator(path.join(dir, 'candles'));
    aggregator.persistLiveCandle = async () => {};
    const manager = new CentralSignalManager({
        accountManager: new MultiAccountManager({ store: { load: async () => [], save: async () => {} } }),
        primaryRouter,
        instrumentService: master,
        getLatestTicks: () => ticks,
        riskService,
        ruleStore,
        indicatorStore: settingsStore,
        candleAggregator: aggregator,
        historicalCandleService,
        subscribeSymbol: () => {}
    });

    const pending = [];
    const finals = [];
    aggregator.on('candle:update', ({ symbol, interval, candle }) => {
        pending.push(manager.processCandleEvent({ type: 'candle:tick', symbol, interval, candle }));
    });
    aggregator.on('candle:final', ({ symbol, interval, candle }) => {
        if (interval === 'ONE_MINUTE') finals.push({ symbol, ...candle });
        pending.push(manager.processCandleEvent({ type: 'candle:final', symbol, interval, candle }));
    });
    const drain = async () => {
        while (pending.length) await pending.shift();
    };

    /** One raw tick: exchange time `ms`, received `latencyMs` later. */
    const tick = async (symbol, ltp, ms, { volume, lastTradedQty, latencyMs = 0 } = {}) => {
        const ref = master.getBySymbol(symbol);
        vi.setSystemTime(ms + latencyMs);
        const raw = { ltp, exchangeTimestamp: ms };
        if (volume !== undefined) raw.volume = volume;
        if (lastTradedQty !== undefined) raw.lastTradedQty = lastTradedQty;
        ticks[symbol] = { tick: raw, updatedAt: ms + latencyMs };
        await riskService.processTick(symbol, ltp);
        aggregator.processTick(ref, raw);
        await drain();
    };
    /** Advance the clock: close due candles (100ms clock) and run the 1s schedule clock. */
    const clock = async (ms) => {
        vi.setSystemTime(ms);
        aggregator.flushDueCandles(ms);
        await drain();
        await manager.refreshScheduleStates(new Date(ms));
        await drain();
    };
    // PaperBroker keeps the newest order first; list them in the order they were placed.
    const orders = () => paperBroker.orders.slice().reverse().map((o) => ({ side: o.transactiontype, symbol: o.tradingsymbol, price: Number(o.price) }));
    const open = () => paperBroker.positions.filter((p) => Number(p.netqty) !== 0).map((p) => p.tradingsymbol);
    const close = () => {
        vi.useRealTimers();
        rmSync(dir, { recursive: true, force: true });
    };
    const start = async (rule) => {
        await manager.init();
        return manager.saveRule({ ...BASE_RULE, ...rule });
    };
    return { dir, master, settings, aggregator, manager, riskService, paperBroker, ruleStore, ticks, finals, tick, clock, drain, orders, open, close, start };
}
