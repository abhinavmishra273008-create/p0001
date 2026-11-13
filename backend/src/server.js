import Fastify from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import cookie from '@fastify/cookie';
import crypto from 'node:crypto';
import { env } from './config.js';
import { SessionManager } from './auth/sessionManager.js';
import { InstrumentMasterService } from './services/instrumentMasterService.js';
import { AccountPollingService } from './services/accountPollingService.js';
import { IpoService } from './services/ipoService.js';
import { SmartStreamClient } from './stream/smartStreamClient.js';
import { registerApiRoutes } from './routes/apiRoutes.js';
import { logError, logInfo } from './logger.js';
const app = Fastify({ logger: false });
const sessionManager = new SessionManager();
const instrumentService = new InstrumentMasterService();
const accountService = new AccountPollingService(sessionManager);
const ipoService = new IpoService();
const watchlist = new Map();
const latestTicks = new Map();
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
    },
    onStatus: (state) => {
        streamState = state;
    },
    onError: (message) => {
        logError(message);
    }
});
const wsClients = new Set();
function getLatestTickRecord() {
    return Object.fromEntries(latestTicks.entries());
}
function authTokenFromHeader(header) {
    if (!header) {
        return null;
    }
    const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : header;
    return token.trim() || null;
}
function parseCookieHeader(cookieHeader) {
    if (!cookieHeader) {
        return {};
    }
    return Object.fromEntries(cookieHeader
        .split(';')
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
        const idx = part.indexOf('=');
        if (idx <= 0) {
            return [part, ''];
        }
        return [part.slice(0, idx), decodeURIComponent(part.slice(idx + 1))];
    }));
}
async function bootstrap() {
    await app.register(cors, {
        credentials: true,
        origin: (origin, cb) => {
            if (!origin || origin === env.FRONTEND_ORIGIN) {
                cb(null, true);
                return;
            }
            cb(new Error('CORS blocked'), false);
        }
    });
    await app.register(websocket);
    await app.register(cookie, {
        secret: env.COOKIE_SECRET
    });
    app.addHook('preHandler', async (request, reply) => {
        if (request.url === '/api/health' || request.url === '/api/dashboard/login') {
            return;
        }
        const sessionId = request.cookies.dash_auth;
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
        verifyDashboardPassword: (password) => password === env.DASHBOARD_PASSWORD,
        createDashboardSession: () => {
            const sessionId = crypto.randomUUID();
            dashboardSessions.add(sessionId);
            return sessionId;
        },
        clearDashboardSession: (id) => {
            dashboardSessions.delete(id);
        },
        getConnectionState: () => streamState,
        getWatchlist: () => Array.from(watchlist.values()),
        getLatestTicks: getLatestTickRecord
    });
    app.get('/ws', { websocket: true }, (socket, req) => {
        const cookies = parseCookieHeader(req.headers.cookie);
        if (!cookies.dash_auth || !dashboardSessions.has(cookies.dash_auth)) {
            socket.close(1008, 'Unauthorized');
            return;
        }
        wsClients.add(socket);
        socket.on('close', () => {
            wsClients.delete(socket);
        });
        socket.on('message', (raw) => {
            handleClientMessage(raw.toString());
        });
        socket.send(JSON.stringify({
            type: 'bootstrap',
            streamState,
            watchlist: Array.from(watchlist.values()),
            ticks: getLatestTickRecord()
        }));
    });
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
            streamState,
            ticks: getLatestTickRecord(),
            serverTime: now
        });
        for (const client of wsClients) {
            if (client.readyState !== 1) {
                continue;
            }
            if (client.bufferedAmount > 1_000_000) {
                client.terminate();
                wsClients.delete(client);
                continue;
            }
            client.send(payload);
        }
    }, 250);
    await instrumentService.init();
    await sessionManager.getValidSession();
    streamClient.start();
    accountService.start(10_000);
    await app.listen({ port: env.PORT, host: '0.0.0.0' });
    logInfo(`Backend listening on ${env.PORT}`);
}
function handleClientMessage(raw) {
    try {
        const message = JSON.parse(raw);
        if (message.type === 'watchlist:add') {
            const symbolRef = instrumentService.getBySymbol(message.symbol);
            if (!symbolRef) {
                return;
            }
            void streamClient.upsertSubscription(symbolRef, message.mode ?? 3);
            watchlist.set(symbolRef.symbol, symbolRef);
            return;
        }
        if (message.type === 'watchlist:remove') {
            const symbolRef = instrumentService.getBySymbol(message.symbol);
            if (!symbolRef) {
                return;
            }
            void streamClient.removeSubscription(symbolRef);
            watchlist.delete(symbolRef.symbol);
            latestTicks.delete(symbolRef.symbol);
        }
    }
    catch {
        // Ignore malformed client messages.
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
