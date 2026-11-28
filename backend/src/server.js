import Fastify from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import cookie from '@fastify/cookie';
import crypto from 'node:crypto';
import { env, allowedOrigins } from './config.js';
import { SessionManager } from './auth/sessionManager.js';
import { InstrumentMasterService } from './services/instrumentMasterService.js';
import { AccountPollingService } from './services/accountPollingService.js';
import { IpoService } from './services/ipoService.js';
import { OptionChainService } from './services/optionChainService.js';
import { SmartStreamClient } from './stream/smartStreamClient.js';
import { registerApiRoutes } from './routes/apiRoutes.js';
import { logError, logInfo } from './logger.js';
import { CandleAggregator } from './stream/candleAggregator.js';
import { HistoricalCandleService } from './services/historicalCandleService.js';
import { FeedHealthManager } from './stream/feedHealthManager.js';
import { PositionGuardService } from './services/positionGuardService.js';
import { RiskStore } from './services/riskStore.js';
import { IndicatorSettingsStore } from './services/indicatorSettingsStore.js';

const app = Fastify({ logger: false });
const sessionManager = new SessionManager();
const instrumentService = new InstrumentMasterService();
const accountService = new AccountPollingService(sessionManager);
const ipoService = new IpoService();
const candleAggregator = new CandleAggregator();
const historicalCandleService = new HistoricalCandleService(sessionManager, candleAggregator);
const feedHealthManager = new FeedHealthManager();
const riskStore = new RiskStore();
const indicatorSettingsStore = new IndicatorSettingsStore();
const positionGuardService = new PositionGuardService(sessionManager, instrumentService, riskStore, {
    accountId: env.ANGELONE_CLIENT_CODE || 'default',
    strategyId: 'default'
});

const watchlist = new Map();
const latestTicks = new Map();

function getLatestTickRecord() {
    return Object.fromEntries(latestTicks.entries());
}

const optionChainService = new OptionChainService(sessionManager, instrumentService, getLatestTickRecord);
const dashboardSessions = new Set();
let streamState = 'DISCONNECTED';

const streamClient = new SmartStreamClient(sessionManager, {
    onTick: (symbol, tick) => {
        const key = symbol.symbol;
        watchlist.set(key, symbol);
        latestTicks.set(key, {
            tick,
            updatedAt: Date.now(),
            stale: false
        });
        feedHealthManager.onTickReceived();
        candleAggregator.processTick(symbol, tick);
        positionGuardService.onTick(symbol, tick);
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

function broadcastWatchlist() {
    const payload = JSON.stringify({
        type: 'watchlist',
        watchlist: Array.from(watchlist.values())
    });
    for (const client of wsClients) {
        if (client.readyState === 1) client.send(payload);
    }
}

function authTokenFromHeader(header) {
    if (!header) return null;
    const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : header;
    return token.trim() || null;
}

function extractToken(request) {
    if (!request) return null;
    if (request.cookies?.dash_auth) return request.cookies.dash_auth;
    const authHeader = request.headers?.authorization;
    if (authHeader) {
        const parsed = authTokenFromHeader(authHeader);
        if (parsed) return parsed;
    }
    if (request.query?.token) return request.query.token;
    if (request.url && request.url.includes('?')) {
        try {
            return new URL(request.url, 'http://localhost').searchParams.get('token');
        } catch {
            // ignore malformed URL
        }
    }
    if (request.raw?.url && request.raw.url.includes('?')) {
        try {
            return new URL(request.raw.url, 'http://localhost').searchParams.get('token');
        } catch {
            // ignore malformed URL
        }
    }
    return null;
}

function parseCookieHeader(cookieHeader) {
    if (!cookieHeader) return {};
    return Object.fromEntries(cookieHeader
        .split(';')
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
            const idx = part.indexOf('=');
            if (idx <= 0) return [part, ''];
            return [part.slice(0, idx), decodeURIComponent(part.slice(idx + 1))];
        }));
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
    positionGuardService.onFeedStateChange(state);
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

function broadcastRiskEvent(type, data) {
    const payload = JSON.stringify({ type, ...data });
    for (const client of wsClients) {
        if (client.readyState === 1) client.send(payload);
    }
}

positionGuardService.on('risk:status', (status) => {
    broadcastRiskEvent('risk:status', { status });
});

positionGuardService.on('risk:log', (log) => {
    broadcastRiskEvent('risk:log', { log });
});

positionGuardService.on('risk:alert', (alert) => {
    broadcastRiskEvent('risk:alert', { alert });
});

positionGuardService.on('risk:universal_exit', (data) => {
    broadcastRiskEvent('risk:universal_exit', data);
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

// Broadcast Cost-to-Cost (C2C) and Stop-Loss auto-exit events
positionGuardService.on('guard:c2c_activated', (data) => {
    const payload = JSON.stringify({ type: 'guard:event', event: 'c2c_activated', ...data });
    for (const client of wsClients) {
        if (client.readyState === 1) client.send(payload);
    }
});

positionGuardService.on('guard:closed', (data) => {
    const payload = JSON.stringify({ type: 'guard:event', event: 'closed', ...data });
    for (const client of wsClients) {
        if (client.readyState === 1) client.send(payload);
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
    if (clean === 'https://p001-78zy.vercel.app' || /^https:\/\/[a-z0-9-]+(\.vercel\.app)$/i.test(clean)) {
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
        if (!sessionId || !dashboardSessions.has(sessionId)) {
            return reply.status(401).send({ error: 'Unauthorized' });
        }
    });

    await registerApiRoutes(app, {
        sessionManager,
        instrumentService,
        accountService,
        streamClient,
        ipoService,
        optionChainService,
        historicalCandleService,
        candleAggregator,
        feedHealthManager,
        positionGuardService,
        indicatorSettingsStore,
        verifyDashboardPassword: (password) => password === env.DASHBOARD_PASSWORD,
        createDashboardSession: () => {
            const sessionId = crypto.randomUUID();
            dashboardSessions.add(sessionId);
            return sessionId;
        },
        hasDashboardSession: (id) => Boolean(id && dashboardSessions.has(id)),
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

        if (!token || !dashboardSessions.has(token)) {
            socket.close(1008, 'Unauthorized');
            return;
        }

        wsClients.add(socket);
        clientChartSubscriptions.set(socket, new Set());

        socket.on('close', () => {
            wsClients.delete(socket);
            clientChartSubscriptions.delete(socket);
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
            accountSnapshot: accountService.getSnapshot(),
            riskStatus: positionGuardService.getRiskStatus()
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
            void streamClient.removeSubscription(symbolRef);
            watchlist.delete(symbolRef.symbol);
            latestTicks.delete(symbolRef.symbol);
            broadcastWatchlist();
        }
    } catch {
        // Ignore malformed client messages
    }
}

process.on('uncaughtException', (error) => {
    logError('uncaughtException', { message: error.message, stack: error.stack });
    streamClient.start();
});

process.on('unhandledRejection', (reason) => {
    logError('unhandledRejection', reason);
    streamClient.start();
});

void bootstrap().catch((error) => {
    logError('Fatal bootstrap error', error);
    process.exitCode = 1;
});
