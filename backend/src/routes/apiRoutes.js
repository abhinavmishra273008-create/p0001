import { appendFile, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { env } from '../config.js';
import { logError, logInfo } from '../logger.js';
import { brokerCall } from '../broker/angelRateGate.js';
import { buildPaperSnapshot } from '../services/paperSnapshot.js';
import { parseRecordingMeta, readRecordingBundle, readTickFile } from '../stream/tickRecorder.js';
import { toEpochMs } from '../stream/candleAggregator.js';
import { DEFAULT_ALGO_RULE } from '../accounts/algoRuleStore.js';
import { DEFAULT_HA_HOLD_RULE } from '../accounts/haHoldRuleStore.js';
import { loadRecordingForReplay, runRecordingBacktest } from '../automation/recordingBacktest.js';
import crypto from 'node:crypto';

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
    productType: z.enum(['INTRADAY', 'DELIVERY']).default('INTRADAY'),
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
            return buildPaperSnapshot(deps.brokerRouter, env.PAPER_TRADING_COINS);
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
        // Auto-pin ALL opened option chain contracts (CE & PE with strike/expiry/optionType)
        // for 09:15-15:30 IST backend recording (NOTE: optionChainService returns `result.strikes`).
        const chainStrikes = Array.isArray(result.strikes) ? result.strikes : (Array.isArray(result.rows) ? result.rows : []);
        if (deps.tickRecorder?.pinContracts && chainStrikes.length > 0) {
            const atm = Number(result.atmStrike || 0);
            const sorted = chainStrikes.slice().sort((a, b) => Math.abs(Number(a.strikePrice) - atm) - Math.abs(Number(b.strikePrice) - atm));
            const toPin = [];
            for (const row of sorted.slice(0, 15)) {
                const strike = Number(row.strikePrice) || null;
                const expiry = result.expiry || null;
                if (row.call?.symbol && row.call?.token) {
                    toPin.push({
                        symbol: row.call.symbol,
                        token: row.call.token,
                        exchange: row.call.exchange || 'NFO',
                        exchangeType: row.call.exchangeType ?? 2,
                        strike,
                        expiry,
                        optionType: 'CE'
                    });
                }
                if (row.put?.symbol && row.put?.token) {
                    toPin.push({
                        symbol: row.put.symbol,
                        token: row.put.token,
                        exchange: row.put.exchange || 'NFO',
                        exchangeType: row.put.exchangeType ?? 2,
                        strike,
                        expiry,
                        optionType: 'PE'
                    });
                }
            }
            if (toPin.length > 0) {
                deps.tickRecorder.pinContracts(toPin);
                deps.syncSubscriptions?.();
            }
        }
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

        const isPaperMode = deps.brokerRouter
            ? deps.brokerRouter.isPaperMode()
            : !env.ENABLE_TRADING;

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
        const priceStr = body.orderType === 'LIMIT' && body.price ? String(body.price) : '0';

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

        recentOrderFingerprints.set(fingerprint, now);

        if (isPaperMode) {
            const paperEntry = estPrice;
            const paperStartedAt = Date.now();
            let paperOrderId = `PAPER-${Date.now()}`;
            if (deps.accountManager) {
                const executed = await deps.accountManager.executeOrder({
                    riskService: deps.riskManagementService,
                    primaryRouter: deps.brokerRouter,
                    bypassRisk: reducingOrder,
                    params: {
                        tradingsymbol: symbolRef.symbol,
                        symboltoken: symbolRef.token,
                        transactiontype: body.side,
                        exchange: symbolRef.exchange,
                        ordertype: body.orderType,
                        producttype: body.productType,
                        name: symbolRef.name,
                        instrumentType: symbolRef.instrumentType,
                        strikePrice: symbolRef.strike,
                        expiryDate: symbolRef.expiry,
                        optionType: symbolRef.instrumentType === 'OPTIDX' || symbolRef.instrumentType === 'OPTSTK'
                            ? (symbolRef.symbol.endsWith('CE') ? 'CE' : symbolRef.symbol.endsWith('PE') ? 'PE' : '-')
                            : '-',
                        quantity: body.quantity,
                        price: paperEntry
                    }
                });
                if (executed.orderId) paperOrderId = executed.orderId;
                if (executed.status === 'REJECTED') {
                    return reply.status(423).send({ ok: false, error: executed.error || 'Order rejected by risk or broker' });
                }
            }
            if (deps.streamClient?.upsertSubscription) {
                void deps.streamClient.upsertSubscription(symbolRef, 3).catch(() => {});
            }
            deps.onOrderExecuted?.();
            return {
                ok: true,
                orderId: paperOrderId,
                paperMode: true,
                latencyMs: Date.now() - paperStartedAt,
                message: body.orderType === 'LIMIT'
                    ? `Paper LIMIT order placed at ₹${paperEntry.toFixed(2)}`
                    : `Paper trade executed at ₹${paperEntry.toFixed(2)}`
            };
        }

        if (!isPaperMode && !env.ENABLE_TRADING) {
            return reply.status(403).send({
                error: 'Live trading is disabled. Real orders will not be sent to Angel One.'
            });
        }

        // Without a price the value limit above evaluates 0 and passes, so a
        // live MARKET order on a symbol with no fresh tick would skip it.
        if (!isPaperMode && env.MAX_ORDER_VALUE > 0 && !(estPrice > 0)) {
            recentOrderFingerprints.delete(fingerprint);
            if (deps.streamClient?.upsertSubscription) {
                void deps.streamClient.upsertSubscription(symbolRef, 3).catch(() => {});
            }
            return reply.status(409).send({
                ok: false,
                error: `No live price for ${symbolRef.symbol}, so the order value limit cannot be checked. Retry in a moment or use a LIMIT price.`
            });
        }

        const orderParams = {
            variety,
            tradingsymbol: symbolRef.symbol,
            symboltoken: symbolRef.token,
            transactiontype: body.side,
            exchange: symbolRef.exchange,
            ordertype: body.orderType,
            producttype: body.productType,
            duration: 'DAY',
            price: priceStr,
            squareoff: '0',
            stoploss: '0',
            quantity: String(body.quantity)
        };

        const intentId = crypto.randomUUID();
        const idempotencyKey = `${fingerprint}:${Math.floor(Date.now() / 3000)}`;
        let intent = null;
        const auditDirReady = ensureAuditDir();
        if (deps.durableOrderStore) {
            intent = await deps.durableOrderStore.createIntent({
                intentId,
                accountId: 'PRIMARY',
                idempotencyKey,
                params: orderParams
            });
            if (intent.status === 'SUBMITTED' && intent.brokerOrderId) {
                return { ok: true, orderId: intent.brokerOrderId, duplicate: true, message: 'Existing submitted order returned; no duplicate order was sent.' };
            }
            if (intent.status === 'UNKNOWN') {
                return reply.status(409).send({ ok: false, ambiguous: true, error: 'This order is UNKNOWN. Reconcile the broker Order Book before retrying.' });
            }
            if (intent.intentId !== intentId) {
                return reply.status(409).send({ ok: false, duplicate: true, error: 'Duplicate order intent already exists. No duplicate broker call was sent.' });
            }
        }

        const auditEntry = {
            at: new Date().toISOString(),
            status: 'PENDING_SUBMISSION',
            orderParams,
            estValue: totalValue,
            source: 'trader-dashboard'
        };

        // Persist pre-order audit before communicating with broker. The audit
        // directory was created in parallel with the intent write above.
        await auditDirReady;
        await appendFile(path.join(AUDIT_DIR, 'orders.log'), JSON.stringify(auditEntry) + '\n');
        const orderStartedAt = Date.now();

        try {
            logInfo('Placing live order with BrokerRouter', { symbol: symbolRef.symbol, side: body.side, quantity: body.quantity });

            let response;
            if (deps.accountManager) {
                const executed = await deps.accountManager.executeOrder({
                    riskService: deps.riskManagementService,
                    primaryRouter: deps.brokerRouter,
                    bypassRisk: reducingOrder,
                    skipOrderStore: true,
                    // A live MARKET order carries price 0: track it at the live price until the
                    // broker reconciliation replaces it with the real average fill.
                    entryPrice: estPrice,
                    params: orderParams
                });
                response = executed.response || {
                    status: executed.status === 'SUBMITTED',
                    orderId: executed.orderId,
                    message: executed.error
                };
            } else if (deps.brokerRouter) {
                response = await deps.brokerRouter.placeOrder(orderParams);
            } else {
                // Never call the SDK directly: that would skip every LiveBroker safety guard.
                throw new Error('Broker router unavailable; live order not sent.');
            }

            auditEntry.response = response;
            auditEntry.status = (response && (response.status === true || response.status === 'success' || response.data?.orderid))
                ? 'SUBMITTED'
                : 'REJECTED';
            auditEntry.latencyMs = Date.now() - orderStartedAt;
            // The broker has answered. Record the outcome without making the
            // trader wait for disk; each store keeps its own writes ordered.
            if (deps.durableOrderStore && intent) {
                const recorded = auditEntry.status === 'SUBMITTED'
                    ? deps.durableOrderStore.markSubmitted(
                        intent.intentId,
                        response.data?.orderid || response.data?.uniqueorderid || null,
                        response
                    )
                    : deps.durableOrderStore.markRejected(intent.intentId, response);
                void Promise.resolve(recorded).catch((error) => logError('Order intent update failed', { error: error?.message }));
            }
            void appendFile(path.join(AUDIT_DIR, 'orders.log'), JSON.stringify(auditEntry) + '\n')
                .catch((error) => logError('Order audit write failed', { error: error?.message }));

            if (response && (response.status === true || response.status === 'success' || response.data?.orderid)) {
                cachedOrderBook.updatedAt = 0; // Invalidate cache so next fetch gets fresh book immediately
                deps.onOrderExecuted?.();
                const orderId = response.data?.orderid || response.data?.uniqueorderid || 'ORDER_PLACED';
                if (!deps.accountManager) {
                    deps.riskManagementService?.registerEntry({
                        symbol: symbolRef.symbol,
                        side: body.side,
                        quantity: body.quantity,
                        entryPrice: estPrice,
                        exchange: symbolRef.exchange,
                        token: symbolRef.token,
                        productType: body.productType
                    });
                }
                if (deps.streamClient?.upsertSubscription) {
                    void deps.streamClient.upsertSubscription(symbolRef, 3).catch(() => {});
                }

                return {
                    ok: true,
                    orderId,
                    data: response.data,
                    latencyMs: auditEntry.latencyMs,
                    message: response.message || 'Order placed successfully'
                };
            } else {
                return reply.status(400).send({
                    error: response?.message || 'Order rejected by broker'
                });
            }
        } catch (error) {
            logError('SmartAPI order placement failed or timed out', error);
            auditEntry.status = 'AMBIGUOUS_TIMEOUT';
            auditEntry.error = error instanceof Error ? error.message : String(error);
            if (deps.durableOrderStore && intent) {
                const reconciled = await deps.durableOrderStore.markUnknownAndReconcile(
                    intent.intentId,
                    () => deps.brokerRouter ? deps.brokerRouter.getOrderBook() : Promise.resolve({ data: [] })
                );
                auditEntry.status = reconciled?.status === 'SUBMITTED' ? 'RECONCILED_SUBMITTED' : 'UNKNOWN';
                auditEntry.brokerOrderId = reconciled?.brokerOrderId || null;
            }
            await appendFile(path.join(AUDIT_DIR, 'orders.log'), JSON.stringify(auditEntry) + '\n');

            return reply.status(504).send({
                error: 'Order request timed out. No retry was sent. Reconcile the broker Order Book before retrying.',
                ambiguous: true,
                status: auditEntry.status,
                brokerOrderId: auditEntry.brokerOrderId || null
            });
        }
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
            let book;
            if (deps.brokerRouter) {
                book = await deps.brokerRouter.getOrderBook();
            } else {
                await deps.sessionManager.getValidSession();
                const sdk = deps.sessionManager.getSdk();
                book = await brokerCall('getOrderBook', () => sdk.getOrderBook(), { retryable: true, dedupeKey: 'orderbook', cacheTtlMs: 5_000 });
            }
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
            let trades;
            if (deps.brokerRouter) {
                trades = await deps.brokerRouter.getTradeBook();
            } else {
                await deps.sessionManager.getValidSession();
                const sdk = deps.sessionManager.getSdk();
                trades = await brokerCall('getTradeBook', () => sdk.getTradeBook(), { retryable: true, dedupeKey: 'tradebook', cacheTtlMs: 5_000 });
            }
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
                error: `ctc_lock_points (${ctcLock}) must be strictly less than ctc_trigger_points (${ctcTrigger}).`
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
        await deps.riskManagementService.exitAll('MANUAL_RISK_EXIT');
        return deps.riskManagementService.getStatus();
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
        return { ok: true, stopAll: deps.signalManager.setStopAll(body.stop) };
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
            return reply.status(400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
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
            return reply.status(400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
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
            const pinList = [ceRes?.contract, peRes?.contract].filter((c) => c?.symbol && c?.token);
            if (pinList.length > 0 && deps.tickRecorder?.pinContracts) {
                deps.tickRecorder.pinContracts(pinList);
                deps.syncSubscriptions?.();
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
        if (resolved?.ok && resolved.contract?.symbol && resolved.contract?.token && deps.tickRecorder?.pinContract) {
            deps.tickRecorder.pinContract(resolved.contract);
            deps.syncSubscriptions?.();
        }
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
            return reply.status(400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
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
            return reply.status(400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    app.post('/api/ha-hold/rules', async (request, reply) => {
        const body = z.object({
            id: z.string().optional(),
            enabled: z.boolean().optional(),
            accountId: z.string().nullable().optional(),
            lots: z.number().int().min(1).optional(),
            maxEntriesPerDay: z.number().int().min(1).nullable().optional(),
            reentryDelaySec: z.number().int().min(0).max(3600).nullable().optional(),
            allowSameCandleReentry: z.boolean().optional(),
            filterBar: z.enum(['auto', 'forming', 'closed']).optional(),
            signalSource: z.enum(['CONTRACT', 'SPOT']).optional(),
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
            }).optional(),
            schedule: z.object({
                startTime: z.string().optional(),
                noNewEntryAfter: z.string().optional(),
                squareOffTime: z.string().optional(),
                squareOffAtEndTime: z.boolean().optional()
            }).optional(),
            entryTrigger: z.object({
                mode: z.enum(['CANDLE_GREEN_TICK', 'CANDLE_GREEN_CLOSE', 'HA_GREEN_TICK', 'HA_GREEN_CLOSE']).optional(),
                tickBufferPoints: z.number().optional()
            }).optional(),
            haHold: z.object({
                initialStopEnabled: z.boolean().optional(),
                stopBufferPts: z.number().min(0).nullable().optional(),
                targetPts: z.number().min(0).nullable().optional()
            }).optional(),
            entryFilters: z.array(z.object({ indicator: z.string(), enabled: z.boolean().optional() })).max(20).optional()
        }).parse(request.body);
        if (!deps.haHoldManager) return reply.status(503).send({ ok: false, error: 'HA Hold manager unavailable' });
        try {
            const saved = await deps.haHoldManager.saveRule(body);
            const warnings = Array.isArray(saved?._warnings) ? saved._warnings : [];
            return { ok: true, rule: saved, warnings };
        } catch (error) {
            return reply.status(400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    app.post('/api/ha-hold/manual-entry', async (request, reply) => {
        const body = z.object({
            ruleId: z.string().min(1),
            optionType: z.enum(['CE', 'PE']).optional()
        }).parse(request.body || {});
        if (!deps.haHoldManager) return reply.status(503).send({ ok: false, error: 'HA Hold manager unavailable' });
        try {
            const res = await deps.haHoldManager.manualStartEntry(body.ruleId, { optionType: body.optionType || null });
            if (res?.status !== 'SUBMITTED') {
                return reply.status(409).send({ ok: false, ...res });
            }
            return { ok: true, ...res };
        } catch (error) {
            return reply.status(400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    app.post('/api/ha-hold/manual-exit', async (request, reply) => {
        const body = z.object({
            legKey: z.string().min(1)
        }).parse(request.body || {});
        if (!deps.haHoldManager) return reply.status(503).send({ ok: false, error: 'HA Hold manager unavailable' });
        try {
            const res = await deps.haHoldManager.manualExitLeg(body.legKey);
            return { ok: res?.status === 'SUBMITTED', ...res };
        } catch (error) {
            return reply.status(400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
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
    const RECORDINGS_DIR = path.join(process.cwd(), '.data', 'recordings');
    const TICKS_DIR = deps.tickRecorder?.dir || path.join(process.cwd(), '.data', 'ticks');

    const safeFileName = (name) => {
        const clean = path.basename(String(name || '').trim());
        if (!clean || clean !== name || clean.includes('..') || !/^[A-Za-z0-9._-]+$/.test(clean)) {
            return null;
        }
        return clean;
    };

    const listDirFiles = async (dir, type, ext) => {
        try {
            const names = await readdir(dir);
            const items = [];
            for (const name of names) {
                if (!name.endsWith(ext)) continue;
                try {
                    const info = await stat(path.join(dir, name));
                    const meta = parseRecordingMeta(name, type);
                    items.push({
                        type,
                        name,
                        contract: meta.contract,
                        date: meta.date,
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
    const recorderState = () => deps.tickRecorder?.getState?.() || {
        recording: Boolean(deps.tickRecorder?.enabled),
        buffered: Number(deps.tickRecorder?.buffered || 0),
        errors: Number(deps.tickRecorder?.errors || 0)
    };

    app.get('/api/recorder/status', async (request) => {
        const [tickFiles, snapFiles] = await Promise.all([
            listDirFiles(TICKS_DIR, 'ticks', '.jsonl'),
            listDirFiles(RECORDINGS_DIR, 'recordings', '.json')
        ]);
        const allFiles = [...snapFiles, ...tickFiles].sort((a, b) => b.updatedAt - a.updatedAt);
        const dateFilter = String(request.query?.date || '').trim();
        const contractFilter = String(request.query?.contract || '').trim().toUpperCase();
        const files = allFiles.filter((f) => {
            if (dateFilter && f.date !== dateFilter) return false;
            if (contractFilter && !String(f.contract || f.name || '').toUpperCase().includes(contractFilter)) return false;
            return true;
        });
        const availableDates = Array.from(new Set(allFiles.map((f) => f.date).filter(Boolean))).sort().reverse();
        const availableContracts = Array.from(new Set(allFiles.map((f) => f.contract).filter(Boolean))).sort();
        return {
            ok: true,
            ...recorderState(),
            backtestRunning,
            availableDates,
            availableContracts,
            files
        };
    });

    app.post('/api/recorder/toggle', async (request, reply) => {
        const body = z.object({
            enabled: z.boolean(),
            // Symbols to add/keep subscribed while recording (merged into existing pins unless replacePinned=true).
            symbols: z.array(z.string().min(1)).max(60).optional(),
            replacePinned: z.boolean().optional()
        }).parse(request.body || {});
        if (!deps.tickRecorder) return reply.status(503).send({ ok: false, error: 'Tick recorder unavailable' });
        let pinned;
        const unknownSymbols = [];
        if (Array.isArray(body.symbols) && (body.symbols.length > 0 || body.replacePinned === true)) {
            pinned = [];
            for (const raw of body.symbols) {
                const ref = deps.instrumentService?.getBySymbol?.(raw.trim().toUpperCase()) || deps.instrumentService?.getBySymbol?.(raw.trim());
                if (ref?.token) {
                    pinned.push({
                        symbol: ref.symbol,
                        token: String(ref.token),
                        exchange: ref.exchange,
                        exchangeType: ref.exchangeType,
                        strike: ref.strike ?? null,
                        expiry: ref.expiry || null
                    });
                } else {
                    unknownSymbols.push(raw);
                }
            }
        }
        if (deps.tickRecorder.setEnabled) {
            await deps.tickRecorder.setEnabled(body.enabled, pinned, { replacePinned: body.replacePinned === true });
        } else {
            deps.tickRecorder.enabled = body.enabled;
            if (!body.enabled) await deps.tickRecorder.flush();
        }
        deps.syncSubscriptions?.();
        const state = recorderState();
        logInfo('Live tick recorder toggled', { enabled: state.recording, pinned: (state.pinned || []).map((p) => p.symbol) });
        // Unknown symbols are not kept subscribed; everything already streaming is still recorded.
        return { ok: true, ...state, unknownSymbols };
    });

    // Replay a recording through the real Algo 1 / Algo 2 engines (paper, simulated clock,
    // each algo alone in a worker thread). Works any time, also after market hours.
    app.post('/api/recorder/backtest', async (request, reply) => {
        const body = z.object({
            type: z.enum(['ticks', 'recordings']),
            name: z.string().min(1),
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
            const haHoldRule = await pickRule(body.haHoldRuleId, deps.haHoldRuleStore, {
                ...DEFAULT_HA_HOLD_RULE,
                maxEntriesPerDay: 20,
                reentryDelaySec: 0,
                haHold: { initialStopEnabled: false, stopBufferPts: null, targetPts: 10 }
            });
            const instrumentFor = (symbol) => deps.instrumentService?.getBySymbol?.(symbol) || null;
            const filePath = path.join(body.type === 'ticks' ? TICKS_DIR : RECORDINGS_DIR, name);
            let recording;
            try {
                recording = await loadRecordingForReplay({ type: body.type, filePath, instrumentFor });
            } catch (error) {
                return reply.status(404).send({ ok: false, error: error instanceof Error ? error.message : 'Recording not found' });
            }
            const instrument = instrumentFor(recording.symbol);
            // Past 1-minute candles before the recording (from the disk cache only, no broker
            // call) so indicators and Heikin-Ashi start from the same bars the chart had.
            let seedBars = [];
            if (recording.source === 'ticks' && recording.token && deps.historicalCandleService?.getCandles) {
                try {
                    const res = await deps.historicalCandleService.getCandles({
                        exchange: recording.exchange,
                        symboltoken: recording.token,
                        interval: 'ONE_MINUTE',
                        symbol: recording.symbol,
                        allowBroker: false
                    });
                    seedBars = Array.isArray(res) ? res : (res?.candles || []);
                } catch {
                    seedBars = [];
                }
            }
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
                instrument,
                seedBars,
                capital
            });
            const describe = (rule, label) => (rule ? {
                id: rule.id,
                label,
                lots: rule.lots,
                chartType: rule.chartType,
                entryMode: rule.entryTrigger?.mode || null,
                exitMode: rule.exitTrigger?.mode || null,
                schedule: rule.schedule,
                haHold: rule.haHold || null
            } : null);
            logInfo('Replay test finished', {
                file: name, symbol: result.symbol, ticks: result.ticks,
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

    app.post('/api/recorder/snapshot', async (request, reply) => {
        const body = z.object({
            symbol: z.string().min(1),
            interval: z.string().default('ONE_MINUTE'),
            candles: z.array(z.object({
                time: z.number(),
                open: z.number(),
                high: z.number(),
                low: z.number(),
                close: z.number(),
                volume: z.number().optional()
            })).min(1)
        }).parse(request.body || {});

        await mkdir(RECORDINGS_DIR, { recursive: true });
        const symSafe = body.symbol.toUpperCase().replace(/[^A-Za-z0-9._-]/g, '_');
        const istStamp = new Date(Date.now() + 19_800_000).toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const name = `${symSafe}-${istStamp}.json`;
        const filePath = path.join(RECORDINGS_DIR, name);
        const payload = {
            version: 1,
            symbol: body.symbol.toUpperCase(),
            interval: body.interval,
            savedAt: Date.now(),
            candles: body.candles
        };
        await writeFile(filePath, JSON.stringify(payload), 'utf8');
        logInfo('Chart snapshot recorded', { symbol: payload.symbol, candles: payload.candles.length, file: name });
        return reply.send({ ok: true, file: { type: 'recordings', name, symbol: payload.symbol, count: payload.candles.length } });
    });

    app.get('/api/recorder/file/:type/:name', async (request, reply) => {
        const type = request.params?.type;
        const name = safeFileName(request.params?.name);
        if (!name || (type !== 'ticks' && type !== 'recordings')) {
            return reply.status(400).send({ ok: false, error: 'Invalid recording path' });
        }
        const dir = type === 'ticks' ? TICKS_DIR : RECORDINGS_DIR;
        const filePath = path.join(dir, name);
        try {
            if (type === 'recordings') {
                const raw = await readFile(filePath, 'utf8');
                const parsed = JSON.parse(raw);
                return {
                    ok: true,
                    type,
                    name,
                    symbol: parsed.symbol || name.replace(/\.json$/, ''),
                    interval: parsed.interval || 'ONE_MINUTE',
                    savedAt: parsed.savedAt || null,
                    candles: Array.isArray(parsed.candles) ? parsed.candles : []
                };
            }
            const bundle = await readRecordingBundle(filePath);
            const ticks = bundle.ticks;
            const buckets = new Map();
            let symbol = '';
            for (const t of ticks) {
                if (!symbol && t.sym) symbol = t.sym;
                const ms = toEpochMs(t.et) || Number(t.rt) || 0;
                if (!(ms > 0)) continue;
                const bucketSec = Math.floor(ms / 60_000) * 60;
                const price = Number(t.ltp);
                if (!(price > 0)) continue;
                const existing = buckets.get(bucketSec);
                if (!existing) {
                    buckets.set(bucketSec, {
                        time: bucketSec,
                        open: price,
                        high: price,
                        low: price,
                        close: price,
                        volume: Number(t.q || 0)
                    });
                } else {
                    if (price > existing.high) existing.high = price;
                    if (price < existing.low) existing.low = price;
                    existing.close = price;
                    existing.volume += Number(t.q || 0);
                }
            }
            const candles = Array.from(buckets.values()).sort((a, b) => a.time - b.time);
            return {
                ok: true,
                type,
                name,
                symbol: symbol || name.replace(/\.jsonl$/, ''),
                interval: 'ONE_MINUTE',
                ticksCount: ticks.length,
                gaps: bundle.gaps,
                recordedTrades: bundle.trades,
                candles
            };
        } catch (err) {
            return reply.status(404).send({ ok: false, error: err instanceof Error ? err.message : 'Recording not found' });
        }
    });

    app.delete('/api/recorder/file/:type/:name', async (request, reply) => {
        const type = request.params?.type;
        const name = safeFileName(request.params?.name);
        if (!name || (type !== 'ticks' && type !== 'recordings')) {
            return reply.status(400).send({ ok: false, error: 'Invalid recording path' });
        }
        const dir = type === 'ticks' ? TICKS_DIR : RECORDINGS_DIR;
        try {
            await unlink(path.join(dir, name));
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
