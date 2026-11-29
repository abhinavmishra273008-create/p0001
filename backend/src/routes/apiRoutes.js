import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { env } from '../config.js';
import { logError, logInfo } from '../logger.js';
import { brokerCall } from '../broker/angelRateGate.js';

const candleSchema = z.object({
    exchange: z.string().optional(),
    symboltoken: z.union([z.string(), z.number()]).transform((value) => String(value).trim()).optional(),
    interval: z.string().default('ONE_MINUTE'),
    fromdate: z.string().optional(),
    todate: z.string().optional(),
    symbol: z.string().optional()
});

const orderSchema = z.object({
    confirm: z.literal(true),
    symbol: z.string().min(1),
    side: z.enum(['BUY', 'SELL']),
    orderType: z.enum(['MARKET', 'LIMIT']).default('MARKET'),
    productType: z.enum(['INTRADAY', 'DELIVERY']).default('INTRADAY'),
    variety: z.enum(['NORMAL', 'AMO']).optional(),
    quantity: z.number().int().positive(),
    price: z.number().positive().optional()
});

function authTokenFromHeader(header) {
    if (!header) return null;
    const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : header;
    return token.trim() || null;
}

const loginFailures = new Map();

export async function registerApiRoutes(app, deps) {
    app.get('/api/health', async () => {
        return {
            ok: true,
            streamState: deps.getConnectionState(),
            watchlistSize: deps.getWatchlist().length,
            serverTime: Date.now(),
            tradingEnabled: env.ENABLE_TRADING,
            maxOrderQty: env.MAX_ORDER_QTY,
            maxOrderValue: env.MAX_ORDER_VALUE,
            marketHoursIst: computeMarketHoursIst()
        };
    });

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
            || authTokenFromHeader(request.headers.authorization)
            || request.query?.token;
        return { authenticated: Boolean(token && deps.hasDashboardSession(token)) };
    });

    app.post('/api/dashboard/logout', async (request, reply) => {
        const token = request.cookies.dash_auth
            || authTokenFromHeader(request.headers.authorization)
            || request.query?.token;
        if (token) {
            deps.clearDashboardSession(token);
        }
        reply.clearCookie('dash_auth', { path: '/' });
        return { ok: true };
    });

    app.get('/api/instruments/search', async (request) => {
        const query = z.object({ q: z.string().min(1) }).parse(request.query);
        const data = deps.instrumentService.search(query.q, 30);
        return { data };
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
            const paperRes = await deps.brokerRouter.getAccountSummary();
            const data = paperRes?.data || paperRes || {};
            const posRes = await deps.brokerRouter.getPositions().catch(() => ({ data: [] }));
            const positions = Array.isArray(posRes?.data) ? posRes.data : [];
            const coins = data.coins ?? 10000;
            return {
                isPaper: true,
                currency: 'COINS',
                coins,
                margin: {
                    availableCash: coins,
                    usedMargin: data.usedMargin ?? 0
                },
                dayPnl: data.dayPnl ?? 0,
                realizedPnl: data.realizedPnl ?? 0,
                unrealizedPnl: data.unrealizedPnl ?? 0,
                positions
            };
        }
        return deps.accountService.getSnapshot();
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
            fromdate: body.fromdate,
            todate: body.todate,
            symbol: symbol || null
        });
        if (!result.ok && (!Array.isArray(result.candles) || result.candles.length === 0)) {
            return reply.status(503).send({
                error: result.error || result.message || 'Historical candles unavailable',
                message: result.message || result.error,
                data: []
            });
        }
        return {
            ok: true,
            data: result.candles,
            count: result.candles.length,
            fromCache: result.fromCache ?? false,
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

        if (!deps.brokerRouter) {
            return reply.status(503).send({ error: 'Broker router unavailable' });
        }

        try {
            const res = await deps.brokerRouter.setMode(body.mode, { confirmLive: Boolean(body.confirmLive) });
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

    app.post('/api/broker/reset-paper', async () => {
        if (!deps.brokerRouter) return { ok: false, error: 'Broker router unavailable' };
        const res = await deps.brokerRouter.resetPaper(10000);
        return { ok: true, data: res?.data || res, message: 'Paper balance reset to 🪙 10,000 Coins' };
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

        const isPaperMode = deps.brokerRouter
            ? deps.brokerRouter.isPaperMode()
            : !env.ENABLE_TRADING;

        if (deps.riskManagementService && !deps.riskManagementService.canTrade()) {
            const status = deps.riskManagementService.getStatus();
            return reply.status(423).send({
                ok: false,
                error: `Algo stopped: ${status.haltReason || 'risk halt active'}`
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
        recentOrderFingerprints.set(fingerprint, now);

        if (body.quantity > env.MAX_ORDER_QTY) {
            return reply.status(400).send({
                error: `Order quantity (${body.quantity}) exceeds configured safety limit (${env.MAX_ORDER_QTY}).`
            });
        }

        const symbolRef = deps.instrumentService.getBySymbol(body.symbol);
        if (!symbolRef) {
            return reply.status(404).send({ error: `Symbol "${body.symbol}" not found in instrument directory.` });
        }

        const latestTick = deps.getLatestTicks()[symbolRef.symbol]?.tick;
        const estPrice = body.price || latestTick?.ltp || 0;
        const totalValue = body.quantity * estPrice;

        if (totalValue > env.MAX_ORDER_VALUE) {
            return reply.status(400).send({
                error: `Estimated order value (₹${totalValue.toFixed(2)}) exceeds configured safety limit (₹${env.MAX_ORDER_VALUE}).`
            });
        }

        const marketHours = computeMarketHoursIst();
        const variety = body.variety || (marketHours.open ? 'NORMAL' : 'AMO');
        const priceStr = body.orderType === 'LIMIT' && body.price ? String(body.price) : '0';

        if (isPaperMode) {
            const paperEntry = estPrice > 0 ? estPrice : 100;
            let paperOrderId = `PAPER-${Date.now()}`;
            if (deps.brokerRouter) {
                const res = await deps.brokerRouter.placeOrder({
                    tradingsymbol: symbolRef.symbol,
                    symboltoken: symbolRef.token,
                    transactiontype: body.side,
                    exchange: symbolRef.exchange,
                    ordertype: body.orderType,
                    producttype: body.productType,
                    quantity: body.quantity,
                    price: paperEntry
                });
                if (res?.data?.orderid) {
                    paperOrderId = res.data.orderid;
                    deps.riskManagementService?.registerEntry({
                        symbol: symbolRef.symbol,
                        side: body.side,
                        quantity: body.quantity,
                        entryPrice: paperEntry,
                        exchange: symbolRef.exchange,
                        token: symbolRef.token,
                        productType: body.productType
                    });
                }
            }
            return {
                ok: true,
                orderId: paperOrderId,
                paperMode: true,
                message: `Paper trade executed at ₹${paperEntry.toFixed(2)}`
            };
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

        const auditDir = path.join(process.cwd(), 'audit');
        await mkdir(auditDir, { recursive: true });
        const auditEntry = {
            at: new Date().toISOString(),
            status: 'PENDING_SUBMISSION',
            orderParams,
            estValue: totalValue,
            source: 'trader-dashboard'
        };

        // Persist pre-order intent before communicating with broker
        await appendFile(path.join(auditDir, 'orders.log'), JSON.stringify(auditEntry) + '\n');

        try {
            logInfo('Placing live order with BrokerRouter', { symbol: symbolRef.symbol, side: body.side, quantity: body.quantity });

            let response;
            if (deps.brokerRouter) {
                response = await deps.brokerRouter.placeOrder(orderParams);
            } else {
                await deps.sessionManager.getValidSession();
                const sdk = deps.sessionManager.getSdk();
                response = await brokerCall('orderMutations', () => sdk.placeOrder(orderParams), { retryable: false });
            }

            auditEntry.response = response;
            auditEntry.status = (response && (response.status === true || response.status === 'success' || response.data?.orderid))
                ? 'SUBMITTED'
                : 'REJECTED';
            await appendFile(path.join(auditDir, 'orders.log'), JSON.stringify(auditEntry) + '\n');

            if (response && (response.status === true || response.status === 'success' || response.data?.orderid)) {
                cachedOrderBook.updatedAt = 0; // Invalidate cache so next fetch gets fresh book immediately
                const orderId = response.data?.orderid || response.data?.uniqueorderid || 'ORDER_PLACED';
                deps.riskManagementService?.registerEntry({
                    symbol: symbolRef.symbol,
                    side: body.side,
                    quantity: body.quantity,
                    entryPrice: estPrice,
                    exchange: symbolRef.exchange,
                    token: symbolRef.token,
                    productType: body.productType
                });

                return {
                    ok: true,
                    orderId,
                    data: response.data,
                    message: response.message || 'Order placed successfully'
                };
            } else {
                return reply.status(400).send({
                    error: response?.message || 'Order rejected by broker',
                    detail: response
                });
            }
        } catch (error) {
            logError('SmartAPI order placement failed or timed out', error);
            auditEntry.status = 'AMBIGUOUS_TIMEOUT';
            auditEntry.error = error instanceof Error ? error.message : String(error);
            await appendFile(path.join(auditDir, 'orders.log'), JSON.stringify(auditEntry) + '\n');

            return reply.status(504).send({
                error: 'Order request timed out. Please check Order History before retrying to prevent duplicate execution.',
                ambiguous: true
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

    // Risk-management status and day reset APIs
    app.get('/api/risk/status', async () => deps.riskManagementService
        ? deps.riskManagementService.getStatus()
        : { ok: false, error: 'Risk management unavailable' });

    app.post('/api/risk/reset-day', async () => {
        if (deps.riskManagementService) deps.riskManagementService.resetDayIfNeeded();
        return deps.riskManagementService?.getStatus() || { ok: false, error: 'Risk management unavailable' };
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
