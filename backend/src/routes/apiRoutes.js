import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { env } from '../config.js';
import { logError, logInfo } from '../logger.js';

const candleSchema = z.object({
    exchange: z.string(),
    symboltoken: z.string(),
    interval: z.string(),
    fromdate: z.string(),
    todate: z.string()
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
        return { ok: true };
    });

    app.post('/api/dashboard/logout', async (request, reply) => {
        const cookie = request.cookies.dash_auth;
        if (cookie) {
            deps.clearDashboardSession(cookie);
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
        return { ok: true, data: symbolRef };
    });

    app.delete('/api/watchlist/:symbol', async (request, reply) => {
        const params = z.object({ symbol: z.string().min(1) }).parse(request.params);
        const symbolRef = deps.instrumentService.getBySymbol(params.symbol);
        if (!symbolRef) {
            return reply.status(404).send({ error: 'Symbol not found' });
        }
        await deps.streamClient.removeSubscription(symbolRef);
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

    app.post('/api/candles', async (request) => {
        const body = candleSchema.parse(request.body);
        const sdk = deps.sessionManager.getSdk();
        const data = await sdk.getCandleData(body);
        return { data };
    });

    // IPO Listing API
    app.get('/api/ipo', async () => {
        const data = await deps.ipoService.getAll();
        return { ok: true, data };
    });

    // Order Placement (Live Execution)
    app.post('/api/trade/order', async (request, reply) => {
        const body = orderSchema.parse(request.body);

        if (!env.ENABLE_TRADING) {
            return reply.status(403).send({
                error: 'Trading is disabled in server configuration (ENABLE_TRADING=false).'
            });
        }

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
            orderParams,
            estValue: totalValue,
            source: 'trader-dashboard'
        };

        try {
            await deps.sessionManager.getValidSession();
            const sdk = deps.sessionManager.getSdk();
            logInfo('Placing live order with SmartAPI', { symbol: symbolRef.symbol, side: body.side, quantity: body.quantity });
            
            const response = await sdk.placeOrder(orderParams);
            auditEntry.response = response;
            await appendFile(path.join(auditDir, 'orders.log'), JSON.stringify(auditEntry) + '\n');

            if (response && (response.status === true || response.status === 'success' || response.data?.orderid)) {
                return {
                    ok: true,
                    orderId: response.data?.orderid || response.data?.uniqueorderid || 'ORDER_PLACED',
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
            logError('SmartAPI order placement failed', error);
            auditEntry.error = error instanceof Error ? error.message : String(error);
            await appendFile(path.join(auditDir, 'orders.log'), JSON.stringify(auditEntry) + '\n');
            return reply.status(500).send({
                error: error instanceof Error ? error.message : 'Broker communication failed'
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
