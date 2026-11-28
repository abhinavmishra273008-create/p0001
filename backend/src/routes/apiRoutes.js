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

        if (deps.positionGuardService) {
            const gate = deps.positionGuardService.canPlaceNewOrder();
            if (!gate.allowed) {
                return reply.status(403).send({
                    error: gate.reason,
                    rule: gate.rule
                });
            }
        }

        const riskSettings = deps.positionGuardService?.getSettings?.();
        const isPaperMode = Boolean(riskSettings?.paperMode);

        if (!isPaperMode && !env.ENABLE_TRADING) {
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

        if (isPaperMode) {
            const paperOrderId = `PAPER-${Date.now()}`;
            const paperEntry = estPrice > 0 ? estPrice : 100;
            const guard = deps.positionGuardService?.addGuard({
                symbol: symbolRef.symbol,
                side: body.side,
                quantity: body.quantity,
                entryPrice: paperEntry,
                productType: body.productType,
                maxLoss: body.maxLoss,
                enableC2C: body.enableC2C,
                c2cTriggerPct: body.c2cTriggerPct,
                orderId: paperOrderId,
                paperMode: true,
                skipBrokerSl: true
            });
            return {
                ok: true,
                orderId: paperOrderId,
                paperMode: true,
                guard,
                message: `Paper trade simulated at ₹${paperEntry}`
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
                cachedOrderBook.updatedAt = 0; // Invalidate cache so next fetch gets fresh book immediately
                const orderId = response.data?.orderid || response.data?.uniqueorderid || 'ORDER_PLACED';

                // Automatically register Risk Guard (saved Risk Settings + optional ticket overrides)
                let guard = null;
                if (deps.positionGuardService) {
                    guard = deps.positionGuardService.addGuard({
                        symbol: symbolRef.symbol,
                        side: body.side,
                        quantity: body.quantity,
                        entryPrice: estPrice,
                        productType: body.productType,
                        maxLoss: body.maxLoss,
                        enableC2C: body.enableC2C,
                        c2cTriggerPct: body.c2cTriggerPct,
                        orderId,
                        skipBrokerSl: variety === 'AMO'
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

    let cachedOrderBook = { data: [], updatedAt: 0 };

    // Order Book & Trade Book (cached 15s to protect broker rate limit)
    app.get('/api/trade/orders', async (request) => {
        const now = Date.now();
        const force = request.query?.refresh === 'true';
        if (!force && (now - cachedOrderBook.updatedAt < 15_000)) {
            return { ok: true, data: cachedOrderBook.data, cached: true };
        }
        try {
            await deps.sessionManager.getValidSession();
            const sdk = deps.sessionManager.getSdk();
            const book = await sdk.getOrderBook();
            if (Array.isArray(book?.data)) {
                cachedOrderBook = { data: book.data, updatedAt: now };
            }
            return { ok: true, data: cachedOrderBook.data };
        } catch (err) {
            return { ok: true, data: cachedOrderBook.data, fallback: true };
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

    // Risk Management Configuration, Live Status, Logs & Simulation APIs
    const riskSettingsSchema = z.object({
        strategyId: z.string().trim().min(1).optional(),
        paperMode: z.boolean().optional(),
        slEnabled: z.boolean(),
        slMode: z.enum(['POINTS', 'PERCENT']),
        slValue: z.number().positive(),
        ctcEnabled: z.boolean(),
        ctcTriggerPoints: z.number().positive(),
        ctcBufferPoints: z.number().min(0),
        profitLockEnabled: z.boolean(),
        profitLockTrigger: z.number().positive(),
        profitLockAmount: z.number().positive(),
        profitLockTrailing: z.boolean(),
        universalExitEnabled: z.boolean(),
        maxDailyLoss: z.number().positive(),
        maxDailyProfitEnabled: z.boolean(),
        maxDailyProfit: z.number().positive(),
        consecutiveSlEnabled: z.boolean(),
        maxConsecutiveSlHits: z.number().int().positive(),
        consecutiveSlResetRule: z.enum(['NON_LOSS', 'STRICT_PROFIT', 'NEXT_DAY_ONLY'])
    });

    app.get('/api/risk/status', async (request, reply) => {
        if (!deps.positionGuardService) return reply.status(503).send({ error: 'Risk service unavailable' });
        return { ok: true, data: deps.positionGuardService.getRiskStatus() };
    });

    app.get('/api/risk/settings', async (request, reply) => {
        if (!deps.positionGuardService) return reply.status(503).send({ error: 'Risk service unavailable' });
        return { ok: true, data: deps.positionGuardService.getSettings() };
    });

    app.put('/api/risk/settings', async (request, reply) => {
        if (!deps.positionGuardService) return reply.status(503).send({ error: 'Risk service unavailable' });
        const parsed = riskSettingsSchema.safeParse(request.body);
        if (!parsed.success) {
            return reply.status(400).send({
                error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
            });
        }
        const saved = deps.positionGuardService.updateSettings(parsed.data);
        return { ok: true, data: saved };
    });

    app.get('/api/risk/logs', async (request, reply) => {
        if (!deps.positionGuardService) return reply.status(503).send({ error: 'Risk service unavailable' });
        return { ok: true, data: deps.positionGuardService.getLogs(100) };
    });

    app.post('/api/risk/override', async (request, reply) => {
        if (!deps.positionGuardService) return reply.status(503).send({ error: 'Risk service unavailable' });
        const body = z.object({ confirm: z.literal(true), reason: z.string().optional() }).parse(request.body);
        const state = deps.positionGuardService.overrideStop(body);
        return { ok: true, data: state };
    });

    app.post('/api/risk/paper-trade', async (request, reply) => {
        if (!deps.positionGuardService) return reply.status(503).send({ error: 'Risk service unavailable' });
        const gate = deps.positionGuardService.canPlaceNewOrder();
        if (!gate.allowed) {
            return reply.status(403).send({ error: gate.reason, rule: gate.rule });
        }
        const body = z.object({
            symbol: z.string().trim().min(1),
            side: z.enum(['BUY', 'SELL']),
            quantity: z.number().int().positive(),
            entryPrice: z.number().positive()
        }).parse(request.body);

        const guard = deps.positionGuardService.addGuard({
            symbol: body.symbol.toUpperCase(),
            side: body.side,
            quantity: body.quantity,
            entryPrice: body.entryPrice,
            orderId: `PAPER-${Date.now()}`,
            paperMode: true,
            skipBrokerSl: true
        });
        return { ok: true, data: guard };
    });

    app.post('/api/risk/simulate-tick', async (request, reply) => {
        if (!deps.positionGuardService) return reply.status(503).send({ error: 'Risk service unavailable' });
        const body = z.object({
            symbol: z.string().trim().min(1),
            ltp: z.number().positive()
        }).parse(request.body);
        await deps.positionGuardService.onTick(body.symbol.toUpperCase(), { ltp: body.ltp });
        return { ok: true, data: deps.positionGuardService.getRiskStatus() };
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
