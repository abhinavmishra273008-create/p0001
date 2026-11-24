import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { env } from '../config.js';
import { logError, logInfo } from '../logger.js';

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
    price: z.number().positive().optional(),
    maxLoss: z.number().positive().optional(),
    enableC2C: z.boolean().optional(),
    c2cTriggerPct: z.number().positive().optional()
});

function authTokenFromHeader(header) {
    if (!header) return null;
    const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : header;
    return token.trim() || null;
}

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
        if (!deps.verifyDashboardPassword(body.password)) {
            return reply.status(401).send({ error: 'Invalid credentials' });
        }
        const sessionId = deps.createDashboardSession();
        reply.setCookie('dash_auth', sessionId, {
            httpOnly: true,
            sameSite: 'lax',
            secure: false,
            path: '/'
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

    // IPO Listing API
    app.get('/api/ipo', async () => {
        const data = await deps.ipoService.getAll();
        return { ok: true, data };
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
            const res = await sdk.putCallRatio();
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
            const res = await sdk.oIBuildup(query);
            return { ok: true, data: Array.isArray(res?.data) ? res.data : [] };
        } catch {
            return { ok: true, data: [] };
        }
    });

    const recentOrderFingerprints = new Map();

    // Order Placement (Live Execution) with Safety & Duplicate Protection
    app.post('/api/trade/order', async (request, reply) => {
        const body = orderSchema.parse(request.body);

        if (!env.ENABLE_TRADING) {
            return reply.status(403).send({
                error: 'Trading is disabled in server configuration (ENABLE_TRADING=false).'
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
            await deps.sessionManager.getValidSession();
            const sdk = deps.sessionManager.getSdk();
            logInfo('Placing live order with SmartAPI', { symbol: symbolRef.symbol, side: body.side, quantity: body.quantity });

            const response = await sdk.placeOrder(orderParams);
            auditEntry.response = response;
            auditEntry.status = (response && (response.status === true || response.status === 'success' || response.data?.orderid))
                ? 'SUBMITTED'
                : 'REJECTED';
            await appendFile(path.join(auditDir, 'orders.log'), JSON.stringify(auditEntry) + '\n');

            if (response && (response.status === true || response.status === 'success' || response.data?.orderid)) {
                const orderId = response.data?.orderid || response.data?.uniqueorderid || 'ORDER_PLACED';

                // Automatically register Risk Guard (Max Loss Stop Loss & Cost-to-Cost)
                let guard = null;
                if (deps.positionGuardService && (body.maxLoss || body.enableC2C)) {
                    guard = deps.positionGuardService.addGuard({
                        symbol: symbolRef.symbol,
                        side: body.side,
                        quantity: body.quantity,
                        entryPrice: estPrice,
                        productType: body.productType,
                        maxLoss: body.maxLoss,
                        enableC2C: body.enableC2C,
                        c2cTriggerPct: body.c2cTriggerPct,
                        orderId
                    });
                }

                return {
                    ok: true,
                    orderId,
                    data: response.data,
                    guard,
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

            // Attempt reconciliation via Order Book without blind retry
            try {
                const book = await deps.sessionManager.getSdk().getOrderBook();
                const matched = Array.isArray(book?.data)
                    ? book.data.find(o => o.tradingsymbol === symbolRef.symbol && o.transactiontype === body.side && String(o.quantity) === String(body.quantity))
                    : null;

                if (matched) {
                    logInfo('Order confirmed from order book after network timeout', { orderId: matched.orderid });
                    return {
                        ok: true,
                        orderId: matched.orderid,
                        reconciled: true,
                        message: 'Order verified in order book after timeout'
                    };
                }
            } catch {
                // Ignore secondary order book query failure
            }

            return reply.status(504).send({
                error: 'Order request timed out. Please check Order History before retrying to prevent duplicate execution.',
                ambiguous: true
            });
        }
    });

    // Order Book & Trade Book
    app.get('/api/trade/orders', async () => {
        try {
            await deps.sessionManager.getValidSession();
            const sdk = deps.sessionManager.getSdk();
            const book = await sdk.getOrderBook();
            return { ok: true, data: Array.isArray(book?.data) ? book.data : [] };
        } catch (err) {
            return { ok: true, data: [] };
        }
    });

    app.get('/api/trade/trades', async () => {
        try {
            await deps.sessionManager.getValidSession();
            const sdk = deps.sessionManager.getSdk();
            const trades = await sdk.getTradeBook();
            return { ok: true, data: Array.isArray(trades?.data) ? trades.data : [] };
        } catch (err) {
            return { ok: true, data: [] };
        }
    });

    // Position Guard & Risk Management APIs (Stop Loss & Cost-to-Cost)
    app.get('/api/trade/guards', async () => {
        if (!deps.positionGuardService) return { ok: true, data: { active: [], history: [] } };
        return { ok: true, data: deps.positionGuardService.getAll() };
    });

    app.post('/api/trade/guards/:id/c2c', async (request, reply) => {
        const params = z.object({ id: z.string().min(1) }).parse(request.params);
        if (!deps.positionGuardService) return reply.status(503).send({ error: 'Position Guard service unavailable' });
        const guard = deps.positionGuardService.moveToCostToCost(params.id);
        if (!guard) return reply.status(404).send({ error: 'Guard not found or already closed' });
        return { ok: true, data: guard, message: 'Stop Loss moved to Cost-to-Cost (entry price)' };
    });

    app.delete('/api/trade/guards/:id', async (request, reply) => {
        const params = z.object({ id: z.string().min(1) }).parse(request.params);
        if (!deps.positionGuardService) return reply.status(503).send({ error: 'Position Guard service unavailable' });
        const ok = deps.positionGuardService.cancelGuard(params.id);
        return { ok };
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
