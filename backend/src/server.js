import Fastify from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import cookie from '@fastify/cookie';
import crypto from 'node:crypto';
import net from 'node:net';
import { env, allowedOrigins } from './config.js';
import { hashDashboardPassword, loadDashboardAuth, saveDashboardAuth, verifyDashboardPassword } from './auth/dashboardAuthStore.js';
import { SessionManager } from './auth/sessionManager.js';
import { createDashboardSessionStore } from './auth/dashboardSessionStore.js';
import { InstrumentMasterService } from './services/instrumentMasterService.js';
import { AccountPollingService } from './services/accountPollingService.js';
import { OptionChainService } from './services/optionChainService.js';
import { SmartStreamClient } from './stream/smartStreamClient.js';
import { OrderStreamClient } from './stream/orderStreamClient.js';
import { registerApiRoutes, registerHealthRoutes } from './routes/apiRoutes.js';
import { logError, logInfo } from './logger.js';
import { CandleAggregator } from './stream/candleAggregator.js';
import { StateFile } from './services/atomicFile.js';
import { HistoricalCandleService, chartCandleLimit, isMarketOpen } from './services/historicalCandleService.js';
import { ChartPreload } from './services/chartPreload.js';
import { angelRateGate } from './broker/angelRateGate.js';
import { FeedHealthManager } from './stream/feedHealthManager.js';
import { IndicatorSettingsStore } from './services/indicatorSettingsStore.js';
import { BrokerRouter, BROKER_MODES } from './broker/brokerAdapter.js';
import { LiveBroker } from './broker/liveBroker.js';
import { PaperBroker } from './broker/paperBroker.js';
import { ShadowOrderLogger } from './broker/shadowOrderLogger.js';
import { RiskManagementService } from './services/riskManagementService.js';
import { SecureAccountStore } from './accounts/secureAccountStore.js';
import { MultiAccountManager } from './accounts/multiAccountManager.js';
import { CentralSignalManager } from './accounts/signalManager.js';
import { HaHoldRuleStore } from './accounts/haHoldRuleStore.js';
import { HaHoldManager } from './accounts/haHoldManager.js';
import { DurableOrderStore } from './services/durableOrderStore.js';
import { BrokerReconciliationService } from './services/brokerReconciliationService.js';
import { isCorsOriginAllowed, isMutatingOriginAllowed } from './auth/requestSecurity.js';
import { authenticateWebSocket } from './auth/wsAuth.js';
import { AlgoRuleStore, readsSpotCandles } from './accounts/algoRuleStore.js';
import { buildPaperSnapshot } from './services/paperSnapshot.js';
import { AutomationPipeline } from './automation/automationPipeline.js';
import { RecordingSession } from './automation/recordingSession.js';
import { TickRecorder, isWithinIstMarketHours } from './stream/tickRecorder.js';
import { OrderFillTracker, unwrapOrderUpdate } from './services/orderFillTracker.js';
import { ExecutionTimelineTracker } from './services/executionTimelineTracker.js';
import { PaperStateStore } from './services/paperStateStore.js';
import { ClockSyncMonitor } from './services/clockSyncMonitor.js';
import { KeepAwake } from './services/keepAwake.js';
import { readFile } from 'node:fs/promises';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const app = Fastify({
    logger: false,
    trustProxy: env.TRUST_PROXY,
    bodyLimit: 1_000_000
});
const sessionManager = new SessionManager();
const accountStore = new SecureAccountStore({
    encryptionKey: env.ACCOUNT_ENCRYPTION_KEY
});
const instrumentService = new InstrumentMasterService();
const feedHealthManager = new FeedHealthManager();
// While the market is open, paper orders are only filled at prices that came after the feed was (re)connected.
let feedLiveSince = Infinity;
const paperBrokerOptions = {
    instrumentService,
    pricesValidFrom: () => (isMarketOpen() ? feedLiveSince : 0)
};
const durableOrderStore = new DurableOrderStore();
const paperStateStore = new PaperStateStore();
// Follows every order, of all accounts, until the broker says how it ended.
const orderFillTracker = new OrderFillTracker({
    onAlert: (alert) => riskManagementService.record('ORDER_STATE_UNKNOWN', alert.message, alert)
});
const accountManager = new MultiAccountManager({
    // an added account starts with the paper balance that was chosen for the main one
    paperStartingBalance: () => paperBroker.startingBalance,
    store: accountStore,
    initialMode: 'PAPER',
    feedStateProvider: () => feedHealthManager.getState(),
    durableOrderStore,
    fillTracker: orderFillTracker,
    paperBrokerOptions,
    paperStateStore,
    maxQty: env.MAX_ORDER_QTY,
    maxValue: env.MAX_ORDER_VALUE,
    maxSlippagePct: env.MAX_SLIPPAGE_PCT,
    maxSlippagePts: env.MAX_SLIPPAGE_PTS
});
let brokerRouter;

const paperBroker = new PaperBroker(env.PAPER_TRADING_COINS, paperBrokerOptions);
const liveBroker = new LiveBroker(
    sessionManager,
    () => brokerRouter?.isPaperMode?.() ?? true,
    () => env.ENABLE_TRADING,
    () => feedHealthManager.getState(),
    { maxQty: env.MAX_ORDER_QTY, maxValue: env.MAX_ORDER_VALUE, instrumentService }
);
const accountService = new AccountPollingService(liveBroker, () => !(brokerRouter?.isPaperMode?.() ?? true));
const shadowOrderLogger = new ShadowOrderLogger({
    enabled: env.SHADOW_MODE,
    liveBroker
});
brokerRouter = new BrokerRouter({
    paperBroker,
    liveBroker,
    shadowLogger: shadowOrderLogger,
    // Paper first; switching to live needs an explicit confirmation. Only open real trades of the
    // last run bring live mode back by themselves (see returnToRealTrades).
    initialMode: BROKER_MODES.PAPER
});

const candleAggregator = new CandleAggregator();
const historicalCandleService = new HistoricalCandleService(sessionManager, candleAggregator);
const indicatorSettingsStore = new IndicatorSettingsStore();

const riskManagementService = new RiskManagementService({
    brokerRouter,
    settingsStore: indicatorSettingsStore,
    accountManager,
    maxQty: env.MAX_ORDER_QTY,
    maxValue: env.MAX_ORDER_VALUE,
    maxSlippagePct: env.MAX_SLIPPAGE_PCT,
    maxSlippagePts: env.MAX_SLIPPAGE_PTS,
    instrumentService,
    getLiveLtp: (symbol) => Number(latestTicks.get(symbol)?.tick?.ltp) || 0
});
const executionTimelineTracker = new ExecutionTimelineTracker();
const clockSyncMonitor = new ClockSyncMonitor({
    onAlert: (alert) => {
        riskManagementService.record(alert.code, alert.message, alert);
    }
});
riskManagementService.setTimelineTracker(executionTimelineTracker);
const brokerReconciliationService = new BrokerReconciliationService({
    brokerRouter,
    accountManager,
    riskService: riskManagementService,
    fillTracker: orderFillTracker
});
const watchlist = new Map();
// The watchlist survives restarts so the user's own symbols come back, rather
// than the server resetting it to a single default index every start.
const WATCHLIST_FILE = path.join(process.cwd(), '.data', 'watchlist.json');
let watchlistRestored = false;

function persistWatchlist() {
    if (!watchlistRestored) return;
    try {
        mkdirSync(path.dirname(WATCHLIST_FILE), { recursive: true });
        const tmp = `${WATCHLIST_FILE}.tmp`;
        writeFileSync(tmp, JSON.stringify(Array.from(watchlist.keys())));
        renameSync(tmp, WATCHLIST_FILE);
    } catch (error) {
        logError('Watchlist save failed', { error: error instanceof Error ? error.message : String(error) });
    }
}

async function restoreWatchlist() {
    let symbols = [];
    try {
        const parsed = JSON.parse(await readFile(WATCHLIST_FILE, 'utf8'));
        if (Array.isArray(parsed)) symbols = parsed.filter((item) => typeof item === 'string');
    } catch {
        // First run or unreadable file: start with an empty watchlist.
    }
    for (const name of symbols) {
        const ref = instrumentService.getBySymbol(name);
        if (!ref) continue;
        watchlist.set(ref.symbol, ref);
        void streamClient.upsertSubscription(ref, 3).catch((error) => {
            logError('Watchlist subscription failed', { symbol: ref.symbol, error: error instanceof Error ? error.message : String(error) });
        });
    }
    watchlistRestored = true;
    if (watchlist.size > 0) broadcastWatchlist();
}
const latestTicks = new Map();
// Plain-object mirror of latestTicks, kept in step on every write so readers
// (option chain, signal manager, order route) never rebuild it per call.
// Treat as read-only outside this file.
const latestTickRecord = Object.create(null);
// Symbols whose tick changed since the last broadcast, and symbols removed.
const dirtyTickSymbols = new Set();
const removedTickSymbols = new Set();

function setLatestTick(key, record) {
    latestTicks.set(key, record);
    latestTickRecord[key] = record;
    dirtyTickSymbols.add(key);
    removedTickSymbols.delete(key);
}

function deleteLatestTick(key) {
    if (!latestTicks.delete(key)) return;
    delete latestTickRecord[key];
    dirtyTickSymbols.delete(key);
    removedTickSymbols.add(key);
}

function getLatestTickRecord() {
    return latestTickRecord;
}

/**
 * The feed keys subscriptions by exchangeType:token and labels ticks with the
 * subscribed record's symbol. Automation and risk code often hold partial
 * records ({ symbol, token, exchange }), so always subscribe the scrip-master
 * record; otherwise ticks arrive as "2:12345" and never reach the rule.
 */
function toStreamRef(instrument) {
    if (!instrument) return null;
    const byToken = instrument.token
        ? instrumentService.getByExchangeToken(instrument.exchange, instrument.token)
        : null;
    const ref = byToken || (instrument.symbol ? instrumentService.getBySymbol(instrument.symbol) : null);
    if (ref) return ref;
    if (instrument.exchangeType != null && instrument.token && instrument.symbol) return instrument;
    return null;
}

function subscribeInstrument(instrument) {
    const ref = toStreamRef(instrument);
    if (!ref) return Promise.resolve();
    return streamClient.upsertSubscription(ref, 3);
}

const algoRuleStore = new AlgoRuleStore();
const haHoldRuleStore = new HaHoldRuleStore();
const optionChainService = new OptionChainService(sessionManager, instrumentService, getLatestTickRecord);

const signalManager = new CentralSignalManager({
    accountManager,
    primaryRouter: brokerRouter,
    instrumentService,
    getLatestTicks: getLatestTickRecord,
    riskService: riskManagementService,
    ruleStore: algoRuleStore,
    indicatorStore: indicatorSettingsStore,
    candleAggregator,
    historicalCandleService,
    optionChainService,
    subscribeSymbol: (instrument) => subscribeInstrument(instrument),
    strategyId: 'algo1',
    allowSameContractAcrossStrategies: () => haHoldRuleStore.getSettings().allowSameContractAcrossStrategies,
    timelineTracker: executionTimelineTracker
});
const haHoldManager = new HaHoldManager({
    accountManager,
    primaryRouter: brokerRouter,
    instrumentService,
    getLatestTicks: getLatestTickRecord,
    riskService: riskManagementService,
    ruleStore: haHoldRuleStore,
    indicatorStore: indicatorSettingsStore,
    candleAggregator,
    historicalCandleService,
    optionChainService,
    subscribeSymbol: (instrument) => subscribeInstrument(instrument),
    timelineTracker: executionTimelineTracker
});
// The one tick -> risk -> candles -> rules path (the tick replay runs the same object).
function broadcastRecorderStatus(state = null) {
    const payload = JSON.stringify({
        type: 'recorder:status',
        recorder: { ...(state || tickRecorder.getState()), keepAwake: keepAwake.getState() }
    });
    for (const client of wsClients) {
        if (client.readyState === 1) client.send(payload);
    }
}

/** The contracts of the chart that is chosen on the Algo 2 screen, saved as a rule or not, and their index. */
async function chosenContracts({ strikeSelection, ...symbol }) {
    if (!strikeSelection?.enabled) {
        const instrument = haHoldManager.resolveInstrument(symbol);
        if (!instrument) return { contracts: [], indexes: [], problem: 'No chart is chosen. Choose the strike on the Algo 2 screen (no need to save), then start the recording.' };
        const index = instrument.strike > 0 ? haHoldManager.getSpotInstrumentForUnderlying(instrument.name) : null;
        return { contracts: [instrument], indexes: [index].filter(Boolean), problem: null };
    }
    const { CE, PE, errors } = await haHoldManager.contracts.find(strikeSelection);
    const indexes = [haHoldManager.getSpotInstrumentForUnderlying(strikeSelection.underlying)].filter(Boolean);
    const failed = Object.values(errors);
    const refusal = failed.find(({ code }) => code !== 'NO_SPOT');
    // Without an index price yet, the recording takes CE and PE together as soon as it is known.
    return { contracts: failed.length > 0 ? [] : [CE, PE].filter(Boolean), indexes, problem: refusal?.error || null };
}

/**
 * What the Replay Lab records: the chart chosen on the Algo 2 screen. When the browser knows of none: the CE and PE
 * of the Algo 2 rules that are on, or of the saved ones while none is on, and their index.
 */
async function algo2Contracts(chosen = null) {
    if (chosen) return chosenContracts(chosen);
    const { rules } = haHoldRuleStore;
    const active = rules.filter((rule) => haHoldManager.isRuleActive(rule));
    const contracts = [];
    const indexes = [];
    let strikeRules = 0;
    for (const rule of active.length > 0 ? active : rules) {
        if (rule.strikeSelection?.enabled) {
            strikeRules += 1;
            const { CE, PE } = await haHoldManager.contractsFor(rule);
            contracts.push(CE, PE);
            indexes.push(haHoldManager.getSpotInstrumentForUnderlying(rule.strikeSelection.underlying));
        } else {
            const instrument = haHoldManager.resolveInstrument(rule);
            contracts.push(instrument);
            if (instrument?.strike > 0) indexes.push(haHoldManager.getSpotInstrumentForUnderlying(instrument.name));
        }
        // A trade stays on its contract when the strike moves on.
        for (const legKey of haHoldManager.getLegKeys(rule)) contracts.push(haHoldManager.trades.open.get(legKey));
    }
    const found = contracts.filter(Boolean);
    // The strike can be unknown before the first index price: the recording then takes it when it is known.
    const problem = found.length === 0 && strikeRules === 0 ? 'No chart is chosen. Choose the strike on the Algo 2 screen (no need to save), then start the recording.' : null;
    return { contracts: found, indexes: indexes.filter(Boolean), problem };
}

// The Start / Stop recording of the Replay Lab. It goes on with the browser closed and after a restart.
const tickRecorder = new TickRecorder({
    dir: path.join(process.cwd(), '.data', 'ticks'),
    stateFile: path.join(process.cwd(), '.data', 'recorder-state.json'),
    getContracts: algo2Contracts,
    onStatusChange: (state) => broadcastRecorderStatus(state),
    onContractsChange: () => scheduleSubscriptionSync()
});
tickRecorder.feedState = feedHealthManager.getState().state;
const keepAwake = new KeepAwake({
    isRecording: () => tickRecorder.isActiveAt(),
    onChange: () => broadcastRecorderStatus()
});
const automationPipeline = new AutomationPipeline({
    candleAggregator,
    signalManager,
    extraManagers: [haHoldManager],
    riskService: riskManagementService,
    tickRecorder
}).start();

/** The saved rules and settings, for a recording to start with. Both algos are off there until the user switches them on. */
function readLiveConfig() {
    return {
        capital: paperBroker.startingBalance,
        limits: { maxQty: env.MAX_ORDER_QTY, maxValue: env.MAX_ORDER_VALUE, ...riskManagementService.getSlippageLimits() },
        settings: indicatorSettingsStore.getSettings().settings,
        chargeRates: riskManagementService.getChargeRates(),
        algo1: {
            // A recording has no index candles: a rule that reads them is off until it reads the contract.
            rules: algoRuleStore.rules.map((rule) => ({ ...rule, accountId: null, enabled: rule.enabled && !readsSpotCandles(rule) })),
            masterEnabled: false
        },
        haHold: {
            rules: haHoldRuleStore.rules.map((rule) => ({ ...rule, accountId: null })),
            masterEnabled: false,
            settings: haHoldRuleStore.getSettings()
        }
    };
}

// Recording mode: the Algo 1 and Algo 2 tabs on a recording. It has nothing in common with the live engine above.
const recordingSession = new RecordingSession({
    dir: tickRecorder.dir,
    instrumentService,
    historicalCandleService,
    readLiveConfig,
    onMessage: (message) => {
        const payload = JSON.stringify({ type: 'recording', ...message });
        for (const client of wsClients) {
            if (client.readyState === 1) client.send(payload);
        }
    }
});
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const dashboardSessions = createDashboardSessionStore({
    ttlMs: SESSION_TTL_MS,
    onError: (error) => logError('Dashboard session store failed', { error: error instanceof Error ? error.message : String(error) })
});

const streamClient = new SmartStreamClient(sessionManager, {
    onTick: (symbol, tick) => {
        const key = symbol.symbol;
        const now = Date.now();
        const previous = latestTicks.get(key);
        // `prevLtp` lets the UI colour the last move (uptick green / downtick red)
        // even when two broadcasts arrive with the same day-change sign.
        const prevLtp = Number(previous?.tick?.ltp) > 0 && previous.tick.ltp !== tick?.ltp
            ? previous.tick.ltp
            : (previous?.prevLtp ?? null);
        setLatestTick(key, {
            tick,
            prevLtp,
            updatedAt: now,
            stale: false
        });
        feedHealthManager.onTickReceived();
        if (tick?.exchangeTimestamp != null) {
            clockSyncMonitor.recordExchangeSample(tick.exchangeTimestamp, now);
        }
        paperBroker.updateQuote?.(symbol.symbol, tick);
        accountManager.updatePaperQuote?.(symbol.symbol, tick);
        // Recorder -> risk stops -> candle aggregator (emits candle:update, which streams the
        // live bar to charts) -> rules, one event at a time per symbol.
        automationPipeline.ingestTick(symbol, tick, now);
    },
    onStatus: (state) => {
        feedHealthManager.onBrokerStateChange(state);
    },
    onError: (message) => {
        logError(message);
    }
});

const orderStreamClient = new OrderStreamClient(sessionManager, {
    onStatus: (state) => logInfo('Angel order stream state', { state }),
    onUpdate: (update) => {
       
        orderFillTracker.handleOrderUpdate(update);
        const intent = durableOrderStore.applyOrderUpdate(unwrapOrderUpdate(update) || update);
        if (!intent) return;
        const payload = JSON.stringify({ type: 'order:update', order: intent, update });
        for (const client of wsClients) {
            if (client.readyState === 1) client.send(payload);
        }
        scheduleAccountSnapshot();
    }
});

const wsClients = new Set();
// Map of WebSocket client -> Set of "SYMBOL:INTERVAL" subscription keys
const clientChartSubscriptions = new Map();
// Charts that were closed a moment ago. A refresh closes the page and opens it again, and a change of the graph or of
// its timeframe closes one chart before it opens the next: the prices go on, so no candle misses its ticks.
const PAGE_REFRESH_MS = 15_000;
const chartsOfClosedPages = new Set();
const chartRetryTimers = new Map();
const CHART_MAX_RETRIES = 30;
const CHART_RETRY_MAX_MS = 60_000;
const dashboardAuth = { record: null };

function keepPricesForAMoment(charts) {
    chartsOfClosedPages.add(charts);
    setTimeout(() => {
        chartsOfClosedPages.delete(charts);
        void syncBrokerSubscriptions();
    }, PAGE_REFRESH_MS).unref();
}

function clearChartRetry(socket, key = null) {
    const map = chartRetryTimers.get(socket);
    if (!map) return;
    if (key) {
        const timer = map.get(key);
        if (timer) clearTimeout(timer);
        map.delete(key);
        return;
    }
    for (const timer of map.values()) clearTimeout(timer);
    map.clear();
    chartRetryTimers.delete(socket);
}

function localChartCandles(symbol, interval) {
    const history = candleAggregator.getHistory(symbol, interval) || [];
    const active = candleAggregator.getActiveCandle(symbol, interval);
    const merged = active ? [...history, active] : history;
    return merged.slice(-chartCandleLimit(interval));
}

/** The chart:init message of a chart from a result of the candle service. */
function chartInit(symbol, interval, result, message = result?.message || null) {
    const candles = Array.isArray(result?.candles) ? result.candles.slice(-chartCandleLimit(interval)) : [];
    return {
        type: 'chart:init',
        symbol,
        interval,
        candles,
        stale: candles.length === 0 || Boolean(result?.stale),
        source: result?.source || 'disk',
        message: candles.length === 0
            ? message || 'Waiting for broker history (retrying). Live candles build from ticks meanwhile.'
            : message
    };
}

/** First everything that is saved, at once; then the same with the candles of the broker. */
async function publishChart(socket, symbolRef, interval, canonical, { allowBroker = true, retryCount = 0 } = {}) {
    const key = `${canonical}:${interval}`;
    // A look at the saved candles only must not stop the retries of a chart that waits for the broker.
    if (allowBroker) clearChartRetry(socket, key);
    const send = (payload) => {
        if (socket.readyState === 1) socket.send(JSON.stringify(payload));
    };
    const request = { exchange: symbolRef?.exchange, symboltoken: symbolRef?.token, interval, symbol: canonical, needed: () => Boolean(clientChartSubscriptions.get(socket)?.has(key)) };
    automationPipeline.compareChartCandles(canonical, interval, localChartCandles(canonical, interval), 'chart (live history)');
    let complete = false;
    if (retryCount === 0) {
        const saved = await historicalCandleService.savedCandles(request);
        complete = saved.candles.length > 0 && !saved.stale;
        // Nothing follows when the broker is not asked: no "refreshing" then.
        if (saved.candles.length > 0) send({ ...chartInit(canonical, interval, saved, allowBroker ? saved.message : null), moreToCome: allowBroker && !complete });
        if (!allowBroker) return undefined;
    }
    return historicalCandleService.getCandles({ ...request, allowBroker }).then((result) => {
        const answer = chartInit(canonical, interval, result);
        // Debug check: the chart must show the closed candles the automation judged (logged loudly if not).
        automationPipeline.compareChartCandles(canonical, interval, answer.candles, `chart (${result?.source || 'history'})`);
        // The saved ones were complete and were sent already.
        if (!complete || result?.source === 'broker-once') send(answer);

        // Keep healing the chart while the client still watches it: the old code
        // gave up after two tries and left CE/PE charts blank after a 403 burst.
        if (allowBroker && (result?.rateLimited || result?.retryable) && retryCount < CHART_MAX_RETRIES) {
            const backoff = Math.min(CHART_RETRY_MAX_MS, 3_000 * (2 ** Math.min(retryCount, 5)));
            const delayMs = Math.min(CHART_RETRY_MAX_MS, Math.max(backoff, Number(result.retryAfterMs || 0))) + Math.floor(Math.random() * 750);
            let map = chartRetryTimers.get(socket);
            if (!map) {
                map = new Map();
                chartRetryTimers.set(socket, map);
            }
            const timer = setTimeout(() => {
                map.delete(key);
                if (socket.readyState !== 1) return;
                if (!clientChartSubscriptions.get(socket)?.has(key)) return;
                void publishChart(socket, symbolRef, interval, canonical, {
                    allowBroker: true,
                    retryCount: retryCount + 1
                }).catch(() => {});
            }, delayMs);
            map.set(key, timer);
        }
    });
}

function hasDashboardSession(id) {
    return dashboardSessions.has(id);
}

function parseCookieHeader(header) {
    const cookies = {};
    if (!header || typeof header !== 'string') return cookies;
    for (const part of header.split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const key = part.slice(0, idx).trim();
        const raw = part.slice(idx + 1).trim();
        if (!key) continue;
        try {
            cookies[key] = decodeURIComponent(raw);
        } catch {
            cookies[key] = raw;
        }
    }
    return cookies;
}

function extractToken(request) {
    if (!request) return null;
    const header = request.headers?.authorization;
    if (typeof header === 'string' && header.trim()) {
        const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : header;
        if (token.trim()) return token.trim();
    }
    const cookieToken = request.cookies?.dash_auth;
    if (typeof cookieToken === 'string' && cookieToken.trim()) return cookieToken.trim();
    return null;
}

function broadcastWatchlist() {
    persistWatchlist();
    const payload = JSON.stringify({
        type: 'watchlist',
        watchlist: Array.from(watchlist.values())
    });
    for (const client of wsClients) {
        if (client.readyState === 1) client.send(payload);
    }
}

/** The paper broker of the primary account and of every added one. */
function paperBrokers() {
    return [paperBroker, ...Array.from(accountManager.accounts.values(), (account) => account.paperBroker)];
}

// The contracts near the money of the option chain on the screen get live prices. The screen asks for its chain
// every 15 seconds; when it stops asking, they are given up.
const OPEN_CHAIN_MS = 45_000;
const openChainContracts = new Map(); // symbol -> { instrument, until }
let openChainCentre = null; // the one at the money

function keepChainLive(instruments) {
    if (!isWithinIstMarketHours()) return;
    const isNew = instruments.some(({ symbol }) => !openChainContracts.has(symbol));
    openChainCentre = instruments[0]?.symbol || null;
    for (const instrument of instruments) openChainContracts.set(instrument.symbol, { instrument, until: Date.now() + OPEN_CHAIN_MS });
    if (isNew) scheduleSubscriptionSync();
}

/** The contracts a rule is on. One that is off has the chart of its strike on the screen too. */
async function contractsOfRule(manager, rule) {
    const selection = rule.strikeSelection;
    if (!selection?.enabled) return [manager.resolveInstrument(rule)];
    if (manager.isRuleActive(rule)) return Object.values(manager.contracts.known(rule.id) || {}).filter((value) => value?.symbol);
    if (!(manager.contracts.spotPrice(selection.underlying) > 0)) return [];
    // By delta it would ask the broker again and again for a rule that is off.
    const { CE, PE } = await manager.contracts.find(selection.mode === 'DELTA' ? { ...selection, mode: 'ATM_OFFSET', moneyness: 'ATM' } : selection);
    return [CE, PE];
}

/** What the charts that may be opened next are close to, the most important first. */
async function preloadCentres() {
    const rules = [signalManager, haHoldManager].flatMap((manager) => manager.ruleStore.rules.map((rule) => ({ manager, rule, on: manager.isRuleActive(rule) })));
    rules.sort((a, b) => b.on - a.on);
    const ofRules = (on) => Promise.all(rules.filter((row) => row.on === on).map(({ manager, rule }) => contractsOfRule(manager, rule)));
    const charts = [...clientChartSubscriptions.values()].flatMap((keys) => [...keys].map((key) => key.slice(0, key.lastIndexOf(':'))));
    const centres = [
        ...(await ofRules(true)).flat().map((contract) => contract?.symbol),
        ...charts,
        ...(openChainContracts.size > 0 ? [openChainCentre] : []),
        ...(await ofRules(false)).flat().map((contract) => contract?.symbol)
    ];
    return [...new Set(centres.filter(Boolean))].map((symbol) => instrumentService.getBySymbol(symbol)).filter(Boolean);
}

const chartPreload = new ChartPreload({
    instrumentService,
    candles: historicalCandleService,
    getCentres: preloadCentres,
    // It never logs in to the broker itself.
    canLoad: () => Boolean(sessionManager.tokens) && !sessionManager.isExpiring(sessionManager.tokens)
        && Date.now() >= historicalCandleService.rateLimitedUntil && angelRateGate.hasRoom('getCandleData'),
    isMarketOpen: () => isWithinIstMarketHours(),
    onChange: () => scheduleSubscriptionSync()
});

let syncingSubs = false;
let syncQueued = false;

async function syncBrokerSubscriptions() {
    if (syncingSubs) {
        syncQueued = true;
        return;
    }
    syncingSubs = true;
    try {
        const desired = new Map();
        const add = (instrument) => {
            const ref = toStreamRef(instrument);
            if (!ref?.token || ref.exchangeType == null) return;
            desired.set(`${ref.exchangeType}:${ref.token}`, ref);
        };
        for (const ref of watchlist.values()) add(ref);
        // Automation, risk-managed and paper positions need ticks even when no
        // chart or watchlist row shows them (the watchlist only holds what the user added).
        for (const inst of signalManager.getRequiredInstruments()) add(inst);
        for (const inst of haHoldManager.getRequiredInstruments()) add(inst);
        for (const inst of tickRecorder.getRecordedInstruments()) add(inst);
        for (const [symbol, { instrument, until }] of openChainContracts) {
            if (Date.now() < until) add(instrument);
            else openChainContracts.delete(symbol);
        }
        for (const inst of chartPreload.instruments()) add(inst);
        for (const pos of riskManagementService.positions.values()) {
            add({ symbol: pos.symbol, token: pos.token, exchange: pos.exchange });
        }
        // Open paper positions get their P&L from ticks, and waiting paper orders their fill.
        for (const broker of paperBrokers()) {
            for (const row of [...broker.positions, ...broker.waitingOrders.values()]) {
                add({ symbol: row.tradingsymbol, token: row.symboltoken, exchange: row.exchange });
            }
        }
        for (const subs of [...clientChartSubscriptions.values(), ...chartsOfClosedPages]) {
            for (const key of subs) {
                const splitAt = key.lastIndexOf(':');
                const name = splitAt >= 0 ? key.slice(0, splitAt) : key;
                add(instrumentService.getBySymbol(name));
            }
        }
        for (const sub of streamClient.getSubscriptions()) {
            const key = `${sub.symbol.exchangeType}:${sub.symbol.token}`;
            if (desired.has(key)) continue;
            await streamClient.removeSubscription(sub.symbol);
            candleAggregator.unwatch(sub.symbol.symbol);
            // Without new prices the last one gets old: nobody may trade at it later.
            deleteLatestTick(sub.symbol.symbol);
            for (const broker of paperBrokers()) broker.quotes.delete(sub.symbol.symbol);
        }
        for (const ref of desired.values()) {
            await streamClient.upsertSubscription(ref, 3);
        }
    } catch (err) {
        logError('Subscription sync failed', err);
    } finally {
        syncingSubs = false;
        if (syncQueued) {
            syncQueued = false;
            void syncBrokerSubscriptions();
        }
    }
}

// Wire Candle Aggregator broadcasts to subscribed chart clients
// (Rules get candle events from automationPipeline, in order, one at a time per symbol.)
candleAggregator.on('candle:update', ({ symbol, interval, candle }) => {
    const key = `${symbol}:${interval}`;
    const payload = JSON.stringify({
        type: 'chart:update',
        symbol,
        interval,
        candle
    });

    for (const [client, subs] of clientChartSubscriptions.entries()) {
        // A slow browser tab must not build an unbounded send queue; the next
        // update carries the full bar, so skipping one loses nothing.
        if (client.readyState === 1 && subs.has(key) && client.bufferedAmount < 256_000) {
            client.send(payload);
        }
    }
});

candleAggregator.on('candle:final', (event) => {
    const key = `${event.symbol}:${event.interval}`;
    const payload = JSON.stringify({
        type: 'candle:final',
        symbol: event.symbol,
        interval: event.interval,
        candle: event.candle
    });
    for (const [client, subs] of clientChartSubscriptions.entries()) {
        if (client.readyState === 1 && subs.has(key)) client.send(payload);
    }
    void historicalCandleService.appendLiveCandle(event.symbol, event.interval, event.candle);
});

// Candles that missed ticks were completed with the broker's: the open charts get them again.
candleAggregator.on('candle:repaired', ({ symbol, interval, closed }) => {
    const key = `${symbol}:${interval}`;
    for (const candle of closed) void historicalCandleService.appendLiveCandle(symbol, interval, candle);
    const symbolRef = instrumentService.getBySymbol(symbol);
    for (const [client, subs] of clientChartSubscriptions.entries()) {
        if (client.readyState === 1 && subs.has(key)) void publishChart(client, symbolRef, interval, symbol, { allowBroker: false }).catch(() => {});
    }
});

// Wire Feed Health state transitions (also drives Recorder 'Recording'/'Reconnecting' & gap logging)
feedHealthManager.on('state:change', () => {
    const state = feedHealthManager.getState();
    if (state.state !== 'LIVE') feedLiveSince = Infinity;
    else if (feedLiveSince === Infinity) feedLiveSince = Date.now();
    tickRecorder.recordFeedState(state.state, Date.now());
    if (state.state === 'RECONNECTING' || state.state === 'DISCONNECTED') candleAggregator.unwatch();
    const payload = JSON.stringify({
        type: 'feed:health',
        feedState: state
    });
    for (const client of wsClients) {
        if (client.readyState === 1) {
            client.send(payload);
        }
    }
});

function broadcastAccountPayload(snapshot) {
    const payload = JSON.stringify({
        type: 'account:snapshot',
        snapshot
    });
    for (const client of wsClients) {
        if (client.readyState === 1) {
            client.send(payload);
        }
    }
}

async function publishAccountSnapshot() {
    if (brokerRouter.isPaperMode()) {
        broadcastAccountPayload(await buildPaperSnapshot(brokerRouter, env.PAPER_TRADING_COINS, instrumentService));
        return;
    }
    broadcastAccountPayload(accountService.getSnapshot());
}

// Coalesce bursts (multi-leg fills, exits) into one snapshot push.
let accountPushTimer = null;
function scheduleAccountSnapshot() {
    if (accountPushTimer) return;
    accountPushTimer = setTimeout(() => {
        accountPushTimer = null;
        void publishAccountSnapshot().catch((error) => {
            logError('Account snapshot push failed', { error: error instanceof Error ? error.message : String(error) });
        });
    }, 50);
}

// Broadcast account updates over WebSocket to eliminate REST polling
accountService.on('snapshot', (snapshot) => {
    if (brokerRouter.isPaperMode()) return;
    broadcastAccountPayload(snapshot);
});

// Gap reconciliation on broker reconnect
feedHealthManager.on('reconnected', () => {
    for (const [client, subs] of clientChartSubscriptions.entries()) {
        if (client.readyState !== 1) continue;
        for (const subKey of subs) {
            const splitAt = subKey.lastIndexOf(':');
            if (splitAt <= 0) continue;
            const symbol = subKey.slice(0, splitAt);
            const interval = subKey.slice(splitAt + 1);
            const symbolRef = instrumentService.getBySymbol(symbol);
            void publishChart(client, symbolRef, interval, symbol, { allowBroker: false }).catch(() => {});
        }
    }
    void syncWithBroker({ fresh: true });
});

// How long a start or a mode switch waits for orders of the last run that the broker says nothing about.
const RESUME_WAIT_MS = 15_000;

/**
 * Compares the watched positions with the broker. Automated entries stay blocked until the
 * primary account's positions could be read.
 */
async function syncWithBroker({ fresh = false } = {}) {
    // A comparison that is running already may have read the old state.
    if (fresh) await brokerReconciliationService.running?.catch(() => {});
    const result = await brokerReconciliationService.reconcile({ fresh });
    for (const [id, error] of Object.entries(result.accountErrors)) logError('Positions of an added account could not be read', { id, error });
    const clean = Object.keys(result.errors).length === 0;
    if (!clean) logError('The positions of the broker could not be read', { errors: result.errors });
    return clean;
}

function setEntriesAllowed(allowed) {
    signalManager.setStartupSynced(allowed);
    haHoldManager.setStartupSynced(allowed);
}

/** Orders that were still open when the app stopped, or when the account left this mode. */
async function resumeOpenOrders(accountId, router) {
    let timer;
    await Promise.race([
        accountManager.resumeOpenOrders({ accountId, router, riskService: riskManagementService }),
        new Promise((resolve) => { timer = setTimeout(resolve, RESUME_WAIT_MS); })
    ]).catch((error) => logError('Orders of the last run could not be read', { accountId, error: error?.message }));
    clearTimeout(timer);
}

/**
 * The app stopped while real trades or orders were open: it goes on in live mode, because in paper
 * mode nobody would watch their stops. That mode was confirmed when those trades were opened.
 */
async function returnToRealTrades() {
    if (!env.ENABLE_TRADING) return false;
    await durableOrderStore.load();
    const real = (item) => item?.mode === BROKER_MODES.LIVE;
    const open = Array.from(riskManagementService.unconfirmed.values()).some((p) => real(p) && (p.accountId || 'PRIMARY') === 'PRIMARY')
        || durableOrderStore.openIntents().some((intent) => real(intent.params) && intent.accountId === 'PRIMARY');
    if (!open) return false;
    await brokerRouter.setMode(BROKER_MODES.LIVE, { confirmLive: true });
    logInfo('Real trades or orders of the last run may still be open: starting in live mode to watch them');
    return true;
}

/** They turned out to be closed already: start in paper mode, like every other start. */
async function backToPaperWhenFlat() {
    try {
        await brokerRouter.setMode(BROKER_MODES.PAPER);
    } catch {
        return; // something real is open, or the broker did not say
    }
    logInfo('No real trade is open any more: starting in paper mode');
    await resumeOpenOrders('PRIMARY', brokerRouter);
}

/** An account was switched between paper and live: look at what it holds there. */
async function handleModeChanged(accountId, router) {
    if (accountId === 'PRIMARY') setEntriesAllowed(false);
    await resumeOpenOrders(accountId, router);
    const clean = await syncWithBroker({ fresh: true });
    if (accountId === 'PRIMARY') setEntriesAllowed(clean);
    scheduleAccountSnapshot();
    scheduleSubscriptionSync();
}

const STOP_ALL_FILE = 'stop-all.json';
const stopAllFile = new StateFile(path.join(process.cwd(), '.data', STOP_ALL_FILE), () => ({ stopAll: signalManager.stopAll }));

async function readSavedSettings(fileName) {
    try {
        return JSON.parse(await readFile(path.join(process.cwd(), '.data', fileName), 'utf8'));
    } catch (error) {
        if (error?.code !== 'ENOENT') logError('Saved settings could not be read', { fileName, error: error?.message });
        return null;
    }
}

function isOriginAllowed(origin) {
    return isCorsOriginAllowed(origin, allowedOrigins, env.NODE_ENV);
}

/** True when nothing is listening on the port yet (checked on the same address the app binds). */
function isPortFree(port, host = '0.0.0.0') {
    return new Promise((resolve) => {
        const probe = net.createServer();
        probe.once('error', () => resolve(false));
        probe.once('listening', () => probe.close(() => resolve(true)));
        probe.listen(port, host);
    });
}

async function bootstrap() {
    // Check the port before any broker login or feed connection. A second copy of the
    // backend would otherwise log in and open AngelOne streams, then crash on the port,
    // and repeated restarts get the feed blocked with HTTP 429.
    if (!(await isPortFree(env.PORT))) {
        logError(`Port ${env.PORT} is already in use: another backend is running. Not connecting to AngelOne. Stop the other one first.`);
        process.exit(1);
    }
    dashboardAuth.record = await loadDashboardAuth(env.DASHBOARD_PASSWORD);
    await dashboardSessions.load();
    if (!env.ACCOUNT_ENCRYPTION_KEY) {
        logError('ACCOUNT_ENCRYPTION_KEY is missing. Set a dedicated 32+ character key before giving this to a client.');
    }
    if (!env.ENABLE_TRADING) {
        logInfo('Live trading is disabled. Paper mode only until ENABLE_TRADING=true.');
    }
    await tickRecorder.loadState();
    await candleAggregator.init();
    // Close candles on the clock so candle-close rules fire at the exact close.
    candleAggregator.startCloseClock();
    chartPreload.start();
    // Gate new entries until startup broker sync completes (exits keep working)
    signalManager.setStartupSynced(false);
    haHoldManager.setStartupSynced(false);
    // Settings and the paper account of the last run come first: positions are compared with them below.
    const execSettings = await readSavedSettings('execution-settings.json');
    if (execSettings) {
        accountManager.setSlippageLimits(execSettings);
        riskManagementService.setSlippageLimits(execSettings);
    }
    // STOP ALL stays on until somebody presses Resume.
    if ((await readSavedSettings(STOP_ALL_FILE))?.stopAll === true) {
        accountManager.setKillSwitch(true);
        signalManager.setStopAll(true);
        haHoldManager.setStopAll(true);
        logInfo('STOP ALL is still on from the last run. Nothing is bought until Resume.');
    }
    await paperStateStore.load();
    if (!paperStateStore.attach('PRIMARY', paperBroker)) {
        const startingCoins = Number((await readSavedSettings('paper-settings.json'))?.startingCoins);
        if (startingCoins > 0) await paperBroker.setCapital(startingCoins);
    }
    await riskManagementService.init();
    const realTradesLeft = await returnToRealTrades().catch((error) => {
        logError('Real trades of the last run could not be taken up again; switch to Real by hand', { error: error?.message });
        return false;
    });

    // Private Network Access (PNA) hook for Chromium browsers (when HTTPS public origin calls localhost)
    app.addHook('onRequest', async (request, reply) => {
        reply.header('X-Content-Type-Options', 'nosniff');
        reply.header('X-Frame-Options', 'DENY');
        reply.header('Referrer-Policy', 'no-referrer');
        reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
        if (env.NODE_ENV === 'production') {
            reply.header('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
        }
        if (request.headers['access-control-request-private-network']) {
            reply.header('Access-Control-Allow-Private-Network', 'true');
        }
    });

    await app.register(cors, {
        origin: (origin, cb) => {
            if (isOriginAllowed(origin)) {
                cb(null, true);
                return;
            }
            cb(null, false);
        },
        credentials: true,
        methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
        allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'access-control-request-private-network']
    });

    await app.register(websocket);
    await app.register(cookie, {
        secret: env.COOKIE_SECRET
    });

    app.setErrorHandler((error, request, reply) => {
        const isValidation = error?.name === 'ZodError';
        const status = isValidation ? 400 : (error.statusCode || 500);
        if (status >= 500) {
            logError('request failed', { url: request.url, message: error.message });
        }
        reply.status(status).send({
            error: isValidation
                ? (error.issues?.map((issue) => issue.message).filter(Boolean).join(', ') || 'Invalid request. Please check the form and try again.')
                : (status >= 500 ? 'Something went wrong. Please try again.' : (error.message || 'Request failed'))
        });
    });

    // Public health endpoints registered above authorization middleware
    await registerHealthRoutes(app, {
        getConnectionState: () => feedHealthManager.getState().state,
        clockSyncMonitor
    });

    await app.register(async (authedApp) => {
        authedApp.addHook('preHandler', async (request, reply) => {
            if (request.method === 'OPTIONS') {
                return;
            }
            const pathname = request.url.split('?')[0];
            if (
                pathname === '/health'
                || pathname === '/api/health'
                || pathname === '/api/dashboard/login'
                || pathname === '/api/dashboard/session'
                || pathname === '/ws'
                || pathname === '/wss'
            ) {
                return;
            }
            const sessionId = extractToken(request);
            if (!sessionId || !hasDashboardSession(sessionId)) {
                return reply.status(401).send({ error: 'Unauthorized' });
            }
            if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) {
                if (!isMutatingOriginAllowed(request.headers, allowedOrigins)) {
                    return reply.status(403).send({ error: 'Cross-origin mutation rejected' });
                }
            }
        });

        await registerApiRoutes(authedApp, {
        sessionManager,
        instrumentService,
        accountService,
        streamClient,
        brokerRouter,
        shadowOrderLogger,
        optionChainService,
        historicalCandleService,
        candleAggregator,
        feedHealthManager,
        indicatorSettingsStore,
        accountManager,
        signalManager,
        haHoldManager,
        haHoldRuleStore,
        tickRecorder,
        recordingSession,
        keepAwake,
        algo2Contracts,
        keepChainLive,
        riskManagementService,
        saveStopAll: () => stopAllFile.save(),
        durableOrderStore,
        executionTimelineTracker,
        clockSyncMonitor,
        algoRuleStore,
        verifyDashboardPassword: (password) => verifyDashboardPassword(password, dashboardAuth.record),
        updateDashboardPassword: async (newPassword) => {
            dashboardAuth.record = hashDashboardPassword(newPassword);
            await saveDashboardAuth(dashboardAuth.record);
        },
        createDashboardSession: () => dashboardSessions.create(),
        hasDashboardSession,
        clearDashboardSession: (id) => dashboardSessions.delete(id),
        clearOtherDashboardSessions: (keepId) => dashboardSessions.deleteAllExcept(keepId),
        getConnectionState: () => feedHealthManager.getState().state,
        getWatchlist: () => Array.from(watchlist.values()),
        addToWatchlist: (symbolRef) => {
            watchlist.set(symbolRef.symbol, symbolRef);
            broadcastWatchlist();
            if (Date.now() >= historicalCandleService.rateLimitedUntil) {
                void historicalCandleService.getCandles({
                    exchange: symbolRef.exchange,
                    symboltoken: symbolRef.token,
                    interval: 'ONE_MINUTE',
                    symbol: symbolRef.symbol,
                    allowBroker: true,
                    needed: () => false
                }).catch(() => {});
            }
        },
        removeFromWatchlist: (symbol) => {
            watchlist.delete(symbol);
            deleteLatestTick(symbol);
            broadcastWatchlist();
        },
        getLatestTicks: getLatestTickRecord,
        getLatestTick: (symbol) => latestTicks.get(symbol) || null,
        onOrderExecuted: scheduleAccountSnapshot,
        onModeChanged: (accountId, router) => {
            void handleModeChanged(accountId, router).catch((error) => logError('Mode switch could not be finished', { accountId, error: error?.message }));
        }
        });
    });

    const wsHandler = (socket, req) => authenticateWebSocket(socket, req, {
        isOriginAllowed,
        hasSession: hasDashboardSession,
        upgradeToken: extractToken(req) || parseCookieHeader(req.headers?.cookie)?.dash_auth,
        onAuthed: () => {
            wsClients.add(socket);
            clientChartSubscriptions.set(socket, new Set());
            socket.send(JSON.stringify({
                type: 'bootstrap',
                streamState: feedHealthManager.getState().state,
                feedState: feedHealthManager.getState(),
                recorder: { ...tickRecorder.getState(), keepAwake: keepAwake.getState() },
                watchlist: Array.from(watchlist.values()),
                ticks: getLatestTickRecord(),
                ...(brokerRouter.isPaperMode() ? {} : { accountSnapshot: accountService.getSnapshot() })
            }));
            socket.send(JSON.stringify({ type: 'recording', ...recordingSession.snapshot() }));
        },
        onMessage: (text) => handleClientMessage(socket, text),
        onClose: () => {
            clearChartRetry(socket);
            wsClients.delete(socket);
            const charts = clientChartSubscriptions.get(socket);
            clientChartSubscriptions.delete(socket);
            if (!charts?.size) return;
            keepPricesForAMoment(charts);
        }
    });

    app.get('/ws', { websocket: true }, wsHandler);
    app.get('/wss', { websocket: true }, wsHandler);

    tickRecorder.startClock();
    keepAwake.start();

    // Tick broadcast every 150ms carrying only symbols that changed (delta).
    // Clients merge deltas into the full map they received in `bootstrap`.
    // Previously the whole map (with 10-level depth per symbol) went out every
    // 250ms whether or not anything moved.
    const TICK_BROADCAST_MS = 150;
    let lastFeedSignature = '';
    let lastHeartbeatAt = 0;
    const tickBroadcastTimer = setInterval(() => {
        const now = Date.now();
        for (const [symbol, value] of latestTicks.entries()) {
            const stale = now - value.updatedAt > 10_000;
            if (stale !== value.stale) {
                setLatestTick(symbol, { ...value, stale });
            }
        }
        const feedState = feedHealthManager.getState();
        const feedSignature = `${feedState.state}:${feedState.isStale}`;
        const hasChanges = dirtyTickSymbols.size > 0 || removedTickSymbols.size > 0;
        const heartbeatDue = now - lastHeartbeatAt >= 1_000;
        if (!hasChanges && feedSignature === lastFeedSignature && !heartbeatDue) return;
        lastFeedSignature = feedSignature;
        lastHeartbeatAt = now;

        const changed = {};
        for (const symbol of dirtyTickSymbols) {
            const record = latestTicks.get(symbol);
            if (record) changed[symbol] = record;
        }
        const removed = Array.from(removedTickSymbols);
        dirtyTickSymbols.clear();
        removedTickSymbols.clear();

        const payload = JSON.stringify({
            type: 'ticks',
            delta: true,
            streamState: feedState.state,
            feedState,
            ticks: changed,
            removed,
            serverTime: now
        });
        for (const client of wsClients) {
            if (client.readyState !== 1) continue;
            if (client.bufferedAmount > 1_000_000) {
                // A client this far behind has missed deltas; drop it so it
                // reconnects and receives a fresh full bootstrap snapshot.
                client.terminate();
                wsClients.delete(client);
                clientChartSubscriptions.delete(client);
                continue;
            }
            client.send(payload);
        }
    }, TICK_BROADCAST_MS);

    feedHealthManager.start();
    await instrumentService.init();
    await restoreWatchlist();
    await accountManager.init();
    accountManager.startPolling(30_000);

    // Sync positions & orders with broker on restart BEFORE initializing strategies or accepting new entries!
    await sessionManager.getValidSession().catch((error) => {
        logError('Startup broker session failed', { error: error instanceof Error ? error.message : String(error) });
    });
    await Promise.all([
        resumeOpenOrders('PRIMARY', brokerRouter),
        ...Array.from(accountManager.accounts.values(), (account) => resumeOpenOrders(account.id, account.brokerRouter))
    ]);
    let syncClean = await syncWithBroker({ fresh: true });
    if (realTradesLeft && syncClean) {
        await backToPaperWhenFlat();
        if (brokerRouter.isPaperMode()) syncClean = await syncWithBroker({ fresh: true });
    }
    await signalManager.init();
    await haHoldManager.init();
    setEntriesAllowed(syncClean);
    if (!syncClean) logError('New automated entries stay blocked until the positions of the broker can be read');
    signalManager.startScheduleClock(1_000);
    haHoldManager.startScheduleClock(1_000);

    streamClient.start();
    orderStreamClient.start();
    accountService.start(30_000);

    // Non-blocking NTP/HTTP-Date clock-skew check on startup and every 15 minutes
    void clockSyncMonitor.checkHttpDate().catch(() => {});
    const clockSyncTimer = setInterval(() => {
        void clockSyncMonitor.checkHttpDate().catch(() => {});
    }, 15 * 60_000);
    clockSyncTimer.unref?.();

    const reconciliationTimer = setInterval(() => {
        void syncWithBroker().then((clean) => {
            if (!clean || (signalManager.startupSynced && haHoldManager.startupSynced)) return;
            setEntriesAllowed(true);
            logInfo('The positions of the broker were read; automated entries are allowed again');
        }).catch((error) => logError('Comparison with the broker failed', { error: error?.message }));
    }, 30_000);

    await app.listen({ port: env.PORT, host: '0.0.0.0' });
    logInfo(`Backend listening on ${env.PORT}`, { mode: brokerRouter.getMode(), liveTrading: env.ENABLE_TRADING });

    const shutdown = async (signal) => {
        logInfo(`Shutting down (${signal})`);
        clearInterval(tickBroadcastTimer);
        chartPreload.stop();
        accountManager.stopPolling();
        clearInterval(reconciliationTimer);
        clearInterval(clockSyncTimer);
        signalManager.stopScheduleClock();
        haHoldManager.stopScheduleClock();
        candleAggregator.stopCloseClock();
        tickRecorder.stopClock();
        keepAwake.stop();
        accountService.stop();
        feedHealthManager.stop();
        streamClient.stop();
        orderStreamClient.stop();
        orderFillTracker.stop();
        automationPipeline.stop();
        await recordingSession.stop();
        await Promise.all([
            riskManagementService.save(),
            signalManager.trades.save(),
            haHoldManager.trades.save(),
            paperStateStore.flush(),
            durableOrderStore.flush()
        ]);
        await executionTimelineTracker.flush();
        await tickRecorder.flush();
        await tickRecorder.persistState();
        await indicatorSettingsStore.flush?.();
        await app.close();
        process.exit(0);
    };
    process.once('SIGINT', () => void shutdown('SIGINT'));
    process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

async function handleClientMessage(socket, raw) {
    try {
        const message = JSON.parse(raw);

        // A chart of the recording that is open
        if (message.type === 'recording:subscribe') {
            recordingSession.subscribeChart(String(message.symbol || ''), String(message.interval || 'ONE_MINUTE'));
            return;
        }

        // Chart Subscription Room
        if (message.type === 'chart:subscribe') {
            const interval = message.interval || 'ONE_MINUTE';
            const requested = String(message.symbol || '').trim();
            let symbolRef = requested ? instrumentService.getBySymbol(requested) : null;
            if (!symbolRef && message.symboltoken) {
                symbolRef = instrumentService.getByExchangeToken(message.exchange, message.symboltoken);
            }
            if (!symbolRef && requested && message.symboltoken) {
                symbolRef = {
                    symbol: requested.toUpperCase(),
                    token: String(message.symboltoken),
                    exchange: String(message.exchange || 'NFO').toUpperCase(),
                    exchangeType: String(message.exchange || 'NFO').toUpperCase() === 'BFO' ? 4 : 2,
                    name: requested,
                    instrumentType: requested.endsWith('CE') ? 'OPTIDX' : 'OPTSTK'
                };
            }
            if (!symbolRef) return;

            const canonical = symbolRef.symbol;
            let subs = clientChartSubscriptions.get(socket);
            if (!subs) {
                subs = new Set();
                clientChartSubscriptions.set(socket, subs);
            }
            subs.add(`${canonical}:${interval}`);
            if (requested && requested.toUpperCase() !== canonical.toUpperCase()) {
                subs.add(`${requested}:${interval}`);
            }

            void streamClient.upsertSubscription(symbolRef, 3);
            void publishChart(socket, symbolRef, interval, canonical).catch((error) => {
                logError('Chart history seed failed', { symbol: canonical, interval, error: error instanceof Error ? error.message : String(error) });
            });
            return;
        }

        if (message.type === 'chart:unsubscribe') {
            const { symbol, interval } = message;
            const subs = clientChartSubscriptions.get(socket);
            if (subs && symbol) {
                const closed = new Set();
                const upper = String(symbol).toUpperCase();
                for (const key of Array.from(subs)) {
                    const splitAt = key.lastIndexOf(':');
                    const name = splitAt >= 0 ? key.slice(0, splitAt) : key;
                    const keyInterval = splitAt >= 0 ? key.slice(splitAt + 1) : '';
                    if (name.toUpperCase() !== upper) continue;
                    if (!interval || keyInterval === interval) {
                        subs.delete(key);
                        closed.add(key);
                        clearChartRetry(socket, key);
                    }
                }
                if (closed.size > 0) keepPricesForAMoment(closed);
            }
            return;
        }

        // Watchlist Add
        if (message.type === 'watchlist:add') {
            const symbolRef = instrumentService.getBySymbol(message.symbol);
            if (!symbolRef) return;
            void streamClient.upsertSubscription(symbolRef, message.mode ?? 3);
            watchlist.set(symbolRef.symbol, symbolRef);
            broadcastWatchlist();
            if (Date.now() >= historicalCandleService.rateLimitedUntil) {
                void historicalCandleService.getCandles({
                    exchange: symbolRef.exchange,
                    symboltoken: symbolRef.token,
                    interval: 'ONE_MINUTE',
                    symbol: symbolRef.symbol,
                    allowBroker: true,
                    needed: () => false
                }).catch(() => {});
            }
            return;
        }

        // Watchlist Remove
        if (message.type === 'watchlist:remove') {
            const symbolRef = instrumentService.getBySymbol(message.symbol);
            if (!symbolRef) return;
            watchlist.delete(symbolRef.symbol);
            deleteLatestTick(symbolRef.symbol);
            broadcastWatchlist();
            void syncBrokerSubscriptions();
            return;
        }
        if (message.type === 'ping') {
            if (socket.readyState === 1) socket.send(JSON.stringify({ type: 'pong', serverTime: Date.now() }));
            return;
        }
    } catch {
        // Ignore malformed client messages
    }
}

process.on('uncaughtException', (error) => {
    logError('uncaughtException', { message: error.message, stack: error.stack });
});

process.on('unhandledRejection', (reason) => {
    logError('unhandledRejection', reason);
});

void bootstrap().catch((error) => {
    logError('Fatal bootstrap error', error);
    process.exit(1);
});

signalManager.on('algo:status', (status) => {
    const payload = JSON.stringify(status);
    for (const client of wsClients) {
        if (client.readyState === 1) client.send(payload);
    }
    // Automated entries/exits change positions, P&L and the order book.
    if (status?.lastSignal && ['ENTRY', 'EXIT', 'RISK_EXIT'].includes(status.lastSignal.type)) {
        scheduleAccountSnapshot();
        scheduleSubscriptionSync();
    }
});

haHoldManager.on('haHold:status', (status) => {
    const payload = JSON.stringify(status);
    for (const client of wsClients) {
        if (client.readyState === 1) client.send(payload);
    }
    const eventType = status?.lastEvent?.type || status?.lastSignal?.type;
    if (eventType && ['ENTRY', 'EXIT', 'RISK_EXIT', 'POSITION_CLOSED'].includes(eventType)) {
        scheduleAccountSnapshot();
        scheduleSubscriptionSync();
    }
});

// Whoever closed a position or sent an order: refresh positions, P&L and the needed prices.
function accountMoved() {
    scheduleAccountSnapshot();
    scheduleSubscriptionSync();
}
riskManagementService.on('risk:exit', accountMoved);
accountManager.on('order:ended', accountMoved);

let subscriptionSyncTimer = null;
function scheduleSubscriptionSync() {
    if (subscriptionSyncTimer) return;
    subscriptionSyncTimer = setTimeout(() => {
        subscriptionSyncTimer = null;
        void syncBrokerSubscriptions();
    }, 1_000);
    subscriptionSyncTimer.unref?.();
}

// Open paper positions: keep LTP-driven P&L fresh on every screen.
const paperSnapshotTimer = setInterval(() => {
    if (brokerRouter.isPaperMode() && paperBroker.positions.length > 0 && wsClients.size > 0) {
        scheduleAccountSnapshot();
    }
}, 3_000);
paperSnapshotTimer.unref?.();
