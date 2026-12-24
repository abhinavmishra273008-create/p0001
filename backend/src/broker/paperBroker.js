import { extractBidAskFromTick } from '../services/optionStrikeService.js';
import { DEFAULT_NSE_OPTIONS_CHARGES, calculateOrderCharges, normalizeChargeRates } from '../../../shared/charges.js';

const FNO_EXCHANGES = new Set(['NFO', 'BFO', 'MCX', 'CDS']);
const VALID_ORDER_TYPES = new Set(['MARKET', 'LIMIT', 'STOPLOSS_LIMIT', 'STOPLOSS_MARKET']);

/**
 * PaperBroker implementing the unified broker adapter interface.
 * Simulates realistic execution: BUY at ask, SELL at bid (falling back to LTP when
 * depth is absent), marketable LIMIT immediate fills, resting LIMIT book fills,
 * configurable fill delay, partial fills, and rejections.
 * Never imports or calls Angel One SmartAPI SDK, and NEVER invents a fallback price.
 */
export class PaperBroker {
    orders = [];
    trades = [];
    positions = [];
    closedPositions = [];
    startingBalance = 10000;
    virtualBalance = 10000;
    realizedPnl = 0;
    chargesPaid = 0;
    chargeRates = { ...DEFAULT_NSE_OPTIONS_CHARGES };
    // symbol -> { ltp, bid, ask, updatedAt }
    quotes = new Map();
    // orderid -> callback(order, fillPrice), for async / pending LIMIT orders.
    fillCallbacks = new Map();
    pendingTimers = new Set();

    constructor(startingBalance = 10000, { instrumentService = null, simulation = {}, chargeRates = null } = {}) {
        this.startingBalance = Number(startingBalance || 10000);
        this.virtualBalance = this.startingBalance;
        this.instrumentService = instrumentService || null;
        this.chargeRates = normalizeChargeRates(chargeRates);
        this.simulation = {
            fillDelayMs: Math.max(0, Number(simulation.fillDelayMs || 0)),
            partialFillRatio: simulation.partialFillRatio != null ? Number(simulation.partialFillRatio) : 1,
            rejectRate: Math.max(0, Math.min(1, Number(simulation.rejectRate || 0))),
            nextOutcomes: Array.isArray(simulation.nextOutcomes) ? [...simulation.nextOutcomes] : []
        };
    }

    configureSimulation({ fillDelayMs, partialFillRatio, rejectRate, nextOutcomes } = {}) {
        if (fillDelayMs !== undefined) this.simulation.fillDelayMs = Math.max(0, Number(fillDelayMs) || 0);
        if (partialFillRatio !== undefined) this.simulation.partialFillRatio = Math.max(0.01, Math.min(1, Number(partialFillRatio) || 1));
        if (rejectRate !== undefined) this.simulation.rejectRate = Math.max(0, Math.min(1, Number(rejectRate) || 0));
        if (Array.isArray(nextOutcomes)) this.simulation.nextOutcomes = [...nextOutcomes];
        return { ...this.simulation };
    }

    setChargeRates(rates) {
        this.chargeRates = normalizeChargeRates(rates);
        return { ...this.chargeRates };
    }

    async reset(startingBalance = 10000) {
        for (const timer of this.pendingTimers) clearTimeout(timer);
        this.pendingTimers.clear();
        this.orders = [];
        this.trades = [];
        this.positions = [];
        this.closedPositions = [];
        this.startingBalance = startingBalance;
        this.virtualBalance = startingBalance;
        this.realizedPnl = 0;
        this.chargesPaid = 0;
        this.fillCallbacks.clear();
        return this.getAccountSummary();
    }

    /** Record the latest market quote (LTP, best bid, best ask) for realistic paper fills. */
    updateQuote(symbol, quoteOrTick = {}) {
        const target = String(symbol || '').trim().toUpperCase();
        if (!target) return;
        const prev = this.quotes.get(target) || { ltp: 0, bid: 0, ask: 0, updatedAt: 0 };
        const extracted = extractBidAskFromTick(quoteOrTick);
        const ltp = Number(quoteOrTick.ltp);
        const nextLtp = Number.isFinite(ltp) && ltp > 0 ? ltp : prev.ltp;
        const nextBid = extracted.bid > 0 ? extracted.bid : (quoteOrTick.bid === 0 ? 0 : prev.bid);
        const nextAsk = extracted.ask > 0 ? extracted.ask : (quoteOrTick.ask === 0 ? 0 : prev.ask);
        const next = { ltp: nextLtp, bid: nextBid, ask: nextAsk, updatedAt: Date.now() };
        this.quotes.set(target, next);

        if (nextLtp > 0) {
            this.markPositionsAndRestingOrders(target, next);
        }
    }

    /** Convenience wrapper for LTP-only callers; preserves any existing bid/ask spread. */
    updateLtp(symbol, ltp) {
        const price = Number(ltp);
        if (!Number.isFinite(price) || price <= 0) return;
        const target = String(symbol || '').trim().toUpperCase();
        const prev = this.quotes.get(target) || { ltp: 0, bid: 0, ask: 0, updatedAt: 0 };
        const next = { ltp: price, bid: prev.bid, ask: prev.ask, updatedAt: Date.now() };
        this.quotes.set(target, next);
        this.markPositionsAndRestingOrders(target, next);
    }

    markPositionsAndRestingOrders(target, quote) {
        const price = Number(quote.ltp || 0);
        if (!(price > 0)) return;
        for (const position of this.positions) {
            if (String(position.tradingsymbol || '').toUpperCase() !== target) continue;
            position.ltp = price;
            const net = Number(position.netqty || 0);
            position.pnl = net > 0
                ? (price - Number(position.buyavgprice || 0)) * net
                : (Number(position.sellavgprice || 0) - price) * Math.abs(net);
        }
        for (const order of [...this.orders]) {
            if (order.status !== 'trigger pending' || String(order.tradingsymbol || '').toUpperCase() !== target) continue;
            if (order.ordertype !== 'LIMIT') continue;
            const limitPrice = Number(order.price || 0);
            if (!(limitPrice > 0)) continue;
            const marketPx = order.transactiontype === 'BUY'
                ? (quote.ask > 0 ? quote.ask : price)
                : (quote.bid > 0 ? quote.bid : price);
            const shouldFill = order.transactiontype === 'BUY' ? marketPx <= limitPrice : marketPx >= limitPrice;
            if (!shouldFill) continue;
            order.status = 'complete';
            order.averageprice = limitPrice;
            order.filledshares = order.quantity;
            order.unfilledshares = 0;
            this.executeFill(order, limitPrice, order.quantity);
        }
    }

    resolveQuoteFor(symbol, fallbackQuote = null) {
        const stored = this.quotes.get(symbol);
        if (stored && (stored.ask > 0 || stored.bid > 0 || stored.ltp > 0)) return stored;
        if (fallbackQuote && typeof fallbackQuote === 'object') {
            const extracted = extractBidAskFromTick(fallbackQuote);
            const ltp = Number(fallbackQuote.ltp || 0);
            if (extracted.ask > 0 || extracted.bid > 0 || ltp > 0) {
                return { ltp: ltp > 0 ? ltp : 0, bid: extracted.bid, ask: extracted.ask };
            }
        }
        return null;
    }

    validateLotSize(symbol, exchange, qty) {
        if (!this.instrumentService || !FNO_EXCHANGES.has(String(exchange || '').toUpperCase())) return;
        const ref = this.instrumentService.getBySymbol?.(symbol);
        const lotSize = Number(ref?.lotSize || 0);
        if (lotSize > 1 && qty % lotSize !== 0) {
            throw new Error(`ORDER_LOT_SIZE_INVALID: quantity ${qty} for ${symbol} must be a multiple of lot size ${lotSize}.`);
        }
    }

    nextSimulatedOutcome() {
        if (this.simulation.nextOutcomes.length > 0) {
            return this.simulation.nextOutcomes.shift();
        }
        if (this.simulation.rejectRate > 0 && Math.random() < this.simulation.rejectRate) {
            return 'REJECT';
        }
        if (this.simulation.partialFillRatio > 0 && this.simulation.partialFillRatio < 1) {
            return { type: 'PARTIAL', ratio: this.simulation.partialFillRatio };
        }
        return 'FILL';
    }

    async placeOrder(params, options = {}) {
        const symbol = String(params?.tradingsymbol || '').trim().toUpperCase();
        const qty = Number(params?.quantity || 0);
        if (!symbol) throw new Error('Paper trading symbol is required');
        if (!Number.isFinite(qty) || !Number.isInteger(qty) || qty <= 0) {
            throw new Error('Paper trading quantity must be a positive integer');
        }
        const ordertype = params.ordertype ? String(params.ordertype).toUpperCase() : 'LIMIT';
        const side = String(params.transactiontype || 'BUY').toUpperCase();
        if (!['BUY', 'SELL'].includes(side)) throw new Error('Paper trading side must be BUY or SELL');
        if (!VALID_ORDER_TYPES.has(ordertype)) throw new Error('Paper trading order type must be MARKET or LIMIT');
        this.validateLotSize(symbol, params.exchange, qty);

        const orderid = `PAPER-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const quote = this.resolveQuoteFor(symbol, options?.marketQuote || null);
        const quoteExecPx = quote
            ? (side === 'BUY' ? (quote.ask > 0 ? quote.ask : quote.ltp) : (quote.bid > 0 ? quote.bid : quote.ltp))
            : 0;
        const rawParamPrice = Number(params.price || 0);

        // Simulated broker rejection
        const outcome = this.nextSimulatedOutcome();
        if (outcome === 'REJECT' || outcome?.type === 'REJECT') {
            const rejectedOrder = {
                orderid,
                uniqueorderid: orderid,
                tradingsymbol: symbol,
                symboltoken: params.symboltoken,
                transactiontype: side,
                exchange: params.exchange || 'NSE',
                ordertype,
                producttype: params.producttype || 'INTRADAY',
                quantity: qty,
                price: rawParamPrice > 0 ? rawParamPrice : quoteExecPx,
                averageprice: 0,
                filledshares: 0,
                unfilledshares: qty,
                automated: params.automated === true,
                strategyId: params.strategyId || null,
                ruleId: params.ruleId || null,
                legId: params.legId || null,
                status: 'rejected',
                text: outcome?.reason || 'PAPER_SIMULATED_REJECTION',
                createdAt: Date.now()
            };
            this.orders.unshift(rejectedOrder);
            return {
                status: false,
                data: { orderid, uniqueorderid: orderid, status: 'rejected' },
                message: rejectedOrder.text
            };
        }

        let execPrice = 0;
        let isImmediate = false;
        let orderPrice = rawParamPrice;

        if (ordertype === 'MARKET') {
            // BUY fills at ask, SELL fills at bid (fallback to LTP). No hardcoded 100 fallback!
            const explicitPx = (!options?.requireQuote && rawParamPrice > 0) ? rawParamPrice : 0;
            execPrice = quoteExecPx > 0 ? quoteExecPx : explicitPx;
            if (!(execPrice > 0)) {
                return {
                    status: false,
                    data: { orderid, status: 'rejected' },
                    message: `NO_VALID_QUOTE: paper ${side} MARKET order for ${symbol} rejected because no valid bid/ask/LTP quote is available.`
                };
            }
            orderPrice = execPrice;
            isImmediate = true;
        } else {
            // LIMIT order
            if (!(rawParamPrice > 0)) {
                return {
                    status: false,
                    data: { orderid, status: 'rejected' },
                    message: `NO_VALID_QUOTE: paper ${side} LIMIT order for ${symbol} requires a positive limit price.`
                };
            }
            if (quoteExecPx > 0) {
                const marketable = side === 'BUY' ? rawParamPrice >= quoteExecPx : rawParamPrice <= quoteExecPx;
                if (marketable) {
                    execPrice = quoteExecPx; // exchange fills at best available ask (BUY) or bid (SELL)
                    isImmediate = true;
                } else {
                    isImmediate = false; // rests on book until quote crosses limitPrice
                }
            } else if (params.automated === true) {
                // Automated LIMIT order with NO valid quote at all must reject (no fake fills!)
                return {
                    status: false,
                    data: { orderid, status: 'rejected' },
                    message: `NO_VALID_QUOTE: automated paper ${side} LIMIT order for ${symbol} rejected because no valid market quote is available.`
                };
            } else {
                // Manual passive resting LIMIT order with explicit price
                isImmediate = false;
            }
        }

        const partialRatio = (typeof outcome === 'object' && outcome?.type === 'PARTIAL')
            ? Math.max(0.01, Math.min(1, Number(outcome.ratio) || 1))
            : 1;
        const fillQty = partialRatio < 1 ? Math.max(1, Math.floor(qty * partialRatio)) : qty;
        const isPartial = fillQty < qty;
        const delayMs = this.simulation.fillDelayMs;

        const order = {
            orderid,
            uniqueorderid: orderid,
            tradingsymbol: symbol,
            symboltoken: params.symboltoken,
            transactiontype: side,
            exchange: params.exchange || 'NSE',
            ordertype,
            producttype: params.producttype || 'INTRADAY',
            quantity: qty,
            price: isImmediate && delayMs === 0 ? execPrice : orderPrice,
            limitPrice: ordertype === 'LIMIT' ? rawParamPrice : null,
            averageprice: 0,
            filledshares: 0,
            unfilledshares: qty,
            triggerprice: Number(params.triggerprice || 0),
            name: params.name || symbol,
            instrumentType: params.instrumentType || '',
            strikePrice: params.strikePrice ?? null,
            expiryDate: params.expiryDate || null,
            optionType: params.optionType || '-',
            automated: params.automated === true,
            strategyId: params.strategyId || null,
            ruleId: params.ruleId || null,
            legId: params.legId || null,
            status: isImmediate ? (delayMs > 0 ? 'open' : (isPartial ? 'partially filled' : 'complete')) : 'trigger pending',
            createdAt: Date.now()
        };
        this.orders.unshift(order);

        const applyFillNow = () => {
            if (order.status === 'cancelled' || order.status === 'rejected') return;
            order.averageprice = execPrice;
            order.price = execPrice;
            order.filledshares = fillQty;
            order.unfilledshares = qty - fillQty;
            order.status = isPartial ? 'partially filled' : 'complete';
            this.executeFill(order, execPrice, fillQty);
        };

        if (isImmediate && delayMs === 0) {
            applyFillNow();
            return {
                status: true,
                data: {
                    orderid,
                    uniqueorderid: orderid,
                    pending: false,
                    fillPrice: execPrice,
                    filledShares: fillQty,
                    unfilledShares: qty - fillQty,
                    status: order.status
                },
                message: isPartial ? `Paper order partially filled (${fillQty}/${qty})` : 'Paper order accepted'
            };
        }

        if (isImmediate && delayMs > 0) {
            const timer = setTimeout(() => {
                this.pendingTimers.delete(timer);
                applyFillNow();
            }, delayMs);
            timer.unref?.();
            this.pendingTimers.add(timer);
            return {
                status: true,
                data: { orderid, uniqueorderid: orderid, pending: true, fillPrice: null, status: 'open' },
                message: 'Paper order queued (simulated delay)'
            };
        }

        return {
            status: true,
            data: { orderid, uniqueorderid: orderid, pending: true, fillPrice: null, status: 'trigger pending' },
            message: 'Paper LIMIT order resting on book'
        };
    }

    /** Run `callback(order, fillPrice)` once when a pending order fills. */
    onOrderFilled(orderid, callback) {
        if (typeof callback === 'function') this.fillCallbacks.set(orderid, callback);
    }

    executeFill(order, fillPrice, filledQuantity = order.quantity) {
        const execQty = Math.max(1, Number(filledQuantity || order.quantity));
        const tradeid = `TR-${order.orderid}`;
        const fillValue = fillPrice * execQty;
        const chargeBreakdown = calculateOrderCharges({
            side: order.transactiontype,
            price: fillPrice,
            quantity: execQty,
            rates: this.chargeRates
        });
        this.chargesPaid = Math.round((this.chargesPaid + chargeBreakdown.total) * 100) / 100;
        const trade = {
            tradeid,
            orderid: order.orderid,
            tradingsymbol: order.tradingsymbol,
            symboltoken: order.symboltoken,
            transactiontype: order.transactiontype,
            exchange: order.exchange,
            producttype: order.producttype,
            price: fillPrice,
            quantity: execQty,
            tradevalue: fillValue,
            charges: chargeBreakdown.total,
            chargeBreakdown,
            filltime: Date.now()
        };
        this.trades.unshift(trade);

        // Update positions
        let pos = this.positions.find((p) => p.tradingsymbol === order.tradingsymbol && p.producttype === order.producttype);
        if (!pos) {
            pos = {
                tradingsymbol: order.tradingsymbol,
                symbolname: order.name || order.tradingsymbol,
                stockName: order.name || order.tradingsymbol,
                symboltoken: order.symboltoken,
                exchange: order.exchange,
                producttype: order.producttype,
                instrumentType: order.instrumentType || '',
                strikePrice: order.strikePrice ?? null,
                expiryDate: order.expiryDate || null,
                optionType: order.optionType || '-',
                buyavgprice: order.transactiontype === 'BUY' ? fillPrice : 0,
                sellavgprice: order.transactiontype === 'SELL' ? fillPrice : 0,
                ltp: fillPrice,
                netqty: order.transactiontype === 'BUY' ? execQty : -execQty,
                quantity: execQty,
                pnl: 0,
                realizedPnl: 0,
                status: 'Open',
                openedAt: Date.now()
            };
            this.positions.push(pos);
        } else {
            const currentNet = Number(pos.netqty || 0);
            const orderDelta = order.transactiontype === 'BUY' ? execQty : -execQty;
            const nextNet = currentNet + orderDelta;

            if (currentNet > 0 && orderDelta > 0) {
                pos.buyavgprice = ((Number(pos.buyavgprice || 0) * currentNet) + (fillPrice * orderDelta)) / nextNet;
            } else if (currentNet < 0 && orderDelta < 0) {
                pos.sellavgprice = ((Number(pos.sellavgprice || 0) * Math.abs(currentNet)) + (fillPrice * Math.abs(orderDelta))) / Math.abs(nextNet);
            }

            if ((currentNet > 0 && orderDelta < 0) || (currentNet < 0 && orderDelta > 0)) {
                const closedQty = Math.min(Math.abs(currentNet), Math.abs(orderDelta));
                const entryPrice = currentNet > 0 ? pos.buyavgprice : pos.sellavgprice;
                const pnl = currentNet > 0 ? (fillPrice - entryPrice) * closedQty : (entryPrice - fillPrice) * closedQty;
                this.realizedPnl += pnl;
                pos.realizedPnl = (pos.realizedPnl || 0) + pnl;
            }

            pos.netqty = nextNet;
            pos.quantity = Math.abs(nextNet);
            pos.ltp = fillPrice;
            const flipped = (currentNet > 0 && nextNet < 0) || (currentNet < 0 && nextNet > 0) || currentNet === 0;
            if (nextNet > 0) {
                if (flipped) {
                    pos.buyavgprice = fillPrice;
                    pos.sellavgprice = 0;
                }
                pos.pnl = (fillPrice - Number(pos.buyavgprice || fillPrice)) * nextNet;
            } else if (nextNet < 0) {
                if (flipped) {
                    pos.sellavgprice = fillPrice;
                    pos.buyavgprice = 0;
                }
                pos.pnl = (Number(pos.sellavgprice || fillPrice) - fillPrice) * Math.abs(nextNet);
            }
            if (nextNet === 0) {
                pos.status = 'Closed';
                pos.quantity = Math.abs(currentNet);
                pos.ltp = fillPrice;
                pos.exitPrice = fillPrice;
                pos.closedAt = Date.now();
                pos.pnl = pos.realizedPnl || 0;
                this.closedPositions.unshift({ ...pos });
                this.positions = this.positions.filter((p) => p !== pos);
            }
        }

        const onFilled = this.fillCallbacks.get(order.orderid);
        if (onFilled) {
            this.fillCallbacks.delete(order.orderid);
            try {
                onFilled(order, fillPrice, execQty);
            } catch {
                // A listener failure must never undo a fill.
            }
        }
    }

    async modifyOrder(params) {
        const ord = this.orders.find((o) => o.orderid === params.orderid);
        if (!ord) return { status: false, message: 'Paper order not found' };
        if (params.price !== undefined) ord.price = Number(params.price);
        if (params.triggerprice !== undefined) ord.triggerprice = Number(params.triggerprice);
        if (params.quantity !== undefined) ord.quantity = Number(params.quantity);
        return { status: true, data: { orderid: ord.orderid }, message: 'Paper order modified' };
    }

    async cancelOrder(params) {
        const ord = this.orders.find((o) => o.orderid === params.orderid);
        if (!ord) return { status: false, message: 'Paper order not found' };
        ord.status = 'cancelled';
        this.fillCallbacks.delete(ord.orderid);
        return { status: true, data: { orderid: ord.orderid }, message: 'Paper order cancelled' };
    }

    async getOrderBook() {
        return { status: true, data: [...this.orders] };
    }

    async getOrderStatus(orderId) {
        const order = this.orders.find((o) => o.orderid === String(orderId) || o.uniqueorderid === String(orderId));
        if (!order) return { status: false, message: 'Paper order not found' };
        return {
            status: true,
            data: {
                ...order,
                orderstatus: order.status,
                averageprice: order.averageprice || (order.status === 'complete' ? order.price : 0),
                filledshares: order.filledshares ?? (order.status === 'complete' ? order.quantity : 0),
                unfilledshares: order.unfilledshares ?? (order.status === 'complete' ? 0 : order.quantity)
            }
        };
    }

    async getTradeBook() {
        return { status: true, data: [...this.trades] };
    }

    async getPositions() {
        return { status: true, data: [...this.positions] };
    }

    async getClosedPositions() {
        return { status: true, data: [...this.closedPositions] };
    }

    async getAccountSummary() {
        let unrealizedPnl = 0;
        for (const p of this.positions) {
            const net = Number(p.netqty || 0);
            if (net > 0) {
                unrealizedPnl += ((p.ltp || p.buyavgprice) - p.buyavgprice) * net;
            } else if (net < 0) {
                unrealizedPnl += (p.sellavgprice - (p.ltp || p.sellavgprice)) * Math.abs(net);
            }
        }
        const grossDayPnl = this.realizedPnl + unrealizedPnl;
        const chargesPaid = Math.round(this.chargesPaid * 100) / 100;
        const netRealizedPnl = this.realizedPnl - chargesPaid;
        const netDayPnl = grossDayPnl - chargesPaid;
        const currentBalance = this.virtualBalance + netRealizedPnl;

        return {
            status: true,
            data: {
                currency: 'INR',
                isPaper: true,
                coins: Math.round(currentBalance * 100) / 100,
                startingCoins: this.startingBalance,
                balance: Math.round(currentBalance * 100) / 100,
                usedMargin: 0,
                availableFunds: Math.round(currentBalance * 100) / 100,
                grossRealizedPnl: Math.round(this.realizedPnl * 100) / 100,
                realizedPnl: Math.round(this.realizedPnl * 100) / 100,
                netRealizedPnl: Math.round(netRealizedPnl * 100) / 100,
                unrealizedPnl: Math.round(unrealizedPnl * 100) / 100,
                grossDayPnl: Math.round(grossDayPnl * 100) / 100,
                chargesPaid,
                netDayPnl: Math.round(netDayPnl * 100) / 100,
                // Universal Exit and displayed Day P&L use Net P&L (after statutory + brokerage charges)
                dayPnl: Math.round(netDayPnl * 100) / 100,
                totalPnl: Math.round(netDayPnl * 100) / 100,
                chargeRates: { ...this.chargeRates }
            }
        };
    }

    async setCapital(startingBalance) {
        const amount = Number(startingBalance);
        if (!Number.isFinite(amount) || amount <= 0) throw new Error('Paper trading amount must be greater than zero');
        return this.reset(amount);
    }
}
