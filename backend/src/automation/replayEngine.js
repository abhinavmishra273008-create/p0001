// Tick replay: feeds recorded ticks through the live automation path (AutomationPipeline ->
// CandleAggregator -> CentralSignalManager (Algo 1) / HaHoldManager (Algo 2) ->
// RiskManagementService -> PaperBroker) under a simulated clock, in paper mode. Nothing here
// decides anything: it only moves the clock, delivers ticks in arrival order and collects what
// the production modules did.
//
// The clock: Date (Date.now / new Date()) is replaced by the simulated time for the run, the
// candle close clock runs every 100 ms of simulated time and the schedule clocks every 1 s,
// as server.js runs them in real time. The fill tracker (orders that wait, repeated exits) runs
// on the same simulated clock. Other timers (setTimeout) are not simulated.
//
// Replacing Date is global to the JS realm: never run this inside the live server's thread
// (the live engine would read the simulated time). The Replay Lab runs it in a worker thread
// (replayWorker.js); the CLI scripts run it in their own process.
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { CentralSignalManager } from '../accounts/signalManager.js';
import { AlgoRuleStore } from '../accounts/algoRuleStore.js';
import { HaHoldManager } from '../accounts/haHoldManager.js';
import { HaHoldRuleStore } from '../accounts/haHoldRuleStore.js';
import { MultiAccountManager } from '../accounts/multiAccountManager.js';
import { PaperBroker } from '../broker/paperBroker.js';
import { BrokerRouter } from '../broker/brokerAdapter.js';
import { OrderFillTracker } from '../services/orderFillTracker.js';
import { RiskManagementService } from '../services/riskManagementService.js';
import { InstrumentMasterService } from '../services/instrumentMasterService.js';
import { CandleAggregator, joinBars } from '../stream/candleAggregator.js';
import { AutomationPipeline } from './automationPipeline.js';
import { cloneDefaultIndicatorSettings } from '../../../shared/indicators/defaults.js';
import { candleDirection } from '../../../shared/indicators/candleColor.js';

export const CLOSE_CLOCK_MS = 100; // server.js: candleAggregator.startCloseClock()
export const SCHEDULE_CLOCK_MS = 1_000; // server.js: signalManager.startScheduleClock(1000)

/** HH:MM:SS.mmm in IST for an epoch-ms time. */
export function istClock(ms) {
    return new Date(Number(ms) + 19_800_000).toISOString().slice(11, 23);
}

export function installSimClock(startMs) {
    const RealDate = globalThis.Date;
    let now = Number(startMs);
    class SimDate extends RealDate {
        constructor(...args) {
            if (args.length === 0) super(now);
            else super(...args);
        }

        static now() {
            return now;
        }
    }
    globalThis.Date = SimDate;
    return {
        set(ms) { now = Number(ms); },
        get() { return now; },
        restore() { globalThis.Date = RealDate; }
    };
}

/** A recorded tick in the form of the live feed. */
export function rawTickOf(t) {
    const raw = { ltp: Number(t.ltp) };
    if (t.bid != null) raw.bid = Number(t.bid);
    if (t.ask != null) raw.ask = Number(t.ask);
    if (t.oi != null) raw.openInterest = Number(t.oi);
    if (t.et != null) raw.exchangeTimestamp = t.et;
    if (t.lt != null) raw.lastTradedTimestamp = t.lt;
    if (t.v != null) raw.volume = Number(t.v);
    if (t.q != null) raw.lastTradedQty = Number(t.q);
    if (t.seq != null) raw.sequenceNumber = t.seq;
    return raw;
}

export function buildInstrumentMaster(ticks, rules, instruments = []) {
    const master = new InstrumentMasterService();
    const seen = new Map();
    // Real instrument rows first (lot size, type): orders are sized from them.
    for (const inst of Array.isArray(instruments) ? instruments : []) {
        if (!inst?.symbol || seen.has(inst.symbol)) continue;
        seen.set(inst.symbol, {
            symbol: inst.symbol, token: String(inst.token || ''), name: inst.name || inst.symbol, expiry: inst.expiry || '',
            strike: inst.strike ?? null, lotSize: Math.max(1, Number(inst.lotSize) || 1), instrumentType: inst.instrumentType || '',
            exchangeType: inst.exchangeType ?? 1, exchange: inst.exchange || 'NSE'
        });
    }
    const add = (symbol, token, exchange, exchangeType) => {
        if (!symbol || seen.has(symbol)) return;
        seen.set(symbol, {
            symbol, token: String(token || ''), name: symbol, expiry: '', strike: null, lotSize: 1,
            instrumentType: '', exchangeType: exchangeType ?? 1, exchange: exchange || 'NSE'
        });
    };
    for (const t of ticks) add(t.sym, t.tok, t.ex, t.xt);
    for (const r of rules) add(String(r.tradingsymbol || '').toUpperCase(), r.symboltoken, r.exchange, null);
    master.symbols = Array.from(seen.values());
    master.indexSymbols();
    return master;
}

/**
 * @param {object} opts
 * @param {Array} opts.ticks - recorded ticks ({ rt, et, lt, ltp, v, q, seq, sym, tok, ex, xt })
 * @param {Array} opts.rules - algo rules (normalised by the real rule store)
 * @param {object} [opts.settings] - indicator settings incl. `risk` (defaults filled in)
 * @param {string} opts.workDir - scratch folder for rule / candle / risk files of this run
 * @param {number} [opts.fromMs] - start of simulated time (default: 1 s before the first tick)
 * @param {number} [opts.untilMs] - end of simulated time (default: 61 s after the last tick)
 * @param {object} [opts.instrumentService] - instrument master (needed for strike-selection rules)
 * @param {object} [opts.seedHistory] - { [symbol]: bars } past 1-minute candles to start from
 * @param {Array} [opts.haHoldRules] - Algo 2 (HA Hold) rules to run alongside (none by default)
 * @param {object} [opts.haHoldSettings] - HA Hold strategy settings ({ risk, allowSameContractAcrossStrategies })
 * @param {Array} [opts.instruments] - instrument rows (lot size etc.) for the replayed symbols
 * @param {number} [opts.capital] - paper capital (the live account's, so "% of capital" targets match)
 */
export async function runReplay({
    ticks = [],
    rules = [],
    settings = {},
    workDir,
    fromMs = null,
    untilMs = null,
    instrumentService = null,
    seedHistory = null,
    haHoldRules = [],
    haHoldSettings = null,
    instruments = [],
    capital = null
} = {}) {
    if (!workDir) throw new Error('runReplay needs a workDir');
    await mkdir(workDir, { recursive: true });
    const ordered = ticks
        .filter((t) => Number(t?.ltp) > 0 && t.sym)
        .map((t, i) => ({ ...t, rt: Number(t.rt ?? t.et), i }))
        .sort((a, b) => (a.rt - b.rt) || (a.i - b.i));
    const firstMs = ordered.length ? ordered[0].rt : Number(fromMs || 0);
    const lastMs = ordered.length ? ordered[ordered.length - 1].rt : firstMs;
    const start = Number(fromMs ?? (Math.floor(firstMs / 1000) * 1000 - 1000));
    const end = Number(untilMs ?? (lastMs + 61_000));

    const clock = installSimClock(start);
    const out = {
        candles: [], transitions: [], decisions: [], orders: [], mismatches: [], riskEvents: [], stats: {},
        algo1TradeLog: [], haHoldDecisions: [], haHoldTradeLog: [], haHoldOpen: {}, lastPrices: {}
    };
    let pipeline = null;
    let manager = null;
    let haHold = null;
    let riskService = null;
    const fillTracker = new OrderFillTracker({ ownClock: false });
    try {
        const master = instrumentService || buildInstrumentMaster(ordered, [...rules, ...(haHoldRules || [])], instruments);
        const merged = { ...cloneDefaultIndicatorSettings(), ...settings, risk: { ...(settings?.risk || {}) } };
        const settingsStore = { getSettings: () => ({ settings: merged }) };
        const latestTicks = {};
        const paperBroker = new PaperBroker(Number(capital) > 0 ? Number(capital) : 10_000_000, { instrumentService: master });
        const primaryRouter = new BrokerRouter({ paperBroker });
        const accountManager = new MultiAccountManager({ store: { load: async () => [], save: async () => {} }, fillTracker });
        riskService = new RiskManagementService({
            brokerRouter: primaryRouter, settingsStore, accountManager, instrumentService: master,
            stateFile: path.join(workDir, 'risk-state.json'),
            getLiveLtp: (symbol) => Number(latestTicks[symbol]?.tick?.ltp || 0)
        });
        // The rules are on disk before the managers start, as after a restart of the server.
        const ruleStore = new AlgoRuleStore(path.join(workDir, 'rules.json'));
        await ruleStore.load();
        for (const rule of rules) await ruleStore.saveRule(rule);
        const runHaHold = Array.isArray(haHoldRules) && haHoldRules.length > 0;
        const haHoldStore = new HaHoldRuleStore(path.join(workDir, 'ha-hold-rules.json'));
        if (runHaHold) {
            await haHoldStore.load();
            if (haHoldSettings && typeof haHoldSettings === 'object') await haHoldStore.saveSettings(haHoldSettings);
            for (const rule of haHoldRules) await haHoldStore.saveRule(rule);
        }
        const aggregator = new CandleAggregator(path.join(workDir, 'candles'));
        aggregator.persistLiveCandle = async () => {};
        manager = new CentralSignalManager({
            accountManager,
            primaryRouter,
            instrumentService: master,
            getLatestTicks: () => latestTicks,
            riskService,
            ruleStore,
            indicatorStore: settingsStore,
            candleAggregator: aggregator,
            historicalCandleService: null,
            subscribeSymbol: () => {},
            strategyId: 'algo1',
            allowSameContractAcrossStrategies: () => haHoldStore.getSettings().allowSameContractAcrossStrategies
        });
        if (runHaHold) {
            haHold = new HaHoldManager({
                accountManager,
                primaryRouter,
                instrumentService: master,
                getLatestTicks: () => latestTicks,
                riskService,
                ruleStore: haHoldStore,
                indicatorStore: settingsStore,
                candleAggregator: aggregator,
                historicalCandleService: null,
                subscribeSymbol: () => {}
            });
            haHold.on('algo:decision', (d) => out.haHoldDecisions.push(d));
            haHold.on('trade:recorded', (row) => out.haHoldTradeLog.push(row));
        }
        pipeline = new AutomationPipeline({
            candleAggregator: aggregator,
            signalManager: manager,
            extraManagers: haHold ? [haHold] : [],
            riskService,
            onTick: (symbolRef, tick, receivedAt) => {
                latestTicks[symbolRef.symbol] = { tick, updatedAt: receivedAt, stale: false };
                paperBroker.updateQuote?.(symbolRef.symbol, tick);
            }
        }).start();

        aggregator.on('candle:final', ({ symbol, interval, candle, boundaryMs, closedBy }) => {
            if (interval !== 'ONE_MINUTE') return;
            out.candles.push({
                symbol,
                time: candle.time,
                ist: istClock(candle.time * 1000).slice(0, 5),
                open: candle.open,
                high: candle.high,
                low: candle.low,
                close: candle.close,
                volume: candle.volume || 0,
                color: candleDirection(candle) || 'neutral',
                closedBy: closedBy || null,
                closedAt: Date.now(),
                boundaryMs: boundaryMs ?? null
            });
        });
        manager.on('algo:transition', (t) => out.transitions.push(t));
        manager.on('algo:decision', (d) => out.decisions.push(d));
        // All of them: the managers keep only the newest ones.
        manager.on('trade:recorded', (row) => out.algo1TradeLog.push(row));
        pipeline.on('candle:mismatch', (m) => out.mismatches.push(m));

        for (const [symbol, bars] of Object.entries(seedHistory || {})) {
            if (!Array.isArray(bars) || !bars.length) continue;
            for (const interval of new Set(['ONE_MINUTE', ...ruleStore.rules.map((rule) => rule.timeframe)])) {
                aggregator.seedFromHistory(symbol, interval, joinBars(bars, interval));
            }
        }
        await manager.init();
        if (haHold) await haHold.init();

        const settle = async () => {
            await pipeline.idle();
            // Deferred close checks and risk exit handlers start on setImmediate / un-awaited promises.
            await new Promise((resolve) => setImmediate(resolve));
            await pipeline.idle();
        };
        let nextClose = Math.ceil(start / CLOSE_CLOCK_MS) * CLOSE_CLOCK_MS;
        let nextSchedule = Math.ceil(start / SCHEDULE_CLOCK_MS) * SCHEDULE_CLOCK_MS;
        let closes = 0;
        aggregator.on('candle:final', () => { closes += 1; });
        const advanceTo = async (target) => {
            for (;;) {
                const next = Math.min(nextClose, nextSchedule);
                if (next > target) break;
                clock.set(next);
                if (fillTracker.orders.size > 0 || fillTracker.waits.size > 0) {
                    fillTracker.runDue(next);
                    await settle();
                }
                const before = closes;
                if (next === nextClose) {
                    aggregator.flushDueCandles(next);
                    nextClose += CLOSE_CLOCK_MS;
                }
                if (closes !== before) await settle();
                if (next === nextSchedule) {
                    await manager.refreshScheduleStates();
                    if (haHold) await haHold.refreshScheduleStates();
                    nextSchedule += SCHEDULE_CLOCK_MS;
                    await settle();
                }
            }
            clock.set(Math.max(clock.get(), target));
        };

        for (const t of ordered) {
            if (t.rt > end) break; // simulated time ends at untilMs
            await advanceTo(t.rt);
            const ref = master.getBySymbol(t.sym) || { symbol: t.sym, token: String(t.tok || ''), exchange: t.ex || 'NSE', exchangeType: t.xt ?? 1 };
            pipeline.ingestTick(ref, rawTickOf(t), t.rt);
            await settle();
        }
        await advanceTo(end);

        for (const symbol of new Set(ordered.map((t) => t.sym))) pipeline.verifyHistory(symbol, 'ONE_MINUTE');
        out.orders = paperBroker.orders.slice().reverse().map((o) => ({
            at: o.createdAt,
            side: o.transactiontype,
            symbol: o.tradingsymbol,
            price: Number(o.price),
            quantity: Number(o.quantity),
            status: o.status,
            automated: o.automated === true
        }));
        out.riskEvents = riskService.eventLog.slice().reverse();
        if (haHold) out.haHoldOpen = haHold.getStatus().activeEntries || {};
        for (const [symbol, record] of Object.entries(latestTicks)) out.lastPrices[symbol] = Number(record?.tick?.ltp || 0);
        out.stats = { ...pipeline.stats, fromMs: start, untilMs: end, ticksInFile: ordered.length, confirm: manager.getConfirmStats() };
        return out;
    } finally {
        pipeline?.stop();
        manager?.stopScheduleClock?.();
        haHold?.stopScheduleClock?.();
        fillTracker.stop();
        // Write the last state while the files still exist.
        await Promise.allSettled([manager?.trades?.save?.(), haHold?.trades?.save?.(), riskService?.save()]);
        clock.restore();
    }
}
