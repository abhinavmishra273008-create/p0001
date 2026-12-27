// The worker thread of recording mode (see recordingSession.js): the real Algo 1 and Algo 2 on the prices of a recording.
//
// It is built like server.js, with three differences: the prices come from the recording, the clock is the clock of the
// recording (it stands still while the player is paused), and every order goes to a paper account of its own.
import Fastify from 'fastify';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { parentPort, workerData } from 'node:worker_threads';
import { AlgoRuleStore, readsSpotCandles } from '../accounts/algoRuleStore.js';
import { requestError } from '../accounts/algoManager.js';
import { HaHoldManager } from '../accounts/haHoldManager.js';
import { HaHoldRuleStore } from '../accounts/haHoldRuleStore.js';
import { MultiAccountManager } from '../accounts/multiAccountManager.js';
import { CentralSignalManager } from '../accounts/signalManager.js';
import { BrokerRouter } from '../broker/brokerAdapter.js';
import { PaperBroker } from '../broker/paperBroker.js';
import { registerApiRoutes } from '../routes/apiRoutes.js';
import { chartCandleLimit } from '../services/historicalCandleService.js';
import { IndicatorSettingsStore } from '../services/indicatorSettingsStore.js';
import { parseExpiryTimestamp } from '../services/instrumentMasterService.js';
import { findAtmStrike, resolveOptionContract, resolveOptionContractByDelta } from '../services/optionStrikeService.js';
import { OrderFillTracker } from '../services/orderFillTracker.js';
import { RiskManagementService } from '../services/riskManagementService.js';
import { CandleAggregator, getBucketTimestamp, SUPPORTED_INTERVALS, toEpochMs } from '../stream/candleAggregator.js';
import { AutomationPipeline } from './automationPipeline.js';
import { buildInstrumentMaster, CLOSE_CLOCK_MS, installSimClock, rawTickOf, SCHEDULE_CLOCK_MS } from './replayEngine.js';

const STEP_MS = 40; // how often the player moves on
const MAX_STEP_MS = 250; // after a delay the player goes on slower instead of jumping
const SEND_MS = 150; // how often the browsers get new prices, as in server.js
const STALE_MS = 10_000;
const AFTER_END_MS = 61_000; // the last candle closes too
const SPEEDS = [1, 5, 10, 20, 30, 60];

const { id: sessionId, name, day, ticks, instruments, strikes: listedStrikes, seedHistory, config, workDir } = workerData;

// Entries and exits of a recording do not belong into the log of the live app.
console.log = () => {};
console.info = () => {};
console.debug = () => {};

// As text, because that is what the browsers get in the end.
const post = (message) => parentPort.postMessage(JSON.stringify(message));

// ---------------------------------------------------------------- clock and prices

const tickMs = (tick) => Number(tick.rt) || toEpochMs(tick.et); // as in recordingBacktest.js
const fromMs = tickMs(ticks[0]);
const lastMs = tickMs(ticks[ticks.length - 1]);
const endMs = lastMs + AFTER_END_MS;
const clock = installSimClock(Math.floor(fromMs / 1000) * 1000 - 1000);

const firstTickAt = new Map();
for (const tick of ticks) if (!firstTickAt.has(tick.sym)) firstTickAt.set(tick.sym, tickMs(tick));

const latestTicks = {};
const changedTicks = new Set();

// ---------------------------------------------------------------- the app, as in server.js

const instrumentService = buildInstrumentMaster(ticks, [], instruments);
const fillTracker = new OrderFillTracker({ ownClock: false });
const paperBroker = new PaperBroker(config.capital, { instrumentService });
const brokerRouter = new BrokerRouter({ paperBroker });
const accountManager = new MultiAccountManager({ store: { load: async () => [], save: async () => {} }, fillTracker, ...config.limits });
const indicatorSettingsStore = new IndicatorSettingsStore(':memory:');
indicatorSettingsStore.jsonFile = path.join(workDir, 'indicator-settings.json');
indicatorSettingsStore.saveSettings({ settings: config.settings, includeRisk: true, summary: 'Copied into the recording' });
const riskManagementService = new RiskManagementService({
    brokerRouter,
    settingsStore: indicatorSettingsStore,
    accountManager,
    instrumentService,
    stateFile: path.join(workDir, 'risk-state.json'),
    getLiveLtp: (symbol) => Number(latestTicks[symbol]?.tick?.ltp) || 0,
    ...config.limits
});
riskManagementService.setChargeRates(config.chargeRates);
paperBroker.setChargeRates(config.chargeRates);

const algoRuleStore = new AlgoRuleStore(path.join(workDir, 'algo-rules.json'));
const haHoldRuleStore = new HaHoldRuleStore(path.join(workDir, 'algo-rules-haHold.json'));
const candleAggregator = new CandleAggregator(path.join(workDir, 'candles'));
candleAggregator.persistLiveCandle = async () => {};

const shared = {
    accountManager,
    primaryRouter: brokerRouter,
    instrumentService,
    getLatestTicks: () => latestTicks,
    riskService: riskManagementService,
    indicatorStore: indicatorSettingsStore,
    candleAggregator,
    historicalCandleService: null, // the past candles are seeded below
    subscribeSymbol: () => {}
};
const signalManager = new CentralSignalManager({
    ...shared,
    ruleStore: algoRuleStore,
    strategyId: 'algo1',
    allowSameContractAcrossStrategies: () => haHoldRuleStore.getSettings().allowSameContractAcrossStrategies
});
const haHoldManager = new HaHoldManager({ ...shared, ruleStore: haHoldRuleStore });
const managers = [signalManager, haHoldManager];

// ---------------------------------------------------------------- the contracts of a strike rule

const sideOf = (symbol) => /(CE|PE)$/.exec(symbol)?.[1] || null;
const isOption = ({ symbol, strike }) => sideOf(symbol) && strike > 0;
const options = instrumentService.symbols.filter(isOption);

const strikesOf = (underlying, expiry) => listedStrikes[`${underlying}|${expiry}`] || [];

/** The index price at this moment of the recording. Before Play it is the first one, so that the strikes can be shown. */
function indexPrice(symbol) {
    const price = Number(latestTicks[symbol]?.tick?.ltp) || 0;
    return price > 0 || position > 0 ? price : Number(ticks.find((tick) => tick.sym === symbol)?.ltp) || 0;
}

/**
 * The strike a rule picks is worked out from the recorded index price, as in the live app. When that contract was not
 * recorded, the rule gets none: another one never takes its place. A delta is worked out here, Angel's Greeks are not recorded.
 */
async function resolveRecordedContract(selection, optionType) {
    // 'NO_SPOT' lets a rule be saved that waits for its contract, as in the live app.
    const none = (error) => ({ ok: false, code: 'NO_SPOT', error });
    const underlying = String(selection.underlying || 'NIFTY').trim().toUpperCase();
    const ofUnderlying = options.filter((option) => option.name === underlying);
    if (ofUnderlying.length === 0) return none(`This recording has no options of ${underlying}.`);
    const found = ofUnderlying.filter(({ symbol }) => sideOf(symbol) === optionType);
    if (found.length === 0) return none(`This recording has no ${optionType}.`);
    const expiries = [...new Set(found.map((option) => option.expiry))].sort((a, b) => parseExpiryTimestamp(a) - parseExpiryTimestamp(b));
    const expiry = String(selection.expiry || '').trim().toUpperCase() || expiries[0];
    const recorded = found.filter((option) => option.expiry === expiry);
    if (recorded.length === 0) return none(`Not recorded: the expiry ${expiry}. Recorded: ${expiries.join(', ')}.`);
    const recordedText = `Recorded: ${recorded.map(({ strike }) => strike).sort((a, b) => a - b).join(', ')} ${optionType}.`;

    let picked = { strike: Number(selection.strikePrice), moneyness: null, atmStrike: 0 };
    let wish = 'the strike';
    if (selection.mode !== 'EXACT_STRIKE') {
        wish = selection.mode === 'DELTA' ? `delta ${selection.targetDelta} is now` : `${selection.moneyness} is now`;
        const index = signalManager.getSpotInstrumentForUnderlying(underlying)?.symbol;
        if (!firstTickAt.has(index)) return none(`Not recorded: the index price, so this strike cannot be worked out. Choose an exact strike. ${recordedText}`);
        const spotPrice = indexPrice(index);
        if (!(spotPrice > 0)) return none('The recording has no index price yet at this time.');
        const strikes = strikesOf(underlying, expiry);
        if (strikes.length === 0) return none(`The strikes of ${underlying} are not known, so this strike cannot be worked out. Choose an exact strike. ${recordedText}`);
        const contracts = [...new Set([...strikes, ...recorded.map(({ strike }) => strike)])].sort((a, b) => a - b)
            .map((strike) => ({ strike, symbol: `${strike}${optionType}` }));
        const wanted = { instrumentService: { getOptionsByUnderlyingAndExpiry: () => contracts }, underlying, expiry, optionType, spotPrice };
        const answer = selection.mode === 'DELTA'
            ? await resolveOptionContractByDelta({ ...wanted, targetDelta: selection.targetDelta })
            : resolveOptionContract({ ...wanted, selection: selection.moneyness });
        if (!answer.ok) return none(answer.error);
        picked = answer.contract;
    }
    const contract = recorded.find(({ strike }) => strike === picked.strike);
    if (!contract) return none(`Not recorded: ${wish} ${picked.strike} ${optionType}. ${recordedText}`);
    const { symbol, token, strike, lotSize, exchange, exchangeType } = contract;
    return { ok: true, contract: { symbol, token, strike, lotSize, exchange, exchangeType, expiry, optionType, moneyness: picked.moneyness, atmStrike: picked.atmStrike } };
}
for (const manager of managers) manager.contracts.resolve = resolveRecordedContract;

// Older recordings have no index price: a rule that reads its candles would wait for ever.
const saveAlgo1Rule = signalManager.saveRule.bind(signalManager);
signalManager.saveRule = async (rule) => {
    if (rule.enabled && readsSpotCandles(rule) && !signalManager.getSpotInstrumentForUnderlying(rule.strikeSelection.underlying)) {
        throw requestError(400, 'This rule reads the index candles, and this recording has no index price. Choose the option contract as its signal source to use it here.');
    }
    return saveAlgo1Rule(rule);
};

/** The recorded contracts as an option chain, for the table on the Algo 2 tab. */
async function getOptionChain(underlying) {
    const rows = new Map();
    for (const option of options.filter((item) => item.name === String(underlying).toUpperCase())) {
        const row = rows.get(option.strike) || { strikePrice: option.strike, call: null, put: null };
        const quote = latestTicks[option.symbol]?.tick;
        row[sideOf(option.symbol) === 'CE' ? 'call' : 'put'] = {
            symbol: option.symbol, token: option.token, exchange: option.exchange, exchangeType: option.exchangeType,
            lotSize: option.lotSize, ltp: quote?.ltp || 0, oi: quote?.openInterest || 0
        };
        rows.set(option.strike, row);
    }
    const strikes = Array.from(rows.values()).sort((a, b) => a.strikePrice - b.strikePrice);
    const name = String(underlying).toUpperCase();
    const spotPrice = indexPrice(signalManager.getSpotInstrumentForUnderlying(name)?.symbol);
    const expiry = options.find((option) => option.name === name)?.expiry;
    const atmStrike = findAtmStrike([...strikesOf(name, expiry)].sort((a, b) => a - b), spotPrice)?.atmStrike || 0;
    return { ok: true, underlying, spotPrice, atmStrike, strikes };
}

// ---------------------------------------------------------------- the way of a price

const pipeline = new AutomationPipeline({
    candleAggregator,
    signalManager,
    extraManagers: [haHoldManager],
    riskService: riskManagementService,
    onTick: ({ symbol }, tick, receivedAt) => {
        const before = latestTicks[symbol];
        const prevLtp = before && before.tick.ltp !== tick.ltp ? before.tick.ltp : (before?.prevLtp ?? null);
        latestTicks[symbol] = { tick, prevLtp, updatedAt: receivedAt, stale: false };
        changedTicks.add(symbol);
        paperBroker.updateQuote(symbol, tick);
    }
}).start();

/** Everything that the last price or second started is over. */
async function settle() {
    await pipeline.idle();
    await new Promise((resolve) => setImmediate(resolve));
    await pipeline.idle();
}

let nextClose = Math.ceil(clock.get() / CLOSE_CLOCK_MS) * CLOSE_CLOCK_MS;
let nextSchedule = Math.ceil(clock.get() / SCHEDULE_CLOCK_MS) * SCHEDULE_CLOCK_MS;
let closedCandles = 0;
candleAggregator.on('candle:final', () => { closedCandles += 1; });

/** The clocks of server.js: the ends of candles and orders, and the times of the rules. */
async function runClocks(target) {
    for (let next = Math.min(nextClose, nextSchedule); next <= target; next = Math.min(nextClose, nextSchedule)) {
        clock.set(Math.max(clock.get(), next));
        if (fillTracker.orders.size > 0 || fillTracker.waits.size > 0) {
            fillTracker.runDue(next);
            await settle();
        }
        if (next === nextClose) {
            nextClose += CLOSE_CLOCK_MS;
            const before = closedCandles;
            candleAggregator.flushDueCandles(next);
            if (closedCandles !== before) await settle();
        }
        if (next === nextSchedule) {
            nextSchedule += SCHEDULE_CLOCK_MS;
            for (const [symbol, record] of Object.entries(latestTicks)) {
                const stale = next - record.updatedAt > STALE_MS;
                if (stale === record.stale) continue;
                latestTicks[symbol] = { ...record, stale };
                changedTicks.add(symbol);
            }
            for (const manager of managers) await manager.refreshScheduleStates();
            await settle();
        }
    }
    clock.set(Math.max(clock.get(), target));
}

let position = 0; // the next tick
let playing = false;
let speed = 1;

async function playUntil(target) {
    while (playing && position < ticks.length && tickMs(ticks[position]) <= target) {
        const tick = ticks[position];
        position += 1;
        await runClocks(tickMs(tick));
        pipeline.ingestTick(instrumentService.getBySymbol(tick.sym), rawTickOf(tick), tickMs(tick));
        await settle();
    }
    // Paused in the middle of a step: the clock stays at the last price.
    if (playing) await runClocks(target);
}

async function run() {
    let last = performance.now();
    let rest = 0; // the clock has whole milliseconds; what is left over counts in the next step
    for (;;) {
        await new Promise((resolve) => setTimeout(resolve, STEP_MS));
        const now = performance.now();
        const passed = Math.min(now - last, MAX_STEP_MS);
        last = now;
        if (!playing) continue;
        try {
            const step = passed * speed + rest;
            rest = step % 1;
            await playUntil(Math.min(endMs, clock.get() + Math.floor(step)));
        } catch (error) {
            console.error('A price of the recording failed', error);
        }
        if (clock.get() >= endMs) {
            playing = false;
            sendState();
        }
    }
}

// ---------------------------------------------------------------- what the browsers see

const isEnded = () => clock.get() >= endMs;
function sendState() {
    post({
        state: {
            id: sessionId, name, day, symbols: Array.from(firstTickAt.keys()), speeds: SPEEDS,
            playing, speed, ended: isEnded(), now: Math.min(clock.get(), endMs), from: fromMs, until: lastMs
        }
    });
}

const charts = new Set(); // `${symbol}:${interval}` that a browser shows
const waitingEvents = new Map(); // at a high speed only the newest bar and status are sent
const chartKey = (symbol, interval) => `${symbol}:${interval}`;

candleAggregator.on('candle:update', ({ symbol, interval, candle }) => {
    const key = chartKey(symbol, interval);
    if (charts.has(key)) waitingEvents.set(key, { type: 'chart:update', symbol, interval, candle: { ...candle } });
});
candleAggregator.on('candle:final', ({ symbol, interval, candle }) => {
    const key = chartKey(symbol, interval);
    waitingEvents.delete(key);
    if (charts.has(key)) post({ event: { type: 'candle:final', symbol, interval, candle } });
});
signalManager.on('algo:status', (status) => waitingEvents.set('algo1', status));
haHoldManager.on('haHold:status', (status) => waitingEvents.set('haHold', status));

function sendChart(symbol, interval) {
    if (!SUPPORTED_INTERVALS.includes(interval)) return;
    const instrument = instrumentService.getBySymbol(symbol);
    const key = chartKey(instrument?.symbol || symbol, interval);
    const active = instrument && candleAggregator.getActiveCandle(instrument.symbol, interval);
    const candles = instrument ? [...candleAggregator.getHistory(instrument.symbol, interval), ...(active ? [active] : [])] : [];
    if (instrument) charts.add(key);
    waitingEvents.delete(key);
    post({
        event: {
            type: 'chart:init', symbol: instrument?.symbol || symbol, interval, candles: candles.slice(-chartCandleLimit(interval)), stale: false, source: 'recording',
            message: candles.length > 0 ? null : (instrument ? 'Press Play to start the recording.' : `${symbol} is not in this recording.`)
        }
    });
}

setInterval(() => {
    if (changedTicks.size > 0) {
        post({ ticks: Object.fromEntries(Array.from(changedTicks, (symbol) => [symbol, latestTicks[symbol]])) });
        changedTicks.clear();
    }
    for (const event of waitingEvents.values()) post({ event });
    waitingEvents.clear();
    if (playing) sendState();
}, SEND_MS);

// ---------------------------------------------------------------- questions of the main thread

const app = Fastify({ logger: false });
app.setErrorHandler((error, _request, reply) => {
    const invalid = error?.name === 'ZodError';
    const status = invalid ? 400 : (error.statusCode || 500);
    if (status >= 500) console.error('A request to the recording failed', error);
    reply.status(status).send({
        error: invalid ? (error.issues?.map((issue) => issue.message).filter(Boolean).join(', ') || 'Invalid request.') : error.message
    });
});
await registerApiRoutes(app, {
    instrumentService,
    brokerRouter,
    accountManager,
    signalManager,
    haHoldManager,
    haHoldRuleStore,
    algoRuleStore,
    indicatorSettingsStore,
    riskManagementService,
    candleAggregator,
    optionChainService: { getExpiries: (underlying) => instrumentService.getOptionExpiries(underlying), getOptionChain },
    getLatestTicks: () => latestTicks
});

const answers = {
    async request({ method, url, body }) {
        const response = await app.inject({ method, url, ...(body === undefined || body === null ? {} : { payload: body }) });
        return { statusCode: response.statusCode, body: response.json() };
    },
    control({ action, speed: wanted }) {
        if (SPEEDS.includes(wanted)) speed = wanted;
        if (action === 'play') playing = !isEnded();
        if (action === 'pause') playing = false;
        sendState();
        return { ok: true };
    },
    /** The conditions as they are now, for the next session. */
    export: () => ({
        ...config,
        settings: indicatorSettingsStore.getSettings().settings,
        chargeRates: riskManagementService.getChargeRates(),
        algo1: { rules: algoRuleStore.rules, masterEnabled: algoRuleStore.masterEnabled },
        haHold: { rules: haHoldRuleStore.rules, masterEnabled: haHoldRuleStore.masterEnabled, settings: haHoldRuleStore.getSettings() }
    })
};

parentPort.on('message', async (message) => {
    if (message.type === 'subscribe') {
        sendChart(message.symbol, message.interval);
        return;
    }
    let answer;
    try {
        answer = await answers[message.type](message);
    } catch (error) {
        console.error('A question to the recording failed', error);
        answer = { statusCode: 500, body: { error: 'Something went wrong. Please try again.' } };
    }
    post({ type: 'answer', id: message.id, answer });
});

// ---------------------------------------------------------------- start

/** Bars of a longer interval out of one-minute bars. */
function joinBars(bars, interval) {
    const joined = new Map();
    for (const bar of bars) {
        const time = getBucketTimestamp(bar.time * 1000, interval);
        const known = joined.get(time);
        if (!known) {
            joined.set(time, { ...bar, time });
            continue;
        }
        known.high = Math.max(known.high, bar.high);
        known.low = Math.min(known.low, bar.low);
        known.close = bar.close;
        known.volume += bar.volume;
    }
    return Array.from(joined.values());
}

try {
    await algoRuleStore.load();
    await haHoldRuleStore.load();
    await haHoldRuleStore.saveSettings(config.haHold.settings);
    for (const rule of config.algo1.rules) await algoRuleStore.saveRule(rule);
    for (const rule of config.haHold.rules) await haHoldRuleStore.saveRule(rule);
    await algoRuleStore.setMasterEnabled(config.algo1.masterEnabled);
    await haHoldRuleStore.setMasterEnabled(config.haHold.masterEnabled);
    for (const [symbol, bars] of Object.entries(seedHistory)) {
        for (const interval of SUPPORTED_INTERVALS) candleAggregator.seedFromHistory(symbol, interval, joinBars(bars, interval));
    }
    for (const manager of managers) await manager.init();
    sendState();
    post({ type: 'ready' });
    void run();
} catch (error) {
    post({ type: 'failed', error: error?.message || String(error) });
}
