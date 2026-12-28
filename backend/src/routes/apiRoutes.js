import { appendFile, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { createGzip } from 'node:zlib';
import { z } from 'zod';
import { env } from '../config.js';
import { logError, logInfo } from '../logger.js';
import { brokerCall } from '../broker/angelRateGate.js';
import { buildPaperSnapshot } from '../services/paperSnapshot.js';
import { marketableLimitPrice } from '../services/limitPrice.js';
import { extractOptionMeta, parseRecordingMeta, readRecordingBundle, readRecordingContracts } from '../stream/tickRecorder.js';
import { waitAtMost } from '../accounts/algoManager.js';
import { DEFAULT_ALGO_RULE } from '../accounts/algoRuleStore.js';
import { DEFAULT_HA_HOLD_RULE } from '../accounts/haHoldRuleStore.js';
import { importRecording } from '../stream/recordingShare.js';
import { addSeedBars, loadRecordingForReplay, minuteCandles, recordingLegs, runRecordingBacktest } from '../automation/recordingBacktest.js';

const candleSchema = z.object({
    exchange: z.string().optional(),
    symboltoken: z.union([z.string(), z.number()]).transform((value) => String(value).trim()).optional(),
    interval: z.string().default('ONE_MINUTE'),
    fromdate: z.string().optional(),
    todate: z.string().optional(),
    symbol: z.string().optional()
});

// Manual dashboard orders may be MARKET or LIMIT. Automated orders are held to
// LIMIT-only by LiveBroker.validateOrderParams, independent of this schema.
const orderSchema = z.object({
    confirm: z.literal(true),
    symbol: z.string().min(1),
    side: z.enum(['BUY', 'SELL']),
    orderType: z.enum(['MARKET', 'LIMIT']).default('MARKET'),
    productType: z.enum(['INTRADAY', 'DELIVERY', 'CARRYFORWARD', 'MARGIN']).default('INTRADAY'),
    variety: z.enum(['NORMAL', 'AMO']).optional(),
    quantity: z.number().int().positive(),
    price: z.number().positive().optional(),
    estimated: z.boolean().optional()
}).refine((order) => order.orderType !== 'LIMIT' || Number(order.price) > 0, {
    message: 'A LIMIT order needs a price greater than zero.',
    path: ['price']
});

const AUDIT_DIR = path.join(process.cwd(), 'audit');
let auditDirPromise = null;
function ensureAuditDir() {
    if (!auditDirPromise) {
        auditDirPromise = mkdir(AUDIT_DIR, { recursive: true }).catch((error) => {
            auditDirPromise = null;
            throw error;
        });
    }
    return auditDirPromise;
}

function authTokenFromHeader(header) {
    if (!header) return null;
    const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : header;
    return token.trim() || null;
}

// How long a cancel waits for the broker before it answers.
const CANCEL_ANSWER_MS = 5_000;
// How long a real order placed by hand waits for its fill or refusal before the screen says "waiting".
const LIVE_ANSWER_WAIT_MS = 1_500;

const loginFailures = new Map();

export async function registerHealthRoutes(app, deps) {
    // Public (no login): return only liveness data, never trading settings.
    const handler = async () => ({
        ok: true,
        streamState: deps.getConnectionState(),
        serverTime: Date.now(),
        marketHoursIst: computeMarketHoursIst(),
        clockSync: deps.clockSyncMonitor?.getHealth?.() || null
    });

    app.get('/health', handler);
    app.get('/api/health', handler);
}

export async function registerApiRoutes(app, deps) {

    app.post('/api/auth/relogin-smartapi', async () => {
        await deps.sessionManager.forceRelogin();
        return { ok: true };
    });

    app.post('/api/dashboard/login', async (request, reply) => {
        const body = z.object({ password: z.string().min(1) }).parse(request.body);
        const ip = request.ip || 'unknown';
        const failures = loginFailures.get(ip) || { count: 0, resetAt: 0 };
        if (failures.resetAt > Date.now() && failures.count >= 8) {
            return reply.status(429).send({ error: 'Too many login attempts. Wait and try again.' });
        }
        if (!deps.verifyDashboardPassword(body.password)) {
            const count = failures.resetAt > Date.now() ? failures.count + 1 : 1;
            loginFailures.set(ip, { count, resetAt: Date.now() + 15 * 60 * 1000 });
            return reply.status(401).send({ error: 'Invalid credentials' });
        }
        loginFailures.delete(ip);
        const sessionId = deps.createDashboardSession();
        reply.setCookie('dash_auth', sessionId, {
            httpOnly: true,
            sameSite: env.NODE_ENV === 'production' ? 'none' : 'lax',
            secure: env.NODE_ENV === 'production',
            path: '/',
            maxAge: 12 * 60 * 60
        });
        return { ok: true, token: sessionId };
    });

    // Lets the frontend restore an existing dashboard session after a refresh.
    app.get('/api/dashboard/session', async (request) => {
        const token = request.cookies.dash_auth
            || authTokenFromHeader(request.headers.authorization);
        return { authenticated: Boolean(token && deps.hasDashboardSession(token)) };
    });

    app.post('/api/dashboard/logout', async (request, reply) => {
        const token = request.cookies.dash_auth
            || authTokenFromHeader(request.headers.authorization);
        if (token) {
            deps.clearDashboardSession(token);
        }
        reply.clearCookie('dash_auth', { path: '/' });
        return { ok: true };
    });

    app.post('/api/profile/change-password', async (request, reply) => {
        const token = request.cookies.dash_auth
            || authTokenFromHeader(request.headers.authorization);
        if (!token || !deps.hasDashboardSession(token)) {
            return reply.status(401).send({ error: 'Not authenticated' });
        }
        const body = z.object({ 
            oldPassword: z.string().min(1), 
            newPassword: z.string().min(8, 'New password must be at least 8 characters') 
        }).parse(request.body);
        if (!deps.verifyDashboardPassword(body.oldPassword)) {
            return reply.status(401).send({ error: 'Current password is incorrect' });
        }
        if (body.oldPassword === body.newPassword) {
            return reply.status(400).send({ error: 'New password must be different from current password' });
        }
        await deps.updateDashboardPassword(body.newPassword);
        // Sign out every other browser/device; keep the session that made the change.
        deps.clearOtherDashboardSessions?.(token);
        return { ok: true, message: 'Password changed successfully. Other signed-in sessions were logged out.' };
    });

    app.get('/api/instruments/search', async (request) => {
        const query = z.object({ q: z.string().min(1) }).parse(request.query);
        const data = deps.instrumentService.search(query.q, 30);
        return { data };
    });

    app.post('/api/instruments/refresh', async (request, reply) => {
        try {
            await deps.instrumentService.refresh();
            return {
                ok: true,
                totalSymbols: deps.instrumentService.symbols.length,
                optionUnderlyings: deps.instrumentService.getOptionUnderlyings().length
            };
        } catch (error) {
            return reply.status(502).send({
                ok: false,
                error: error instanceof Error ? error.message : 'Failed to refresh instrument master'
            });
        }
    });

    app.post('/api/watchlist', async (request, reply) => {
        const body = z.object({ symbol: z.string().min(1), mode: z.number().int().min(1).max(3).default(3) }).parse(request.body);
        const symbolRef = deps.instrumentService.getBySymbol(body.symbol);
        if (!symbolRef) {
            return reply.status(404).send({ error: 'Symbol not found in instrument cache' });
        }
        await deps.streamClient.upsertSubscription(symbolRef, body.mode);
        if (typeof deps.addToWatchlist === 'function') {
            deps.addToWatchlist(symbolRef);
        }
        return { ok: true, data: symbolRef };
    });

    app.delete('/api/watchlist/:symbol', async (request, reply) => {
        const params = z.object({ symbol: z.string().min(1) }).parse(request.params);
        const symbolRef = deps.instrumentService.getBySymbol(params.symbol);
        if (!symbolRef) {
            return reply.status(404).send({ error: 'Symbol not found' });
        }
        await deps.streamClient.removeSubscription(symbolRef);
        if (typeof deps.removeFromWatchlist === 'function') {
            deps.removeFromWatchlist(symbolRef.symbol);
        }
        return { ok: true };
    });

    app.get('/api/watchlist', async () => {
        return {
            data: deps.getWatchlist(),
            ticks: deps.getLatestTicks()
        };
    });

    app.get('/api/account/snapshot', async () => {
        if (deps.brokerRouter?.isPaperMode?.()) {
            return buildPaperSnapshot(deps.brokerRouter, env.PAPER_TRADING_COINS, deps.instrumentService);
        }
        const snapshot = deps.accountService.getSnapshot();
        const rawPositions = Array.isArray(snapshot?.positions?.data) ? snapshot.positions.data : [];
        const enrichedPositions = rawPositions.map((position) => {
            const symbol = position.tradingsymbol || position.symbolname;
            const instrument = symbol ? deps.instrumentService.getBySymbol(symbol) : null;
            return {
                ...position,
                symbolname: instrument?.name || position.symbolname || position.tradingsymbol || symbol,
                stockName: instrument?.name || position.symbolname || position.tradingsymbol || symbol,
                strikePrice: instrument?.strike ?? position.strikePrice ?? null,
                expiryDate: instrument?.expiry || position.expiryDate || null,
                optionType: instrument?.instrumentType === 'OPTIDX' || instrument?.instrumentType === 'OPTSTK'
                    ? (String(symbol).endsWith('CE') ? 'CE' : String(symbol).endsWith('PE') ? 'PE' : '-')
                    : '-',
                status: 'Open'
            };
        });
        return {
            ...snapshot,
            positions: { data: enrichedPositions },
            positionHistory: enrichedPositions
        };
    });

    app.post('/api/candles', async (request, reply) => {
        const body = candleSchema.parse(request.body);
        let exchange = body.exchange;
        let symboltoken = body.symboltoken;
        const symbol = body.symbol;

        if ((!exchange || !symboltoken) && symbol) {
            const resolved = deps.instrumentService.getBySymbol(symbol);
            if (resolved) {
                exchange = resolved.exchange;
                symboltoken = resolved.token;
            }
        }

        if (!exchange || !symboltoken) {
            return reply.status(400).send({
                ok: false,
                error: `Could not resolve exchange and symboltoken for symbol: ${symbol || 'unknown'}`,
                data: []
            });
        }

        const result = await deps.historicalCandleService.getCandles({
            exchange,
            symboltoken,
            interval: body.interval,
            symbol: symbol || null,
            allowBroker: true
        });
        return {
            ok: true,
            data: result.candles,
            count: result.candles.length,
            fromCache: result.fromCache ?? false,
            source: result.source || 'disk',
            stale: result.stale ?? false,
            message: result.message || null
        };
    });

    // Broker Mode & Paper/Real Trading Toggle
    app.get('/api/broker/mode', async () => {
        const mode = deps.brokerRouter ? deps.brokerRouter.getMode() : (env.ENABLE_TRADING ? 'LIVE' : 'PAPER');
        const isPaper = deps.brokerRouter ? deps.brokerRouter.isPaperMode() : (mode === 'PAPER');
        return { ok: true, mode, isPaper };
    });

    app.post('/api/broker/mode', async (request, reply) => {
        const body = z.object({
            mode: z.enum(['PAPER', 'LIVE']),
            confirmLive: z.boolean().optional()
        }).parse(request.body);

        if (body.mode === 'LIVE' && !env.ENABLE_TRADING) {
            return reply.status(403).send({
                error: 'Live trading is disabled. Set ENABLE_TRADING=true only after the client approves real orders.'
            });
        }

        try {
            const res = await deps.brokerRouter.setMode(body.mode, { confirmLive: Boolean(body.confirmLive) });
            deps.onModeChanged?.('PRIMARY', deps.brokerRouter);
            if (res.mode === 'LIVE') {
                void deps.accountService?.poll?.({ force: true });
            }
            return { ok: true, mode: res.mode, isPaper: res.mode === 'PAPER' };
        } catch (err) {
            return reply.status(400).send({
                error: err instanceof Error ? err.message : String(err)
            });
        }
    });

    app.get('/api/broker/summary', async () => {
        if (!deps.brokerRouter) return { ok: true, data: null };
        const summary = await deps.brokerRouter.getAccountSummary();
        return { ok: true, data: summary?.data || summary };
    });

    // Option Chain & F&O APIs
    app.get('/api/options/expiries', async (request) => {
        const query = z.object({ underlying: z.string().default('NIFTY') }).parse(request.query);
        const expiries = deps.optionChainService.getExpiries(query.underlying);
        return { ok: true, underlying: query.underlying, data: expiries };
    });

    app.get('/api/options/chain', async (request, reply) => {
        const query = z.object({
            underlying: z.string().default('NIFTY'),
            expiry: z.string().optional()
        }).parse(request.query);

        const result = await deps.optionChainService.getOptionChain(query.underlying, query.expiry);
        if (!result.ok) {
            return reply.status(404).send({ error: result.error });
        }
        const nearest = result.strikes.slice().sort((x, y) => Math.abs(x.strikePrice - result.atmStrike) - Math.abs(y.strikePrice - result.atmStrike)).slice(0, 15);
        deps.keepChainLive?.(nearest.flatMap(({ call, put }) => [call, put])
            .filter((contract) => contract?.symbol && contract.token)
            .map(({ symbol, token, exchange, exchangeType }) => ({ symbol, token, exchange: exchange || 'NFO', exchangeType: exchangeType ?? 2 })));
        return result;
    });

    app.get('/api/options/pcr', async () => {
        try {
            await deps.sessionManager.getValidSession();
            const sdk = deps.sessionManager.getSdk();
            const res = await brokerCall('unspecifiedRead', () => sdk.putCallRatio(), { retryable: true, dedupeKey: 'pcr', cacheTtlMs: 60_000 });
            return { ok: true, data: Array.isArray(res?.data) ? res.data : [] };
        } catch {
            return { ok: true, data: [] };
        }
    });

    app.get('/api/options/buildup', async (request) => {
        const query = z.object({
            expirytype: z.enum(['NEAR', 'NEXT', 'FAR']).default('NEAR'),
            datatype: z.enum(['Long Built Up', 'Short Built Up', 'Long Unwinding', 'Short Covering']).default('Long Built Up')
        }).parse(request.query);
        try {
            await deps.sessionManager.getValidSession();
            const sdk = deps.sessionManager.getSdk();
            const res = await brokerCall('unspecifiedRead', () => sdk.oIBuildup(query), { retryable: true, dedupeKey: `buildup:${query.expirytype}:${query.datatype}`, cacheTtlMs: 60_000 });
            return { ok: true, data: Array.isArray(res?.data) ? res.data : [] };
        } catch {
            return { ok: true, data: [] };
        }
    });

    app.get('/api/options/underlyings', async () => {
        const underlyings = deps.instrumentService.getOptionUnderlyings();
        return { ok: true, data: underlyings };
    });

    const recentOrderFingerprints = new Map();

    // Order Placement (Live Execution) with Safety & Duplicate Protection
    app.post('/api/trade/order', async (request, reply) => {
        const body = orderSchema.parse(request.body);
        if (body.estimated === true) {
            return reply.status(400).send({
                error: 'ESTIMATED_OPTION_DATA_BLOCKED: cannot place an order using an estimated option chain value. Wait for live quotes.'
            });
        }

        if (!deps.brokerRouter || !deps.accountManager) {
            return reply.status(503).send({ ok: false, error: 'Order service unavailable' });
        }
        const isPaperMode = deps.brokerRouter.isPaperMode();

        // A risk halt blocks new exposure only: an order that just reduces or closes an open
        // position is still allowed, so the trader can always get out.
        const reducingOrder = Boolean(deps.riskManagementService?.isReducingOrder?.(body.symbol, body.side, body.quantity));
        if (deps.riskManagementService && !reducingOrder && !deps.riskManagementService.canTrade()) {
            const status = deps.riskManagementService.getStatus();
            return reply.status(423).send({
                ok: false,
                error: `Trading halted by risk management (${status.haltReason || 'risk halt active'}). Closing open positions is still allowed; use Unlock to trade again.`
            });
        }

        // An exit of this contract is already selling it: a second order would open a new position.
        if (deps.riskManagementService?.exitingQuantity?.(body.symbol) > 0) {
            return reply.status(409).send({ ok: false, error: `${body.symbol} is being closed at this moment. Please wait until that is finished.` });
        }

        // Duplicate submission prevention (3-second idempotency window)
        const fingerprint = `${body.symbol}:${body.side}:${body.quantity}:${body.orderType}:${body.price || 0}`;
        const lastSubmitted = recentOrderFingerprints.get(fingerprint);
        const now = Date.now();
        if (lastSubmitted && now - lastSubmitted < 3000) {
            return reply.status(409).send({
                error: 'Duplicate order submission detected. Please wait 3 seconds before submitting identical orders.'
            });
        }
        if (recentOrderFingerprints.size > 500) {
            for (const [key, at] of recentOrderFingerprints) {
                if (now - at >= 3000) recentOrderFingerprints.delete(key);
            }
        }
        // The fingerprint is recorded below, once validation passes, so a
        // rejected request (bad symbol, no price yet) can be retried at once.
        // Everything between this check and that write is synchronous.

        if (env.MAX_ORDER_QTY > 0 && body.quantity > env.MAX_ORDER_QTY) {
            return reply.status(400).send({
                error: `Order quantity (${body.quantity}) exceeds configured safety limit (${env.MAX_ORDER_QTY}).`
            });
        }

        const symbolRef = deps.instrumentService.getBySymbol(body.symbol);
        if (!symbolRef) {
            return reply.status(404).send({ error: `Symbol "${body.symbol}" not found in instrument directory.` });
        }

        // O(1) lookup: never rebuild the whole tick map on the order path.
        const tickRecord = deps.getLatestTick
            ? deps.getLatestTick(symbolRef.symbol)
            : deps.getLatestTicks()[symbolRef.symbol];
        const freshLtp = !tickRecord?.stale && Number(tickRecord?.tick?.ltp) > 0 ? Number(tickRecord.tick.ltp) : 0;
        const estPrice = body.price || freshLtp || 0;
        const totalValue = body.quantity * estPrice;

        if (env.MAX_ORDER_VALUE > 0 && totalValue > env.MAX_ORDER_VALUE) {
            return reply.status(400).send({
                error: `Estimated order value (₹${totalValue.toFixed(2)}) exceeds configured safety limit (₹${env.MAX_ORDER_VALUE}).`
            });
        }

        const marketHours = computeMarketHoursIst();
        const variety = body.variety || (marketHours.open ? 'NORMAL' : 'AMO');

        if (isPaperMode && !(estPrice > 0)) {
            // Never invent a fill price: a paper fill must reflect a real quote.
            if (deps.streamClient?.upsertSubscription) {
                void deps.streamClient.upsertSubscription(symbolRef, 3).catch(() => {});
            }
            return reply.status(409).send({
                ok: false,
                error: `No live price for ${symbolRef.symbol} yet. Subscribed to the feed; retry in a moment or use a LIMIT price.`
            });
        }

        if (!isPaperMode && !env.ENABLE_TRADING) {
            return reply.status(403).send({
                error: 'Live trading is disabled. Real orders will not be sent to Angel One.'
            });
        }

        // Without a price neither the value limit above nor the price limit below can be worked out.
        if (!isPaperMode && !(estPrice > 0)) {
            if (deps.streamClient?.upsertSubscription) {
                void deps.streamClient.upsertSubscription(symbolRef, 3).catch(() => {});
            }
            return reply.status(409).send({
                ok: false,
                error: `No live price for ${symbolRef.symbol}, so the order cannot be priced. Retry in a moment or use a LIMIT price.`
            });
        }

        recentOrderFingerprints.set(fingerprint, now);

        // Angel One takes no MARKET orders from an app (rule since April 2026): a real one is sent
        // as a LIMIT order that is priced through the market, so it still fills at once.
        const asLimit = !isPaperMode && body.orderType === 'MARKET';
        const orderType = asLimit ? 'LIMIT' : body.orderType;
        let limitPrice = body.orderType === 'LIMIT' && body.price ? body.price : 0;
        if (asLimit) limitPrice = marketableLimitPrice(estPrice, body.side, 0.05, deps.accountManager.getSlippageLimits());

        const orderParams = {
            variety,
            tradingsymbol: symbolRef.symbol,
            symboltoken: symbolRef.token,
            transactiontype: body.side,
            exchange: symbolRef.exchange,
            ordertype: orderType,
            producttype: body.productType,
            duration: 'DAY',
            price: String(limitPrice),
            squareoff: '0',
            stoploss: '0',
            quantity: String(body.quantity)
        };

        // Real orders are written to the audit log before and after they are sent.
        const audit = (entry) => (isPaperMode ? Promise.resolve() : ensureAuditDir()
            .then(() => appendFile(path.join(AUDIT_DIR, 'orders.log'), JSON.stringify(entry) + '\n')));
        const auditEntry = {
            at: new Date().toISOString(),
            status: 'PENDING_SUBMISSION',
            orderParams,
            estValue: totalValue,
            source: 'trader-dashboard'
        };
        await audit(auditEntry);

        const orderStartedAt = Date.now();
        const executed = await deps.accountManager.executeOrder({
            riskService: deps.riskManagementService,
            primaryRouter: deps.brokerRouter,
            bypassRisk: reducingOrder,
            entryPrice: estPrice,
            idempotencyKey: `manual:${fingerprint}:${now}`,
            params: orderParams
        });
        const latencyMs = Date.now() - orderStartedAt;
        void audit({ ...auditEntry, status: executed.status, response: executed.response, error: executed.error, latencyMs })
            .catch((error) => logError('Order audit write failed', { error: error?.message }));
        cachedOrderBook.updatedAt = 0; // the next reader gets a new order book
        deps.onOrderExecuted?.();

        if (executed.status === 'UNKNOWN') {
            return reply.status(504).send({
                error: 'The broker did not answer, so it is not known yet whether this order was placed. The app keeps checking the order book. Do not send it again before you have looked there.',
                ambiguous: true,
                status: 'UNKNOWN',
                brokerOrderId: null
            });
        }
        if (executed.status !== 'SUBMITTED') {
            return reply.status(executed.status === 'DUPLICATE_BLOCKED' ? 409 : 400).send({
                ok: false,
                error: executed.error || 'Order rejected by broker'
            });
        }
        if (deps.streamClient?.upsertSubscription) {
            void deps.streamClient.upsertSubscription(symbolRef, 3).catch(() => {});
        }
        const kind = `${isPaperMode ? 'Paper ' : ''}${body.orderType} order`;
        // Angel One accepts an order first and fills or refuses it a moment later: wait for that.
        const ended = executed.outcome || (isPaperMode || !executed.settled ? null : await waitAtMost(executed.settled, LIVE_ANSWER_WAIT_MS));
        if (ended && !(ended.filledQty > 0)) {
            return reply.status(400).send({ ok: false, error: `Order not filled: ${ended.text || ended.reason || 'cancelled by the broker'}`, orderId: executed.orderId });
        }
        const filled = ended;
        const waitsFor = orderType === 'LIMIT' ? `₹${Number(limitPrice).toFixed(2)}` : 'the next live price';
        return {
            ok: true,
            orderId: executed.orderId,
            paperMode: isPaperMode,
            pending: executed.pending && !ended,
            fillPrice: filled?.avgPrice || null,
            filledQuantity: filled?.filledQty || executed.filledShares || 0,
            latencyMs,
            message: filled
                ? `${kind} filled: ${filled.filledQty} at ₹${filled.avgPrice.toFixed(2)}`
                : `${kind} accepted, not filled yet: it waits for ${waitsFor}`
        };
    });

    /** Cancel an order placed by hand that is still waiting. */
    app.post('/api/trade/orders/:id/cancel', async (request, reply) => {
        const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
        const mine = (entry) => entry.orderId === id && entry.router === deps.brokerRouter;
        const [order] = deps.accountManager?.fillTracker.list(mine) || [];
        if (!order) return reply.status(404).send({ ok: false, error: 'This order is not waiting any more.' });
        if (order.isExit || order.automated) return reply.status(409).send({ ok: false, error: 'This order belongs to an algo or to an exit; it ends by itself.' });
        // The answer may take long when a live broker does not reply.
        const ended = await Promise.race([
            deps.accountManager.fillTracker.finishNow(mine, 'CANCELLED_BY_USER'),
            new Promise((resolve) => { setTimeout(resolve, CANCEL_ANSWER_MS).unref(); })
        ]);
        cachedOrderBook.updatedAt = 0;
        deps.onOrderExecuted?.();
        if (!ended) return { ok: true, status: 'WAITING', message: 'The cancel was sent. The broker has not confirmed it yet.' };
        const { status, filledQty } = ended[0];
        return {
            ok: true,
            status,
            filledQuantity: filledQty,
            message: filledQty > 0 ? `${filledQty} were filled before the order was cancelled.` : 'Order cancelled.'
        };
    });

    let cachedOrderBook = { data: [], updatedAt: 0 };

    // Order Book & Trade Book (cached 15s to protect broker rate limit)
    app.get('/api/trade/orders', async (request) => {
        const isPaper = deps.brokerRouter ? deps.brokerRouter.isPaperMode() : false;
        if (isPaper && deps.brokerRouter) {
            const book = await deps.brokerRouter.getOrderBook();
            return { ok: true, data: book.data || [] };
        }
        const now = Date.now();
        const force = request.query?.refresh === 'true';
        if (!force && (now - cachedOrderBook.updatedAt < 15_000)) {
            return { ok: true, data: cachedOrderBook.data, cached: true };
        }
        try {
            const book = await deps.brokerRouter.getOrderBook(force ? { maxAgeMs: 5_000 } : undefined);
            if (Array.isArray(book?.data)) {
                cachedOrderBook = { data: book.data, updatedAt: now };
            }
            return { ok: true, data: cachedOrderBook.data };
        } catch (err) {
            return { ok: true, data: cachedOrderBook.data, fallback: true };
        }
    });

    app.get('/api/trade/trades', async () => {
        const isPaper = deps.brokerRouter ? deps.brokerRouter.isPaperMode() : false;
        if (isPaper && deps.brokerRouter) {
            const trades = await deps.brokerRouter.getTradeBook();
            return { ok: true, data: trades.data || [] };
        }
        try {
            const trades = await deps.brokerRouter.getTradeBook();
            return { ok: true, data: Array.isArray(trades?.data) ? trades.data : [] };
        } catch (err) {
            return { ok: true, data: [] };
        }
    });

    // Indicator Settings, Presets & Audit Log APIs
    app.get('/api/indicators/settings', async (request, reply) => {
        if (!deps.indicatorSettingsStore) return reply.status(503).send({ error: 'Indicator settings store unavailable' });
        const userId = String(request.query?.userId || 'default');
        const strategyId = String(request.query?.strategyId || 'default');
        const result = deps.indicatorSettingsStore.getSettings(userId, strategyId);
        return { ok: true, data: result.settings, warnings: result.warnings };
    });

    app.put('/api/indicators/settings', async (request, reply) => {
        if (!deps.indicatorSettingsStore) return reply.status(503).send({ error: 'Indicator settings store unavailable' });
        const body = z.object({
            userId: z.string().optional(),
            strategyId: z.string().optional(),
            settings: z.record(z.any()),
            summary: z.string().optional()
        }).parse(request.body);

        const result = deps.indicatorSettingsStore.saveSettings({
            userId: body.userId || 'default',
            strategyId: body.strategyId || 'default',
            settings: body.settings,
            changedBy: 'trader-dashboard',
            summary: body.summary || 'Updated indicator settings'
        });
        deps.riskManagementService?.syncOpenPositionsWithSettings?.();
        return { ok: true, data: result.settings, warnings: result.warnings };
    });

    app.post('/api/indicators/reset', async (request, reply) => {
        if (!deps.indicatorSettingsStore) return reply.status(503).send({ error: 'Indicator settings store unavailable' });
        const body = z.object({
            userId: z.string().optional(),
            strategyId: z.string().optional(),
            indicatorKey: z.string().nullable().optional()
        }).parse(request.body || {});
        const result = deps.indicatorSettingsStore.resetSettings({
            userId: body.userId || 'default',
            strategyId: body.strategyId || 'default',
            indicatorKey: body.indicatorKey || null,
            changedBy: 'trader-dashboard'
        });
        return { ok: true, data: result.settings, warnings: result.warnings };
    });

    app.get('/api/indicators/presets', async (request, reply) => {
        if (!deps.indicatorSettingsStore) return reply.status(503).send({ error: 'Indicator settings store unavailable' });
        const userId = String(request.query?.userId || 'default');
        return { ok: true, data: deps.indicatorSettingsStore.listPresets(userId) };
    });

    app.post('/api/indicators/presets', async (request, reply) => {
        if (!deps.indicatorSettingsStore) return reply.status(503).send({ error: 'Indicator settings store unavailable' });
        const body = z.object({
            userId: z.string().optional(),
            name: z.string().trim().min(1),
            settings: z.record(z.any())
        }).parse(request.body);
        const saved = deps.indicatorSettingsStore.savePreset({
            userId: body.userId || 'default',
            name: body.name,
            settings: body.settings
        });
        return { ok: true, data: saved };
    });

    app.post('/api/indicators/presets/:name/load', async (request, reply) => {
        if (!deps.indicatorSettingsStore) return reply.status(503).send({ error: 'Indicator settings store unavailable' });
        const params = z.object({ name: z.string().min(1) }).parse(request.params);
        const body = z.object({ userId: z.string().optional(), strategyId: z.string().optional() }).parse(request.body || {});
        const loaded = deps.indicatorSettingsStore.loadPreset({
            userId: body.userId || 'default',
            strategyId: body.strategyId || 'default',
            name: params.name,
            changedBy: 'trader-dashboard'
        });
        return { ok: true, data: loaded.settings, warnings: loaded.warnings };
    });

    app.delete('/api/indicators/presets/:name', async (request, reply) => {
        if (!deps.indicatorSettingsStore) return reply.status(503).send({ error: 'Indicator settings store unavailable' });
        const params = z.object({ name: z.string().min(1) }).parse(request.params);
        const userId = String(request.query?.userId || 'default');
        const deleted = deps.indicatorSettingsStore.deletePreset({ userId, name: params.name });
        return { ok: deleted };
    });

    app.get('/api/indicators/logs', async (request, reply) => {
        if (!deps.indicatorSettingsStore) return reply.status(503).send({ error: 'Indicator settings store unavailable' });
        const userId = String(request.query?.userId || 'default');
        const strategyId = String(request.query?.strategyId || 'default');
        return { ok: true, data: deps.indicatorSettingsStore.getLogs(userId, strategyId) };
    });

    // Risk-management status, live settings update, emergency exit & unlock APIs
    app.get('/api/risk/status', async () => deps.riskManagementService
        ? deps.riskManagementService.getStatus()
        : { ok: false, error: 'Risk management unavailable' });

    // Configurable Indian F&O / NSE Options statutory charge rates
    app.get('/api/charges/rates', async () => ({
        ok: true,
        rates: deps.riskManagementService?.getChargeRates?.() || null
    }));

    // Shadow Mode (Phase 6): log exact validated Angel One live order payloads without ever sending real orders
    app.get('/api/broker/shadow', async () => {
        const logger = deps.shadowOrderLogger || deps.brokerRouter?.getShadowLogger?.();
        return {
            ok: true,
            enableTrading: env.ENABLE_TRADING,
            mode: deps.brokerRouter?.getMode?.() || 'PAPER',
            ...(logger ? logger.getStatus() : { enabled: false, filePath: null, totalLogged: 0, recentCount: 0, recent: [] })
        };
    });

    app.post('/api/broker/shadow', async (request, reply) => {
        const body = z.object({ enabled: z.boolean() }).parse(request.body || {});
        const logger = deps.shadowOrderLogger || deps.brokerRouter?.getShadowLogger?.();
        if (!logger) return reply.status(503).send({ ok: false, error: 'Shadow order logger unavailable' });
        logger.setEnabled(body.enabled);
        return {
            ok: true,
            enableTrading: env.ENABLE_TRADING,
            mode: deps.brokerRouter?.getMode?.() || 'PAPER',
            ...logger.getStatus()
        };
    });

    app.post('/api/charges/rates', async (request, reply) => {
        const body = z.object({
            brokeragePerOrder: z.number().min(0).optional(),
            sttSellRate: z.number().min(0).max(0.1).optional(),
            exchangeTxnRate: z.number().min(0).max(0.1).optional(),
            sebiTurnoverRate: z.number().min(0).max(0.01).optional(),
            stampDutyBuyRate: z.number().min(0).max(0.05).optional(),
            gstRate: z.number().min(0).max(0.5).optional()
        }).parse(request.body || {});
        const updated = deps.riskManagementService?.setChargeRates?.(body) || null;
        deps.brokerRouter?.paperBroker?.setChargeRates?.(body);
        if (deps.indicatorSettingsStore) {
            const current = deps.indicatorSettingsStore.getSettings('default', 'default')?.settings || {};
            deps.indicatorSettingsStore.saveSettings({
                userId: 'default',
                strategyId: 'default',
                settings: { ...current, charges: updated || body },
                changedBy: 'trader-dashboard',
                summary: 'Updated statutory/brokerage charge rates'
            });
        }
        return { ok: true, rates: updated };
    });

    app.post('/api/risk/settings', async (request, reply) => {
        if (!deps.indicatorSettingsStore) {
            return reply.status(503).send({ ok: false, error: 'Settings store unavailable' });
        }
        const body = z.object({
            risk: z.record(z.any())
        }).parse(request.body || {});
        const ctcEnabled = body.risk?.ctc_enabled === true;
        const ctcTrigger = Number(body.risk?.ctc_trigger_points ?? 0);
        const ctcLock = Number(body.risk?.ctc_lock_points ?? 0);
        if ((ctcEnabled || ctcTrigger > 0 || ctcLock > 0) && ctcLock >= ctcTrigger) {
            return reply.status(400).send({
                ok: false,
                error: ctcTrigger > 0
                    ? `Cost-to-Cost: "Move stop to" (${ctcLock}) must be less than "Activate at" (${ctcTrigger}).`
                    : 'Cost-to-Cost: "Activate at" must be more than 0 points.'
            });
        }
        const current = deps.indicatorSettingsStore.getSettings('default', 'default')?.settings || {};
        const saved = deps.indicatorSettingsStore.saveSettings({
            userId: 'default',
            strategyId: 'default',
            settings: { ...current, risk: { ...(current.risk || {}), ...body.risk } },
            changedBy: 'trader-dashboard',
            summary: 'Updated risk management settings',
            includeRisk: true
        });
        deps.riskManagementService?.syncOpenPositionsWithSettings?.();
        return {
            ok: true,
            risk: saved.settings?.risk || {},
            warnings: (saved.warnings || []).filter((w) => w.startsWith('risk.')),
            status: deps.riskManagementService?.getStatus() || null
        };
    });

    app.post('/api/risk/reset-day', async () => {
        if (deps.riskManagementService) {
            deps.riskManagementService.resetDayIfNeeded();
            deps.riskManagementService.resetHalt();
        }
        return deps.riskManagementService?.getStatus() || { ok: false, error: 'Risk management unavailable' };
    });

    app.post('/api/risk/exit-all', async (request, reply) => {
        if (!deps.riskManagementService) {
            return reply.status(503).send({ ok: false, error: 'Risk management unavailable' });
        }
        // Pause BOTH algos FIRST (persisted across restarts; blocks new entries while exits keep running), THEN close positions.
        await deps.signalManager?.pauseEntries?.('MANUAL_EXIT_ALL');
        await deps.haHoldManager?.pauseEntries?.('MANUAL_EXIT_ALL');
        const { closed, waiting, cancelled } = await deps.riskManagementService.exitAll('MANUAL_RISK_EXIT');
        const parts = [
            closed.length > 0 ? `Closed: ${closed.join(', ')}.` : '',
            waiting.length > 0 ? `Still being closed: ${waiting.join(', ')}.` : '',
            cancelled > 0 ? `${cancelled} waiting order(s) cancelled.` : ''
        ].filter(Boolean);
        return {
            ...deps.riskManagementService.getStatus(),
            closed,
            waiting,
            cancelled,
            message: parts.join(' ') || 'Nothing was open.'
        };
    });

    app.get('/api/accounts', async () => ({
        ok: true,
        accounts: deps.accountManager?.list() || []
    }));

    app.post('/api/accounts', async (request, reply) => {
        const body = z.object({
            label: z.string().min(1).optional(),
            apiKey: z.string().min(1),
            clientCode: z.string().min(1),
            pin: z.string().min(1),
            totpSecret: z.string().min(1),
            quantity: z.number().int().positive().default(1),
            lotSize: z.number().int().positive().default(1),
            enabled: z.boolean().default(true)
        }).parse(request.body);
        try {
            const account = await deps.accountManager.addAccount(body);
            return { ok: true, account };
        } catch (error) {
            return reply.status(400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    app.post('/api/accounts/:id/settings', async (request, reply) => {
        const params = z.object({ id: z.string().min(1) }).parse(request.params);
        const body = z.object({
            label: z.string().min(1).optional(),
            quantity: z.number().int().positive().optional(),
            lotSize: z.number().int().positive().optional(),
            enabled: z.boolean().optional()
        }).parse(request.body);
        try {
            if (body.enabled !== undefined) await deps.accountManager.setEnabled(params.id, body.enabled);
            const account = await deps.accountManager.updateSettings(params.id, body);
            return { ok: true, account };
        } catch (error) {
            return reply.status(404).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    app.post('/api/accounts/:id/connect', async (request, reply) => {
        const params = z.object({ id: z.string().min(1) }).parse(request.params);
        const result = await deps.accountManager.connect(params.id);
        if (!result.ok) return reply.status(502).send({ ok: false, ...result });
        return { ok: true, ...result };
    });

    app.delete('/api/accounts/:id', async (request) => {
        const params = z.object({ id: z.string().min(1) }).parse(request.params);
        return deps.accountManager.removeAccount(params.id);
    });

    app.post('/api/trading/stop-all', async (request) => {
        const body = z.object({ stop: z.boolean().default(true) }).parse(request.body);
        deps.accountManager?.setKillSwitch?.(body.stop);
        deps.haHoldManager?.setStopAll?.(body.stop);
        const stopAll = deps.signalManager.setStopAll(body.stop);
        // Buying is blocked first, then everything that is open is sold at once.
        const sold = stopAll ? await deps.riskManagementService?.exitAll('STOP_ALL_EXIT') : null;
        return { ok: true, stopAll, closed: sold?.closed || [], waiting: sold?.waiting || [], cancelled: sold?.cancelled || 0 };
    });

    app.get('/api/signals/status', async () => ({ ok: true, ...deps.signalManager.getStatus() }));

    app.post('/api/signals', async (request, reply) => {
        const body = z.object({
            signalId: z.string().optional(),
            symbol: z.string().min(1),
            side: z.enum(['BUY', 'SELL', 'EXIT']),
            accountIds: z.array(z.string()).optional(),
            quantity: z.number().int().positive().optional(),
            orderType: z.enum(['LIMIT']).default('LIMIT'),
            productType: z.enum(['INTRADAY', 'DELIVERY']).default('INTRADAY'),
            variety: z.enum(['NORMAL', 'AMO']).optional(),
            price: z.number().positive().optional(),
            exitSide: z.enum(['BUY', 'SELL']).optional()
        }).parse(request.body);
        try {
            // EXIT signals only close positions, so they still go through during a risk halt.
            if (body.side !== 'EXIT' && deps.riskManagementService && !deps.riskManagementService.canTrade()) {
                const status = deps.riskManagementService.getStatus();
                return reply.status(423).send({
                    ok: false,
                    error: `Trading halted by risk management (${status.haltReason || 'risk halt active'})`
                });
            }
            const result = await deps.signalManager.executeSignal(body);
            return { ok: true, ...result };
        } catch (error) {
            return reply.status(409).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    app.post('/api/accounts/:id/mode', async (request, reply) => {
        const params = z.object({ id: z.string().min(1) }).parse(request.params);
        const body = z.object({ mode: z.enum(['PAPER', 'LIVE']), confirmLive: z.boolean().optional() }).parse(request.body);
        if (body.mode === 'LIVE' && !env.ENABLE_TRADING) {
            return reply.status(403).send({
                ok: false,
                error: 'Live trading is disabled. Added accounts stay in paper mode until ENABLE_TRADING=true.'
            });
        }
        const account = deps.accountManager.getAccount(params.id);
        if (!account) return reply.status(404).send({ ok: false, error: 'Trading account not found' });
        try {
            const result = await account.brokerRouter.setMode(body.mode, { confirmLive: Boolean(body.confirmLive) });
            await deps.accountManager.persist();
            deps.onModeChanged?.(account.id, account.brokerRouter);
            return { ok: true, mode: result.mode, account: deps.accountManager.publicAccount(account) };
        } catch (error) {
            return reply.status(409).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    app.get('/api/algo/status', async () => deps.signalManager?.getStatus?.() || { ok: false, enabled: false });

    app.post('/api/algo/master', async (request, reply) => {
        const body = z.object({ enabled: z.boolean() }).parse(request.body);
        if (!deps.signalManager) {
            return reply.status(503).send({ ok: false, error: 'Algo manager unavailable' });
        }
        try {
            return await deps.signalManager.setMasterEnabled(body.enabled);
        } catch (error) {
            return reply.status(error?.statusCode || 400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    app.post('/api/algo/rules', async (request, reply) => {
        const body = z.object({
            id: z.string().optional(), enabled: z.boolean().optional(),
            accountId: z.string().nullable().optional(),
            lots: z.number().int().min(1).optional(),
            maxEntriesPerDay: z.number().int().min(0).optional(),
            reentryDelaySec: z.number().int().min(0).max(3600).optional(),
            // Listed here or zod drops them before the rule store sees them.
            allowSameCandleReentry: z.boolean().optional(),
            filterBar: z.enum(['auto', 'forming', 'closed']).optional(),
            // Checked by the rule store, which explains a wrong value (e.g. ATR has no direction).
            confirmIndicator: z.string().optional(),
            exitLogic: z.string().optional(),
            signalSource: z.enum(['CONTRACT', 'SPOT']).optional(),
            chartType: z.enum(['candle', 'bar', 'heikin', 'renko', 'linebreak', 'pnf', 'line', 'area', 'baseline', 'histogram', 'mountain', 'step']).optional(),
            chartParams: z.object({
                renkoBoxSize: z.number().optional(),
                lineBreakLines: z.number().optional(),
                pnfBoxSize: z.number().optional(),
                pnfReversal: z.number().optional()
            }).optional(),
            symboltoken: z.string().optional(), exchange: z.string().optional(), tradingsymbol: z.string().optional(),
            timeframe: z.enum(['ONE_MINUTE', 'TWO_MINUTE', 'THREE_MINUTE', 'FIVE_MINUTE', 'TEN_MINUTE', 'FIFTEEN_MINUTE', 'THIRTY_MINUTE', 'ONE_HOUR']).optional(),
            strikeSelection: z.object({
                enabled: z.boolean().optional(),
                underlying: z.string().optional(),
                expiry: z.string().optional(),
                optionType: z.enum(['CE', 'PE', 'BOTH']).optional(),
                mode: z.enum(['ATM_OFFSET', 'DELTA', 'EXACT_STRIKE']).optional(),
                moneyness: z.string().optional(),
                targetDelta: z.number().optional(),
                strikePrice: z.number().optional()
            }).optional(),
            schedule: z.object({ startTime: z.string().optional(), noNewEntryAfter: z.string().optional(), squareOffTime: z.string().optional() }).optional(),
            // Unknown modes fall back to the default candle modes in the rule store.
            entryTrigger: z.object({ mode: z.string().optional(), tickBufferPoints: z.number().optional(), wickTolerancePoints: z.number().min(0).optional(), indicatorCondition: z.string().optional() }).optional(),
            exitTrigger: z.object({ mode: z.string().optional(), tickBufferPoints: z.number().optional(), wickTolerancePoints: z.number().min(0).optional(), indicatorCondition: z.string().optional() }).optional(),
            entryFilters: z.array(z.object({ indicator: z.string(), enabled: z.boolean().optional() })).max(20).optional()
        }).parse(request.body);
        try {
            const saved = await deps.signalManager.saveRule(body);
            return { ok: true, rule: saved };
        } catch (error) {
            return reply.status(error?.statusCode || 400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    app.post('/api/algo/resolve-strike', async (request, reply) => {
        const body = z.object({
            underlying: z.string().default('NIFTY'),
            expiry: z.string().optional(),
            optionType: z.enum(['CE', 'PE', 'BOTH']).default('BOTH'),
            mode: z.enum(['ATM_OFFSET', 'DELTA', 'EXACT_STRIKE']).default('ATM_OFFSET'),
            moneyness: z.string().optional(),
            targetDelta: z.number().optional(),
            strikePrice: z.number().optional()
        }).parse(request.body);
        if (!deps.signalManager?.resolveStrikeForRule) {
            return reply.status(503).send({ ok: false, error: 'Algo strike resolver unavailable' });
        }
        const spotRaw = deps.signalManager.getSpotInstrumentForUnderlying?.(body.underlying) || null;
        const spotInstrument = spotRaw?.symbol
            ? { symbol: spotRaw.symbol, token: spotRaw.token ? String(spotRaw.token) : '', exchange: spotRaw.exchange || 'NSE' }
            : null;
        if (body.optionType === 'BOTH') {
            const [ceRes, peRes] = await Promise.all([
                deps.signalManager.resolveStrikeForRule({ strikeSelection: { enabled: true, ...body, optionType: 'CE' } }),
                deps.signalManager.resolveStrikeForRule({ strikeSelection: { enabled: true, ...body, optionType: 'PE' } })
            ]);
            if (!ceRes?.ok && !peRes?.ok) {
                return reply.status(400).send({ ok: false, error: ceRes?.error || peRes?.error || 'Could not resolve Call/Put strikes' });
            }
            return {
                ok: true,
                contract: ceRes?.contract || peRes?.contract || null,
                contracts: {
                    CE: ceRes?.contract || null,
                    PE: peRes?.contract || null
                },
                spotInstrument
            };
        }
        const resolved = await deps.signalManager.resolveStrikeForRule({
            strikeSelection: {
                enabled: true,
                ...body
            }
        });
        if (!resolved?.ok) {
            return reply.status(400).send({ ok: false, error: resolved?.error || 'Could not resolve strike' });
        }
        return {
            ok: true,
            contract: resolved.contract,
            contracts: { [body.optionType]: resolved.contract },
            spotInstrument
        };
    });

    app.delete('/api/algo/rules/:id', async (request, reply) => {
        const params = z.object({ id: z.string().min(1) }).parse(request.params);
        if (deps.signalManager?.deleteRule) {
            try {
                return await deps.signalManager.deleteRule(params.id);
            } catch (error) {
                return reply.status(error?.statusCode || 400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
            }
        }
        await deps.algoRuleStore?.deleteRule(params.id);
        return deps.signalManager?.getStatus?.() || { ok: true };
    });

    app.post('/api/algo/resume', async (_request, reply) => {
        if (!deps.signalManager) return reply.status(503).send({ ok: false, error: 'Signal manager unavailable' });
        return await deps.signalManager.resumeEntries();
    });

    // ---- Algo 2: HA Hold Strategy Endpoints (independent namespace) ----
    app.get('/api/ha-hold/status', async () => deps.haHoldManager?.getStatus?.() || { ok: false, enabled: false, strategyId: 'haHold' });

    app.post('/api/ha-hold/master', async (request, reply) => {
        const body = z.object({ enabled: z.boolean() }).parse(request.body);
        if (!deps.haHoldManager) return reply.status(503).send({ ok: false, error: 'HA Hold manager unavailable' });
        try {
            return await deps.haHoldManager.setMasterEnabled(body.enabled);
        } catch (error) {
            return reply.status(error?.statusCode || 400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    app.post('/api/ha-hold/resume', async (_request, reply) => {
        if (!deps.haHoldManager) return reply.status(503).send({ ok: false, error: 'HA Hold manager unavailable' });
        return await deps.haHoldManager.resumeEntries();
    });

    app.post('/api/ha-hold/settings', async (request, reply) => {
        const body = z.object({
            allowSameContractAcrossStrategies: z.boolean().optional(),
            risk: z.record(z.any()).optional()
        }).parse(request.body || {});
        if (!deps.haHoldManager) return reply.status(503).send({ ok: false, error: 'HA Hold manager unavailable' });
        try {
            return await deps.haHoldManager.saveSettings(body);
        } catch (error) {
            return reply.status(error?.statusCode || 400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    app.post('/api/ha-hold/rules', async (request, reply) => {
        const body = z.object({
            id: z.string().optional(),
            enabled: z.boolean().optional(),
            accountId: z.string().nullable().optional(),
            lots: z.number().int().min(1).optional(),
            symboltoken: z.string().optional(),
            exchange: z.string().optional(),
            tradingsymbol: z.string().optional(),
            strikeSelection: z.object({
                enabled: z.boolean().optional(),
                underlying: z.string().optional(),
                expiry: z.string().optional(),
                optionType: z.enum(['CE', 'PE', 'BOTH']).optional(),
                mode: z.enum(['ATM_OFFSET', 'DELTA', 'EXACT_STRIKE']).optional(),
                moneyness: z.string().optional(),
                targetDelta: z.number().optional(),
                strikePrice: z.number().optional()
            }).optional()
        }).parse(request.body);
        if (!deps.haHoldManager) return reply.status(503).send({ ok: false, error: 'HA Hold manager unavailable' });
        try {
            const saved = await deps.haHoldManager.saveRule(body);
            return { ok: true, rule: saved };
        } catch (error) {
            return reply.status(error?.statusCode || 400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    app.delete('/api/ha-hold/rules/:id', async (request, reply) => {
        const params = z.object({ id: z.string().min(1) }).parse(request.params);
        if (!deps.haHoldManager) return reply.status(503).send({ ok: false, error: 'HA Hold manager unavailable' });
        try {
            return await deps.haHoldManager.deleteRule(params.id);
        } catch (error) {
            return reply.status(error?.statusCode || 400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    app.get('/api/paper/settings', async () => {
        const filePath = path.join(process.cwd(), '.data', 'paper-settings.json');
        let startingCoins = env.PAPER_TRADING_COINS;
        try {
            const parsed = JSON.parse(await readFile(filePath, 'utf8'));
            if (Number(parsed?.startingCoins) > 0) startingCoins = Number(parsed.startingCoins);
        } catch (error) {
            if (error?.code !== 'ENOENT') logError('Paper settings could not be loaded', { error: error?.message });
        }
        return { ok: true, startingCoins };
    });

    app.post('/api/paper/settings', async (request, reply) => {
        const body = z.object({ startingCoins: z.number().positive() }).parse(request.body);
        if (deps.brokerRouter?.isPaperMode?.() === false) {
            return reply.status(409).send({ ok: false, error: 'Switch to Paper mode before changing paper trading capital.' });
        }
        const startingCoins = Math.round(body.startingCoins * 100) / 100;
        const result = await deps.brokerRouter.setPaperCapital(startingCoins);
        if (deps.accountManager?.accounts instanceof Map) {
            for (const account of deps.accountManager.accounts.values()) {
                if (account?.brokerRouter?.isPaperMode?.()) {
                    await account.brokerRouter.setPaperCapital(startingCoins);
                }
            }
        }
        const filePath = path.join(process.cwd(), '.data', 'paper-settings.json');
        await mkdir(path.dirname(filePath), { recursive: true });
        const tempPath = `${filePath}.tmp`;
        await writeFile(tempPath, JSON.stringify({ version: 1, startingCoins, updatedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
        await rename(tempPath, filePath);
        return { ok: true, startingCoins, data: result?.data || result };
    });

    app.get('/api/profile', async () => ({
        ok: true,
        data: {
            dashboardType: 'Trading Dashboard',
            accountStatus: 'Active',
            sessionDuration: '12 hours'
        }
    }));

    // -------------------------------------------------------------------------
    // Chart Recorder & Replay Lab endpoints
    // -------------------------------------------------------------------------
    const TICKS_DIR = deps.tickRecorder?.dir || path.join(process.cwd(), '.data', 'ticks');

    const safeFileName = (name) => {
        const clean = path.basename(String(name || '').trim());
        if (!clean || clean !== name || clean.includes('..') || !/^[A-Za-z0-9._-]+$/.test(clean)) {
            return null;
        }
        return clean;
    };

    const listTickFiles = async () => {
        try {
            const names = await readdir(TICKS_DIR);
            const items = [];
            for (const name of names) {
                if (!name.endsWith('.jsonl')) continue;
                try {
                    const info = await stat(path.join(TICKS_DIR, name));
                    const { contract, date, time } = parseRecordingMeta(name);
                    const listed = (await readRecordingContracts(path.join(TICKS_DIR, name))).map((c) => c.symbol);
                    items.push({
                        name,
                        contracts: listed.length > 0 ? listed : [contract],
                        date,
                        time, // of the Start button
                        sizeBytes: info.size,
                        updatedAt: info.mtimeMs
                    });
                } catch {
                    // ignore vanished file
                }
            }
            return items;
        } catch {
            return [];
        }
    };

    // One replay test at a time (each runs up to two worker threads).
    let backtestRunning = false;
    // The chart chosen on the Algo 2 screen, saved as a rule or not.
    const chosenChartSchema = z.object({
        tradingsymbol: z.string().default(''),
        symboltoken: z.string().default(''),
        exchange: z.string().default('NSE'),
        strikeSelection: z.object({
            enabled: z.boolean(),
            underlying: z.string().default('NIFTY'),
            expiry: z.string().default(''),
            optionType: z.enum(['CE', 'PE', 'BOTH']),
            mode: z.enum(['ATM_OFFSET', 'DELTA', 'EXACT_STRIKE']),
            moneyness: z.string().default('ATM'),
            targetDelta: z.coerce.number().default(0.5),
            strikePrice: z.coerce.number().default(0)
        })
    });
    // The contracts the Start button would record now.
    const contractsToRecord = async (chosenText) => {
        try {
            const chosen = chosenText ? chosenChartSchema.parse(JSON.parse(chosenText)) : null;
            const { contracts, indexes, problem } = await deps.algo2Contracts(chosen);
            const symbols = [...new Set(contracts.map((c) => c.symbol))];
            return { contracts: symbols.map((symbol) => ({ symbol, opt: extractOptionMeta({}, symbol).opt })), indexes: [...new Set(indexes.map((i) => i.symbol))], problem };
        } catch (error) {
            return { contracts: [], indexes: [], problem: error?.message || 'The contracts of Algo 2 could not be read.' };
        }
    };

    app.get('/api/recorder/status', async (request) => {
        const allFiles = (await listTickFiles()).sort((a, b) => b.updatedAt - a.updatedAt);
        const dateFilter = String(request.query?.date || '').trim();
        const contractFilter = String(request.query?.contract || '').trim().toUpperCase();
        const files = allFiles.filter((f) => {
            if (dateFilter && f.date !== dateFilter) return false;
            if (contractFilter && !f.contracts.some((c) => c.toUpperCase().includes(contractFilter))) return false;
            return true;
        });
        const availableDates = Array.from(new Set(allFiles.map((f) => f.date).filter(Boolean))).sort().reverse();
        const availableContracts = Array.from(new Set(allFiles.flatMap((f) => f.contracts))).sort();
        return {
            ok: true,
            ...deps.tickRecorder.getState(),
            toRecord: await contractsToRecord(request.query?.chosen),
            keepAwake: deps.keepAwake?.getState?.() || null,
            backtestRunning,
            availableDates,
            availableContracts,
            files
        };
    });

    app.post('/api/recorder/start', async (request, reply) => {
        const { chosen } = z.object({ chosen: chosenChartSchema.nullish() }).parse(request.body || {});
        try {
            return { ok: true, ...(await deps.tickRecorder.start(chosen || null)) };
        } catch (error) {
            return reply.status(error?.statusCode || 500).send({ ok: false, error: error?.message || 'The recording could not be started.' });
        }
    });

    app.post('/api/recorder/stop', async () => ({ ok: true, ...(await deps.tickRecorder.stop()) }));

    // Replay a recording through the real Algo 1 / Algo 2 engines (paper, simulated clock,
    // each algo alone in a worker thread). Works any time, also after market hours.
    app.post('/api/recorder/backtest', async (request, reply) => {
        const body = z.object({
            name: z.string().min(1),
            // The contracts on the screen (CE and PE); omitted: all of the recording.
            symbols: z.array(z.string().min(1)).min(1).max(4).optional(),
            // Saved rule id, 'default' for the default rule, null / omitted to skip that algo.
            algo1RuleId: z.string().min(1).nullable().optional(),
            haHoldRuleId: z.string().min(1).nullable().optional()
        }).parse(request.body || {});
        const name = safeFileName(body.name);
        if (!name) return reply.status(400).send({ ok: false, error: 'Invalid recording path' });
        if (!body.algo1RuleId && !body.haHoldRuleId) {
            return reply.status(400).send({ ok: false, error: 'Pick Algo 1 and/or Algo 2 to test.' });
        }
        if (backtestRunning) {
            return reply.status(409).send({ ok: false, error: 'A replay test is already running. Wait for it to finish.' });
        }

        const pickRule = async (id, store, fallback) => {
            if (!id) return null;
            if (id === 'default') return { ...fallback, id: fallback.id };
            const rules = (await store?.list?.()) || [];
            const found = rules.find((r) => r.id === id);
            if (!found) throw Object.assign(new Error(`Saved rule "${id}" not found.`), { statusCode: 404 });
            return found;
        };

        backtestRunning = true;
        try {
            const algo1Rule = await pickRule(body.algo1RuleId, deps.algoRuleStore, DEFAULT_ALGO_RULE);
            const haHoldRule = await pickRule(body.haHoldRuleId, deps.haHoldRuleStore, DEFAULT_HA_HOLD_RULE);
            const instrumentFor = (symbol) => deps.instrumentService?.getBySymbol?.(symbol) || null;
            let recording;
            try {
                recording = await loadRecordingForReplay({ filePath: path.join(TICKS_DIR, name), instrumentFor, symbols: body.symbols });
            } catch (error) {
                return reply.status(404).send({ ok: false, error: error instanceof Error ? error.message : 'Recording not found' });
            }
            await addSeedBars(recording, deps.historicalCandleService);
            const settings = deps.indicatorSettingsStore?.getSettings?.('default', 'default')?.settings || {};
            // The account's capital, so "% of capital" profit targets mean the same as live.
            let capital = null;
            try {
                capital = Number(await deps.riskManagementService?.getDayCapital?.()) || null;
            } catch {
                capital = null;
            }
            const result = await runRecordingBacktest({
                recording,
                algo1Rule,
                haHoldRule,
                settings,
                haHoldSettings: deps.haHoldRuleStore?.getSettings?.() || null,
                capital
            });
            const describe = (rule, label) => (rule ? {
                id: rule.id,
                label,
                lots: rule.lots,
                chartType: rule.chartType,
                signalSource: rule.signalSource || null,
                entryMode: rule.entryTrigger?.mode || null,
                exitMode: rule.exitTrigger?.mode || null,
                schedule: rule.schedule
            } : null);
            logInfo('Replay test finished', {
                file: name, contracts: result.legs.map((leg) => leg.symbol), ticks: result.ticks,
                algo1Trades: result.algo1?.trades?.length ?? null, haHoldTrades: result.haHold?.trades?.length ?? null
            });
            return {
                ok: true,
                ...result,
                rules: {
                    algo1: describe(algo1Rule, body.algo1RuleId === 'default' ? 'Default Algo 1 rule' : algo1Rule?.id),
                    haHold: describe(haHoldRule, body.haHoldRuleId === 'default' ? 'Default HA Hold rule' : haHoldRule?.id)
                }
            };
        } catch (error) {
            const status = Number(error?.statusCode) || 500;
            if (status >= 500) logError('Replay test failed', { file: name, error: error instanceof Error ? error.message : String(error) });
            return reply.status(status).send({ ok: false, error: error instanceof Error ? error.message : 'Replay test failed' });
        } finally {
            backtestRunning = false;
        }
    });

    // ---- Recording mode: Algo 1 and Algo 2 on a recording instead of the live market ----
    if (deps.recordingSession) {
        const { recordingSession } = deps;
        const answer = (work) => async (request, reply) => {
            try {
                return await work(request, reply);
            } catch (error) {
                if (error instanceof z.ZodError) throw error; // answered in words by the error handler of the app
                const status = error?.statusCode || 500;
                if (status >= 500) logError('Recording mode failed', { error: error?.stack || error?.message });
                return reply.status(status).send({ ok: false, error: error?.message || 'The recording could not be used.' });
            }
        };

        app.post('/api/recording/open', answer(async (request, reply) => {
            const { name } = z.object({ name: z.string().min(1) }).parse(request.body);
            if (!safeFileName(name)) return reply.status(400).send({ ok: false, error: 'Invalid recording path' });
            return { ok: true, state: await recordingSession.open(name) };
        }));
        app.post('/api/recording/control', answer(async (request) => {
            const body = z.object({ action: z.enum(['play', 'pause']).optional(), speed: z.number().optional() }).parse(request.body || {});
            return recordingSession.control(body);
        }));
        app.post('/api/recording/restart', answer(async () => ({ ok: true, state: await recordingSession.restart() })));
        app.post('/api/recording/close', answer(async () => {
            await recordingSession.stop();
            return { ok: true };
        }));

        // The requests of the two tabs.
        app.route({
            method: ['GET', 'POST', 'PUT', 'DELETE'],
            url: '/api/recording/session/*',
            handler: answer(async (request, reply) => {
                const { statusCode, body } = await recordingSession.request({
                    method: request.method, url: request.url.slice('/api/recording/session'.length), body: request.body
                });
                return reply.status(statusCode).send(body);
            })
        });
    }

    app.get('/api/recorder/file/ticks/:name', async (request, reply) => {
        const name = safeFileName(request.params?.name);
        if (!name) {
            return reply.status(400).send({ ok: false, error: 'Invalid recording path' });
        }
        const filePath = path.join(TICKS_DIR, name);
        try {
            const { ticks, gaps } = await readRecordingBundle(filePath);
            const legs = recordingLegs(ticks).map(({ symbol, ticks: own }) => ({
                symbol,
                ...extractOptionMeta(own[0], symbol),
                ticksCount: own.length,
                candles: minuteCandles(own),
                gaps: gaps.filter((gap) => gap.sym === symbol)
            }));
            return { ok: true, name, interval: 'ONE_MINUTE', ticksCount: ticks.length, legs };
        } catch (err) {
            return reply.status(404).send({ ok: false, error: err instanceof Error ? err.message : 'Recording not found' });
        }
    });

    // A recording as one small file, to send to somebody.
    app.get('/api/recorder/share/:name', async (request, reply) => {
        const name = safeFileName(request.params?.name);
        if (!name?.endsWith('.jsonl')) return reply.status(400).send({ ok: false, error: 'Invalid recording path' });
        if (deps.tickRecorder.getState().file === name) {
            return reply.status(409).send({ ok: false, error: 'This recording is still running. Stop it first.' });
        }
        const filePath = path.join(TICKS_DIR, name);
        if (!(await stat(filePath).catch(() => null))) return reply.status(404).send({ ok: false, error: 'Recording not found' });
        const file = createReadStream(filePath);
        const zipped = file.pipe(createGzip());
        file.on('error', (error) => zipped.destroy(error));
        return reply.header('content-type', 'application/gzip').header('content-disposition', `attachment; filename="${name}.gz"`).send(zipped);
    });

    // The other side: a file that somebody sent. The body is handed on as a stream.
    app.addContentTypeParser('application/octet-stream', (_request, payload, done) => done(null, payload));
    app.post('/api/recorder/import', async (request, reply) => {
        try {
            return { ok: true, name: await importRecording(request.body, TICKS_DIR) };
        } catch (error) {
            if (!error?.statusCode) logError('A recording could not be imported', { error: error?.message });
            return reply.status(error?.statusCode || 500).send({ ok: false, error: error?.statusCode ? error.message : 'The recording could not be imported.' });
        }
    });

    app.delete('/api/recorder/file/ticks/:name', async (request, reply) => {
        const name = safeFileName(request.params?.name);
        if (!name) {
            return reply.status(400).send({ ok: false, error: 'Invalid recording path' });
        }
        if (deps.tickRecorder.getState().file === name) {
            return reply.status(409).send({ ok: false, error: 'This recording is still running. Stop it first.' });
        }
        try {
            await unlink(path.join(TICKS_DIR, name));
            return { ok: true };
        } catch {
            return reply.status(404).send({ ok: false, error: 'Recording not found' });
        }
    });

    app.get('/api/execution/metrics', async (request) => {
        const limit = Math.max(1, Math.min(200, Number(request.query?.limit || 50)));
        const summary = deps.executionTimelineTracker?.getSummary?.() || { count: 0 };
        const recent = deps.executionTimelineTracker?.getRecent?.(limit) || [];
        return {
            ok: true,
            summary,
            recent,
            clockSync: deps.clockSyncMonitor?.getHealth?.() || null,
            slippageLimits: deps.accountManager?.getSlippageLimits?.()
                || deps.riskManagementService?.getSlippageLimits?.()
                || { maxSlippagePct: env.MAX_SLIPPAGE_PCT, maxSlippagePts: env.MAX_SLIPPAGE_PTS }
        };
    });

    app.get('/api/execution/slippage', async () => ({
        ok: true,
        slippageLimits: deps.accountManager?.getSlippageLimits?.()
            || deps.riskManagementService?.getSlippageLimits?.()
            || { maxSlippagePct: env.MAX_SLIPPAGE_PCT, maxSlippagePts: env.MAX_SLIPPAGE_PTS }
    }));

    app.post('/api/execution/slippage', async (request) => {
        const body = z.object({
            maxSlippagePct: z.number().min(0.05).max(10).optional(),
            maxSlippagePts: z.number().min(0).max(500).optional()
        }).parse(request.body || {});
        const updated = deps.accountManager?.setSlippageLimits?.(body)
            || deps.riskManagementService?.setSlippageLimits?.(body)
            || { maxSlippagePct: env.MAX_SLIPPAGE_PCT, maxSlippagePts: env.MAX_SLIPPAGE_PTS };
        deps.riskManagementService?.setSlippageLimits?.(updated);
        try {
            const filePath = path.join(process.cwd(), '.data', 'execution-settings.json');
            await mkdir(path.dirname(filePath), { recursive: true });
            const tmp = `${filePath}.${process.pid}.tmp`;
            await writeFile(tmp, JSON.stringify({ ...updated, updatedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
            await rename(tmp, filePath);
        } catch (error) {
            logError('Failed to persist execution slippage settings', { error: error instanceof Error ? error.message : String(error) });
        }
        return { ok: true, slippageLimits: updated };
    });
}

function computeMarketHoursIst() {
    const formatter = new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata',
        hour12: false,
        weekday: 'short',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    });

    const parts = formatter.formatToParts(new Date());
    const partMap = Object.fromEntries(parts.map(p => [p.type, p.value]));

    const weekday = partMap.weekday; // 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'
    const hours = parseInt(partMap.hour, 10);
    const minutes = parseInt(partMap.minute, 10);
    const totalMinutes = hours * 60 + minutes;

    const isWeekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(weekday);
    // Market runs 09:15 to 15:30 IST
    const open = isWeekday && totalMinutes >= (9 * 60 + 15) && totalMinutes <= (15 * 60 + 30);

    return {
        open,
        nowIst: `${partMap.year}-${partMap.month}-${partMap.day} ${partMap.hour}:${partMap.minute}:${partMap.second} IST`
    };
}
