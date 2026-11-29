import Fastify from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import cookie from '@fastify/cookie';
import crypto from 'node:crypto';
import { env, allowedOrigins } from './config.js';
import { SessionManager } from './auth/sessionManager.js';
import { InstrumentMasterService } from './services/instrumentMasterService.js';
import { AccountPollingService } from './services/accountPollingService.js';
import { OptionChainService } from './services/optionChainService.js';
import { SmartStreamClient } from './stream/smartStreamClient.js';
import { registerApiRoutes } from './routes/apiRoutes.js';
import { logError, logInfo } from './logger.js';
import { CandleAggregator } from './stream/candleAggregator.js';
import { HistoricalCandleService } from './services/historicalCandleService.js';
import { FeedHealthManager } from './stream/feedHealthManager.js';
import { IndicatorSettingsStore } from './services/indicatorSettingsStore.js';
import { BrokerRouter, BROKER_MODES } from './broker/brokerAdapter.js';
import { LiveBroker } from './broker/liveBroker.js';
import { PaperBroker } from './broker/paperBroker.js';
import { RiskManagementService } from './services/riskManagementService.js';

const app = Fastify({ logger: false });
const sessionManager = new SessionManager();
const instrumentService = new InstrumentMasterService();
const accountService = new AccountPollingService(sessionManager);

const paperBroker = new PaperBroker();
let brokerRouter;
const liveBroker = new LiveBroker(sessionManager, () => brokerRouter?.isPaperMode?.() ?? true);
brokerRouter = new BrokerRouter({
    paperBroker,
    liveBroker,
    initialMode: env.ENABLE_TRADING ? BROKER_MODES.PAPER : BROKER_MODES.PAPER
});

const candleAggregator = new CandleAggregator();
const historicalCandleService = new HistoricalCandleService(sessionManager, candleAggregator);
const feedHealthManager = new FeedHealthManager();
const indicatorSettingsStore = new IndicatorSettingsStore();
const riskManagementService = new RiskManagementService({
    brokerRouter,
    settingsStore: indicatorSettingsStore,
    accountService
});
const watchlist = new Map();
const latestTicks = new Map();

function getLatestTickRecord() {
    return Object.fromEntries(latestTicks.entries());
}

const optionChainService = new OptionChainService(sessionManager, instrumentService, getLatestTickRecord);
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const dashboardSessions = new Map();
let streamState = 'DISCONNECTED';

const streamClient = new SmartStreamClient(sessionManager, {
    onTick: (symbol, tick) => {
        const key = symbol.symbol;
        latestTicks.set(key, {
            tick,
            updatedAt: Date.now(),
            stale: false
        });
        feedHealthManager.onTickReceived();
        candleAggregator.processTick(symbol, tick);
        paperBroker.updateLtp?.(symbol.symbol, Number(tick?.ltp || 0));
        if (Number(tick?.ltp) > 0) {
            void riskManagementService.processTick(symbol.symbol, Number(tick.ltp));
        }
    },
    onStatus: (state) => {
        streamState = state;
        feedHealthManager.onBrokerStateChange(state);
    },
    onError: (message) => {
        logError(message);
    }
});

const wsClients = new Set();
// Map of WebSocket client -> Set of "SYMBOL:INTERVAL" subscription keys
const clientChartSubscriptions = new Map();

function hasDashboardSession(id) {
    if (!id) return false;
    const expiresAt = dashboardSessions.get(id);
    if (!expiresAt || expiresAt <= Date.now()) {
        dashboardSessions.delete(id);
        return false;
    }
    return true;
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
    const queryToken = request.query?.token;
    if (typeof queryToken === 'string' && queryToken.trim()) return queryToken.trim();
    const cookieToken = request.cookies?.dash_auth;
    if (typeof cookieToken === 'string' && cookieToken.trim()) return cookieToken.trim();
    return null;
}

function broadcastWatchlist() {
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
        const add = (ref) => {
            if (!ref?.token || ref.exchangeType == null) return;
            desired.set(`${ref.exchangeType}:${ref.token}`, ref);
        };
        for (const ref of watchlist.values()) add(ref);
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
candleAggregator.on('candle:update', ({ symbol, interval, candle }) => {
    const key = `${symbol}:${interval}`;
    const payload = JSON.stringify({
        type: 'candle:update',
        symbol,
        interval,
        candle
    });

    for (const [client, subs] of clientChartSubscriptions.entries()) {
        if (client.readyState === 1 && subs.has(key)) {
            client.send(payload);
        }
    }
});

candleAggregator.on('candle:final', ({ symbol, interval, candle }) => {
    const key = `${symbol}:${interval}`;
    const payload = JSON.stringify({
        type: 'candle:final',
        symbol,
        interval,
        candle
    });

    for (const [client, subs] of clientChartSubscriptions.entries()) {
        if (client.readyState === 1 && subs.has(key)) {
            client.send(payload);
        }
    }
});

// Wire Feed Health state transitions
feedHealthManager.on('state:change', (event) => {
    const state = feedHealthManager.getState();
    const payload = JSON.stringify({
        type: 'feed:status',
        feedState: state
    });
    for (const client of wsClients) {
        if (client.readyState === 1) {
            client.send(payload);
        }
    }
});

// Broadcast account updates over WebSocket to eliminate REST polling
accountService.on('snapshot', (snapshot) => {
    const payload = JSON.stringify({
        type: 'account:snapshot',
        snapshot
    });
    for (const client of wsClients) {
        if (client.readyState === 1) {
            client.send(payload);
        }
    }
});

// Gap reconciliation on broker reconnect
feedHealthManager.on('reconnected', async () => {
    const activeSubKeys = new Set();
    for (const subs of clientChartSubscriptions.values()) {
        for (const sub of subs) {
            activeSubKeys.add(sub);
        }
    }

    for (const subKey of activeSubKeys) {
        const [symbol, interval] = subKey.split(':');
        const symbolRef = instrumentService.getBySymbol(symbol);
        if (!symbolRef) continue;

        try {
            const result = await historicalCandleService.getCandles({
                exchange: symbolRef.exchange,
                symboltoken: symbolRef.token,
                interval,
                symbol
            });

            if (result.ok && Array.isArray(result.candles)) {
                const payload = JSON.stringify({
                    type: 'chart:reconciled',
                    symbol,
                    interval,
                    candles: result.candles
                });

                for (const [client, subs] of clientChartSubscriptions.entries()) {
                    if (client.readyState === 1 && subs.has(subKey)) {
                        client.send(payload);
                    }
                }
            }
        } catch (err) {
            logError('Reconciliation candle fetch failed', { symbol, interval, err });
        }
    }
});

function isOriginAllowed(origin) {
    if (!origin) return true;
    const clean = origin.trim().replace(/\/+$/, '');
    if (allowedOrigins.includes(clean) || allowedOrigins.includes('*')) {
        return true;
    }
    if (/^https?:\/\/localhost(:\d+)?$/i.test(clean)) return true;
    if (/^https?:\/\/127\.0\.0\.1(:\d+)?$/i.test(clean)) return true;
    if (clean === 'https://p001-78zy.vercel.app') {
        return true;
    }
    return false;
}

async function bootstrap() {
    await candleAggregator.init();

    // Private Network Access (PNA) hook for Chromium browsers (when HTTPS public origin calls localhost)
    app.addHook('onRequest', async (request, reply) => {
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

    app.addHook('preHandler', async (request, reply) => {
        if (request.method === 'OPTIONS') {
            return;
        }
        const pathname = request.url.split('?')[0];
        if (
            pathname === '/api/health'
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
    });

    await registerApiRoutes(app, {
        sessionManager,
        instrumentService,
        accountService,
        streamClient,
        brokerRouter,
        optionChainService,
        historicalCandleService,
        candleAggregator,
        feedHealthManager,
        indicatorSettingsStore,
        riskManagementService,
        verifyDashboardPassword: (password) => {
            const a = crypto.createHash('sha256').update(String(password)).digest();
            const b = crypto.createHash('sha256').update(String(env.DASHBOARD_PASSWORD || '')).digest();
            return crypto.timingSafeEqual(a, b);
        },
        createDashboardSession: () => {
            const sessionId = crypto.randomUUID();
            dashboardSessions.set(sessionId, Date.now() + SESSION_TTL_MS);
            return sessionId;
        },
        hasDashboardSession,
        clearDashboardSession: (id) => {
            dashboardSessions.delete(id);
        },
        getConnectionState: () => feedHealthManager.getState().state,
        getWatchlist: () => Array.from(watchlist.values()),
        addToWatchlist: (symbolRef) => {
            watchlist.set(symbolRef.symbol, symbolRef);
            broadcastWatchlist();
        },
        removeFromWatchlist: (symbol) => {
            watchlist.delete(symbol);
            latestTicks.delete(symbol);
            broadcastWatchlist();
        },
        getLatestTicks: getLatestTickRecord
    });

    const wsHandler = (socket, req) => {
        const token = extractToken(req) || parseCookieHeader(req.headers?.cookie)?.dash_auth;

        if (!token || !hasDashboardSession(token)) {
            socket.close(1008, 'Unauthorized');
            return;
        }

        wsClients.add(socket);
        clientChartSubscriptions.set(socket, new Set());

        socket.on('close', () => {
            wsClients.delete(socket);
            clientChartSubscriptions.delete(socket);
            void syncBrokerSubscriptions();
        });

        socket.on('message', (raw) => {
            handleClientMessage(socket, raw.toString());
        });

        // Initial bootstrap payload
        socket.send(JSON.stringify({
            type: 'bootstrap',
            streamState: feedHealthManager.getState().state,
            feedState: feedHealthManager.getState(),
            watchlist: Array.from(watchlist.values()),
            ticks: getLatestTickRecord(),
            accountSnapshot: accountService.getSnapshot()
        }));
    };

    app.get('/ws', { websocket: true }, wsHandler);
    app.get('/wss', { websocket: true }, wsHandler);

    // 250ms periodic tick broadcast for live watchlist & status
    setInterval(() => {
        const now = Date.now();
        for (const [symbol, value] of latestTicks.entries()) {
            const stale = now - value.updatedAt > 10_000;
            if (stale !== value.stale) {
                latestTicks.set(symbol, { ...value, stale });
            }
        }
        const payload = JSON.stringify({
            type: 'ticks',
            streamState: feedHealthManager.getState().state,
            feedState: feedHealthManager.getState(),
            ticks: getLatestTickRecord(),
            serverTime: now
        });
        for (const client of wsClients) {
            if (client.readyState !== 1) continue;
            if (client.bufferedAmount > 1_000_000) {
                client.terminate();
                wsClients.delete(client);
                clientChartSubscriptions.delete(client);
                continue;
            }
            client.send(payload);
        }
    }, 250);

    feedHealthManager.start();
    await instrumentService.init();

    // Pre-populate popular liquid stocks in watchlist so chart immediately opens with data
    const defaultSymbols = ['SBIN-EQ', 'INFY-EQ', 'RELIANCE-EQ', 'TCS-EQ', 'HDFCBANK-EQ'];
    for (const sym of defaultSymbols) {
        const ref = instrumentService.getBySymbol(sym);
        if (ref) {
            watchlist.set(ref.symbol, ref);
            void streamClient.upsertSubscription(ref, 3);
        }
    }

    await sessionManager.getValidSession();
    streamClient.start();
    accountService.start(30_000);

    await app.listen({ port: env.PORT, host: '0.0.0.0' });
    logInfo(`Backend listening on ${env.PORT}`);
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

            const result = await historicalCandleService.getCandles({
                exchange: symbolRef.exchange,
                symboltoken: symbolRef.token,
                interval,
                symbol: canonical
            });

            if (socket.readyState === 1) {
                socket.send(JSON.stringify({
                    type: 'chart:init',
                    symbol: canonical,
                    interval,
                    candles: result.candles || [],
                    message: result.message || null,
                    stale: result.stale ?? false
                }));
            }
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
                    if (!interval || keyInterval === interval) subs.delete(key);
                }
            }
            void syncBrokerSubscriptions();
            return;
        }

        // Watchlist Add
        if (message.type === 'watchlist:add') {
            const symbolRef = instrumentService.getBySymbol(message.symbol);
            if (!symbolRef) return;
            void streamClient.upsertSubscription(symbolRef, message.mode ?? 3);
            watchlist.set(symbolRef.symbol, symbolRef);
            broadcastWatchlist();
            return;
        }

        // Watchlist Remove
        if (message.type === 'watchlist:remove') {
            const symbolRef = instrumentService.getBySymbol(message.symbol);
            if (!symbolRef) return;
            watchlist.delete(symbolRef.symbol);
            latestTicks.delete(symbolRef.symbol);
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
    process.exitCode = 1;
});
