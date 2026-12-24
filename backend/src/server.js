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
import { HistoricalCandleService, chartCandleLimit } from './services/historicalCandleService.js';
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
import { AlgoRuleStore } from './accounts/algoRuleStore.js';
import { buildPaperSnapshot } from './services/paperSnapshot.js';
import { AutomationPipeline } from './automation/automationPipeline.js';
import { TickRecorder } from './stream/tickRecorder.js';
import { OrderFillTracker, unwrapOrderUpdate } from './services/orderFillTracker.js';
import { ExecutionTimelineTracker } from './services/executionTimelineTracker.js';
import { ClockSyncMonitor } from './services/clockSyncMonitor.js';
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
const accountManager = new MultiAccountManager({
    store: accountStore,
    initialMode: 'PAPER',
    feedStateProvider: () => feedHealthManager?.getState?.() || { state: 'DISCONNECTED' }
});
const instrumentService = new InstrumentMasterService();
let brokerRouter;
const accountService = new AccountPollingService(sessionManager, () => !(brokerRouter?.isPaperMode?.() ?? true));

const feedHealthManager = new FeedHealthManager();

const paperBroker = new PaperBroker(env.PAPER_TRADING_COINS, { instrumentService });
const liveBroker = new LiveBroker(
    sessionManager,
    () => brokerRouter?.isPaperMode?.() ?? true,
    () => env.ENABLE_TRADING,
    () => feedHealthManager.getState(),
    { maxQty: env.MAX_ORDER_QTY, maxValue: env.MAX_ORDER_VALUE, instrumentService }
);
const shadowOrderLogger = new ShadowOrderLogger({
    enabled: env.SHADOW_MODE,
    liveBroker
});
brokerRouter = new BrokerRouter({
    paperBroker,
    liveBroker,
    shadowLogger: shadowOrderLogger,
    // Always start in paper mode; switching to live needs an explicit confirmation.
    initialMode: BROKER_MODES.PAPER
});

const candleAggregator = new CandleAggregator();
const historicalCandleService = new HistoricalCandleService(sessionManager, candleAggregator);
const indicatorSettingsStore = new IndicatorSettingsStore();

const riskManagementService = new RiskManagementService({
    brokerRouter,
    settingsStore: indicatorSettingsStore,
    accountService,
    accountManager,
    maxQty: env.MAX_ORDER_QTY,
    maxValue: env.MAX_ORDER_VALUE,
    instrumentService,
    getLiveLtp: (symbol) => Number(latestTicks.get(symbol)?.tick?.ltp) || 0
});
const durableOrderStore = new DurableOrderStore();
const executionTimelineTracker = new ExecutionTimelineTracker();
const clockSyncMonitor = new ClockSyncMonitor({
    onAlert: (alert) => {
        logError('Clock drift warning', alert);
        riskManagementService.record('CLOCK_DRIFT_WARNING', alert.message, alert);
    }
});
accountManager.setDurableOrderStore(durableOrderStore);
accountManager.setOrderLimits({ maxQty: env.MAX_ORDER_QTY, maxValue: env.MAX_ORDER_VALUE });
accountManager.setSlippageLimits({ maxSlippagePct: env.MAX_SLIPPAGE_PCT, maxSlippagePts: env.MAX_SLIPPAGE_PTS });
accountManager.setTimelineTracker(executionTimelineTracker);
riskManagementService.setOrderStore(durableOrderStore);
riskManagementService.setSlippageLimits({ maxSlippagePct: env.MAX_SLIPPAGE_PCT, maxSlippagePts: env.MAX_SLIPPAGE_PTS });
riskManagementService.setTimelineTracker(executionTimelineTracker);
const brokerReconciliationService = new BrokerReconciliationService({
    brokerRouter,
    orderStore: durableOrderStore,
    riskService: riskManagementService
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
        tickRecorder.pinContract(ref);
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
const haHoldRuleStore = new HaHoldRuleStore(undefined, {
    defaultRiskProvider: () => indicatorSettingsStore.getSettings?.('default', 'default')?.settings?.risk || null
});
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
        recorder: state || tickRecorder.getState()
    });
    for (const client of wsClients) {
        if (client.readyState === 1) client.send(payload);
    }
}

// Auto-records 09:15-15:30 IST every opened contract (option chain, CE, PE, charts, watchlist),
// surviving browser tab close, refresh, screen lock, and feed reconnects.
const tickRecorder = new TickRecorder({
    dir: path.join(process.cwd(), '.data', 'ticks'),
    enabled: env.TICK_RECORD,
    autoMarketHours: true,
    stateFile: path.join(process.cwd(), '.data', 'recorder-state.json'),
    onStatusChange: (state) => broadcastRecorderStatus(state)
});
tickRecorder.feedState = feedHealthManager.getState().state;
const automationPipeline = new AutomationPipeline({
    candleAggregator,
    signalManager,
    extraManagers: [haHoldManager],
    riskService: riskManagementService,
    tickRecorder
}).start();
// Live entries: the broker's average fill price replaces the interim entry price (order stream, else fast 200ms->500ms->1000ms poll).
const orderFillTracker = new OrderFillTracker({
    riskService: riskManagementService,
    timelineTracker: executionTimelineTracker,
    initialPollMs: 200,
    getRouter: (accountId) => (accountId && accountId !== 'PRIMARY'
        ? accountManager.accounts.get(accountId)?.brokerRouter
        : brokerRouter) || null
});
accountManager.setFillTracker(orderFillTracker);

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
        // Angel nests the order under `orderData`; the fill tracker and the order store read it flat.
        orderFillTracker.handleOrderUpdate(update);
        const flat = unwrapOrderUpdate(update) || update;
        void durableOrderStore.applyOrderUpdate(flat).then((intent) => {
            if (!intent) return;
            // Risk tracking already netted this order when it was placed; the broker's
            // position book now has the real fill, so reconcile against it.
            const status = String(intent.status).toUpperCase();
            if (status === 'COMPLETE' || status === 'REJECTED' || status === 'CANCELLED') {
                void brokerReconciliationService.reconcile();
            }
            const payload = JSON.stringify({ type: 'order:update', order: intent, update });
            for (const client of wsClients) {
                if (client.readyState === 1) client.send(payload);
            }
            void publishAccountSnapshot();
        });
    }
});

const wsClients = new Set();
// Map of WebSocket client -> Set of "SYMBOL:INTERVAL" subscription keys
const clientChartSubscriptions = new Map();
const chartRetryTimers = new Map();
const CHART_MAX_RETRIES = 30;
const CHART_RETRY_MAX_MS = 60_000;
const dashboardAuth = { record: null };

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

function publishChart(socket, symbolRef, interval, canonical, { allowBroker = true, retryCount = 0 } = {}) {
    const key = `${canonical}:${interval}`;
    clearChartRetry(socket, key);
    const send = (payload) => {
        if (socket.readyState === 1) socket.send(JSON.stringify(payload));
    };
    const local = localChartCandles(canonical, interval);
    automationPipeline.compareChartCandles(canonical, interval, local, 'chart (live history)');
    if (local.length > 0 && retryCount === 0) {
        send({
            type: 'chart:init',
            symbol: canonical,
            interval,
            candles: local,
            stale: false,
            source: 'websocket',
            message: null
        });
    }
    return historicalCandleService.getCandles({
        exchange: symbolRef?.exchange,
        symboltoken: symbolRef?.token,
        interval,
        symbol: canonical,
        allowBroker
    }).then((result) => {
        const candles = Array.isArray(result?.candles) ? result.candles.slice(-chartCandleLimit(interval)) : [];
        // Debug check: the chart must show the closed candles the automation judged (logged loudly if not).
        automationPipeline.compareChartCandles(canonical, interval, candles, `chart (${result?.source || 'history'})`);
        if (candles.length > 0 && (candles.length > local.length || result.source === 'broker-once' || result.source === 'disk')) {
            send({
                type: 'chart:init',
                symbol: canonical,
                interval,
                candles,
                stale: Boolean(result.stale),
                source: result.source || 'disk',
                message: result.message || null
            });
        } else if (local.length === 0) {
            send({
                type: 'chart:init',
                symbol: canonical,
                interval,
                candles: [],
                stale: true,
                source: 'websocket',
                message: result?.message || 'Waiting for broker history (retrying). Live candles build from ticks meanwhile.'
            });
        }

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
        // Symbols picked for recording keep ticking while recording is on.
        for (const inst of tickRecorder.getPinnedInstruments()) add(inst);
        for (const pos of riskManagementService.positions.values()) {
            add({ symbol: pos.symbol, token: pos.token, exchange: pos.exchange });
        }
        for (const pos of paperBroker.positions) {
            add({ symbol: pos.tradingsymbol, token: pos.symboltoken, exchange: pos.exchange });
        }
        // Pending paper LIMIT orders fill from ticks.
        for (const order of paperBroker.orders) {
            if (order.status === 'trigger pending') {
                add({ symbol: order.tradingsymbol, token: order.symboltoken, exchange: order.exchange });
            }
        }
        for (const subs of clientChartSubscriptions.values()) {
            for (const key of subs) {
                const splitAt = key.lastIndexOf(':');
                const name = splitAt >= 0 ? key.slice(0, splitAt) : key;
                add(instrumentService.getBySymbol(name));
            }
        }
        for (const sub of streamClient.getSubscriptions()) {
            const key = `${sub.symbol.exchangeType}:${sub.symbol.token}`;
            if (!desired.has(key)) await streamClient.removeSubscription(sub.symbol);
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

// Wire Feed Health state transitions (also drives Recorder 'Recording'/'Reconnecting' & gap logging)
feedHealthManager.on('state:change', () => {
    const state = feedHealthManager.getState();
    tickRecorder.recordFeedState(state.state, Date.now());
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
        broadcastAccountPayload(await buildPaperSnapshot(brokerRouter, env.PAPER_TRADING_COINS));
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
            void publishChart(client, symbolRef, interval, symbol, { allowBroker: false });
        }
    }
    void durableOrderStore.reconcileAll(() => brokerRouter.getOrderBook()).catch((error) => {
        logError('Order reconciliation failed', { error: error instanceof Error ? error.message : String(error) });
    });
    void brokerReconciliationService.reconcile().catch((error) => {
        logError('Reconnect broker reconciliation failed', { error: error instanceof Error ? error.message : String(error) });
    });
});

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
    if (tickRecorder.enabled) {
        logInfo('Tick recording is on: raw ticks go to .data/ticks/<SYMBOL>-<date>.jsonl', {
            pinned: tickRecorder.pinned.map((p) => p.symbol)
        });
    }
    await candleAggregator.init();
    // Close candles on the clock so candle-close rules fire at the exact close.
    candleAggregator.startCloseClock();
    // Gate new entries until startup broker sync completes (exits keep working)
    signalManager.setStartupSynced(false);
    haHoldManager.setStartupSynced(false);
    await riskManagementService.init();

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
        syncSubscriptions: () => scheduleSubscriptionSync(),
        riskManagementService,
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
            tickRecorder.pinContract(symbolRef);
            broadcastWatchlist();
            if (Date.now() >= historicalCandleService.rateLimitedUntil) {
                void historicalCandleService.getCandles({
                    exchange: symbolRef.exchange,
                    symboltoken: symbolRef.token,
                    interval: 'ONE_MINUTE',
                    symbol: symbolRef.symbol,
                    allowBroker: true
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
        onOrderExecuted: scheduleAccountSnapshot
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
                recorder: tickRecorder.getState(),
                watchlist: Array.from(watchlist.values()),
                ticks: getLatestTickRecord(),
                ...(brokerRouter.isPaperMode() ? {} : { accountSnapshot: accountService.getSnapshot() })
            }));
        },
        onMessage: (text) => handleClientMessage(socket, text),
        onClose: () => {
            clearChartRetry(socket);
            wsClients.delete(socket);
            clientChartSubscriptions.delete(socket);
            void syncBrokerSubscriptions();
        }
    });

    app.get('/ws', { websocket: true }, wsHandler);
    app.get('/wss', { websocket: true }, wsHandler);

    // Market-hours clock: at 09:15 IST automatically subscribe all pinned contracts;
    // at 15:30 IST flush buffered ticks cleanly and broadcast status.
    tickRecorder.startMarketHoursClock((phase) => {
        if (phase === 'OPEN') {
            scheduleSubscriptionSync();
        }
        broadcastRecorderStatus();
    }, 15_000);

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
    const startupSync = await brokerReconciliationService.reconcile().catch((error) => {
        logError('Startup broker reconciliation failed', { error: error instanceof Error ? error.message : String(error) });
        return { errors: { startup: error instanceof Error ? error.message : String(error) } };
    });
    const syncClean = !startupSync?.errors || Object.keys(startupSync.errors).length === 0;
    await signalManager.init();
    await haHoldManager.init();
    signalManager.setStartupSynced(syncClean);
    haHoldManager.setStartupSynced(syncClean);
    if (!syncClean) {
        logError('Startup broker sync had errors; new automated entries stay blocked until clean reconciliation', { errors: startupSync.errors });
    }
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
        void brokerReconciliationService.reconcile().then((snap) => {
            if ((!signalManager.startupSynced || !haHoldManager.startupSynced) && snap && Object.keys(snap.errors || {}).length === 0) {
                signalManager.setStartupSynced(true);
                haHoldManager.setStartupSynced(true);
                logInfo('Broker reconciliation succeeded; automated entries unlocked');
            }
        });
    }, 30_000);

    await app.listen({ port: env.PORT, host: '0.0.0.0' });
    logInfo(`Backend listening on ${env.PORT}`, { mode: brokerRouter.getMode(), liveTrading: env.ENABLE_TRADING });

    const shutdown = async (signal) => {
        logInfo(`Shutting down (${signal})`);
        clearInterval(tickBroadcastTimer);
        accountManager.stopPolling();
        clearInterval(reconciliationTimer);
        clearInterval(clockSyncTimer);
        signalManager.stopScheduleClock();
        haHoldManager.stopScheduleClock();
        candleAggregator.stopCloseClock();
        tickRecorder.stopMarketHoursClock();
        accountService.stop();
        feedHealthManager.stop();
        streamClient.stop();
        orderStreamClient.stop();
        orderFillTracker.stop();
        automationPipeline.stop();
        await durableOrderStore.flush();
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

            // Auto-pin every opened chart contract for 09:15-15:30 IST backend recording (survives tab close/refresh)
            tickRecorder.pinContract(symbolRef);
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
                const upper = String(symbol).toUpperCase();
                for (const key of Array.from(subs)) {
                    const splitAt = key.lastIndexOf(':');
                    const name = splitAt >= 0 ? key.slice(0, splitAt) : key;
                    const keyInterval = splitAt >= 0 ? key.slice(splitAt + 1) : '';
                    if (name.toUpperCase() !== upper) continue;
                    if (!interval || keyInterval === interval) {
                        subs.delete(key);
                        clearChartRetry(socket, key);
                    }
                }
            }
            void syncBrokerSubscriptions();
            return;
        }

        // Watchlist Add
        if (message.type === 'watchlist:add') {
            const symbolRef = instrumentService.getBySymbol(message.symbol);
            if (!symbolRef) return;
            tickRecorder.pinContract(symbolRef);
            void streamClient.upsertSubscription(symbolRef, message.mode ?? 3);
            watchlist.set(symbolRef.symbol, symbolRef);
            broadcastWatchlist();
            if (Date.now() >= historicalCandleService.rateLimitedUntil) {
                void historicalCandleService.getCandles({
                    exchange: symbolRef.exchange,
                    symboltoken: symbolRef.token,
                    interval: 'ONE_MINUTE',
                    symbol: symbolRef.symbol,
                    allowBroker: true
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

// Dedicated per-trade event hooks ensure every BUY and SELL (including simultaneous CE+PE exits) is recorded cleanly.
signalManager.on('trade:recorded', (row) => {
    tickRecorder.recordTradeEvent(row);
});

haHoldManager.on('trade:recorded', (row) => {
    tickRecorder.recordTradeEvent(row);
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

// Stop-loss, CTC, profit-lock and universal exits are placed by the risk
// service directly; refresh positions / P&L for those too.
riskManagementService.on('risk:force_exit', () => scheduleAccountSnapshot());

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

try {
        const execSettings = JSON.parse(await readFile(path.join(process.cwd(), '.data', 'execution-settings.json'), 'utf8'));
        if (execSettings && (execSettings.maxSlippagePct != null || execSettings.maxSlippagePts != null)) {
            accountManager.setSlippageLimits(execSettings);
            riskManagementService.setSlippageLimits(execSettings);
        }
    } catch (error) {
        if (error?.code !== 'ENOENT') logError('Saved execution slippage settings could not be restored', { error: error?.message });
    }

try {
        const paperSettings = JSON.parse(await readFile(path.join(process.cwd(), '.data', 'paper-settings.json'), 'utf8'));
        if (Number(paperSettings?.startingCoins) > 0) {
            await paperBroker.setCapital(Number(paperSettings.startingCoins));
        }
    } catch (error) {
        if (error?.code !== 'ENOENT') logError('Saved paper capital could not be restored', { error: error?.message });
    }
