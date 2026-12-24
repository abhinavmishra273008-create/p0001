/**
 * PaperBroker implementing the unified broker adapter interface.
 * Simulates orders, positions, and virtual P&L.
 * Never imports or calls Angel One SmartAPI SDK.
 */
export class PaperBroker {
    orders = [];
    trades = [];
    positions = [];
    closedPositions = [];
    startingBalance = 10000;
    virtualBalance = 10000;
    realizedPnl = 0;
    // orderid -> callback(order, fillPrice), for LIMIT orders that fill later.
    fillCallbacks = new Map();

    constructor(startingBalance = 10000) {
        this.startingBalance = Number(startingBalance || 10000);
        this.virtualBalance = this.startingBalance;
    }

    async reset(startingBalance = 10000) {
        this.orders = [];
        this.trades = [];
        this.positions = [];
        this.closedPositions = [];
        this.startingBalance = startingBalance;
        this.virtualBalance = startingBalance;
        this.realizedPnl = 0;
        this.fillCallbacks.clear();
        return this.getAccountSummary();
    }

    async placeOrder(params) {
        const symbol = String(params?.tradingsymbol || '').trim().toUpperCase();
        const qty = Number(params?.quantity || 0);
        if (!symbol) throw new Error('Paper trading symbol is required');
        if (!Number.isFinite(qty) || !Number.isInteger(qty) || qty <= 0) {
            throw new Error('Paper trading quantity must be a positive integer');
        }
        const orderid = `PAPER-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const ordertype = params.ordertype ? String(params.ordertype).toUpperCase() : 'LIMIT';
        const side = String(params.transactiontype || 'BUY').toUpperCase();
        if (!['BUY', 'SELL'].includes(side)) throw new Error('Paper trading side must be BUY or SELL');
        if (ordertype !== 'MARKET' && ordertype !== 'LIMIT') throw new Error('Paper trading order type must be MARKET or LIMIT');
        const existingPos = this.positions.find((p) => p.tradingsymbol === params.tradingsymbol);
        const fallbackPrice = Number(existingPos?.ltp || existingPos?.buyavgprice || existingPos?.sellavgprice || 0) || 100;
        const price = Number(params.price || 0) || (ordertype === 'MARKET' ? fallbackPrice : 0);
        const isMarket = ordertype === 'MARKET';

        const order = {
            orderid,
            tradingsymbol: params.tradingsymbol,
            symboltoken: params.symboltoken,
            transactiontype: side,
            exchange: params.exchange || 'NSE',
            ordertype,
            producttype: params.producttype || 'INTRADAY',
            quantity: qty,
            price,
            triggerprice: Number(params.triggerprice || 0),
            name: params.name || params.tradingsymbol,
            instrumentType: params.instrumentType || '',
            strikePrice: params.strikePrice ?? null,
            expiryDate: params.expiryDate || null,
            optionType: params.optionType || '-',
            automated: params.automated === true,
            strategyId: params.strategyId || null,
            ruleId: params.ruleId || null,
            legId: params.legId || null,
            status: isMarket ? 'complete' : 'trigger pending',
            createdAt: Date.now()
        };
        this.orders.unshift(order);

        if (isMarket) {
            this.executeFill(order, price);
        }

        return { status: true, data: { orderid, pending: !isMarket, fillPrice: isMarket ? price : null }, message: 'Paper order accepted' };
    }

    /** Run `callback(order, fillPrice)` once when a pending order fills. */
    onOrderFilled(orderid, callback) {
        if (typeof callback === 'function') this.fillCallbacks.set(orderid, callback);
    }

    executeFill(order, fillPrice) {
        const tradeid = `TR-${order.orderid}`;
        const fillValue = fillPrice * order.quantity;
        const trade = {
            tradeid,
            orderid: order.orderid,
            tradingsymbol: order.tradingsymbol,
            symboltoken: order.symboltoken,
            transactiontype: order.transactiontype,
            exchange: order.exchange,
            producttype: order.producttype,
            price: fillPrice,
            quantity: order.quantity,
            tradevalue: fillValue,
            filltime: Date.now()
        };
        this.trades.unshift(trade);

        // Update positions
        let pos = this.positions.find((p) => p.tradingsymbol === order.tradingsymbol && p.producttype === order.producttype);
        if (!pos) {
            const symbolText = String(order.tradingsymbol || '').toUpperCase();
            const optionType = order.optionType || (symbolText.endsWith('CE') ? 'CE' : symbolText.endsWith('PE') ? 'PE' : '-');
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
                netqty: order.transactiontype === 'BUY' ? order.quantity : -order.quantity,
                quantity: order.quantity,
                pnl: 0,
                realizedPnl: 0,
                status: 'Open',
                openedAt: Date.now()
            };
            this.positions.push(pos);
        } else {
            const currentNet = Number(pos.netqty || 0);
            const orderDelta = order.transactiontype === 'BUY' ? order.quantity : -order.quantity;
            const nextNet = currentNet + orderDelta;

            // If scaling into the same direction, update weighted average entry price
            if (currentNet > 0 && orderDelta > 0) {
                pos.buyavgprice = ((Number(pos.buyavgprice || 0) * currentNet) + (fillPrice * orderDelta)) / nextNet;
            } else if (currentNet < 0 && orderDelta < 0) {
                pos.sellavgprice = ((Number(pos.sellavgprice || 0) * Math.abs(currentNet)) + (fillPrice * Math.abs(orderDelta))) / Math.abs(nextNet);
            }

            // If reducing/closing position, calculate realized P&L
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
            // The average price survives adds and partial exits; only a flip
            // through zero starts a new position at the fill price.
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
                // Closed position: retain it in position history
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
                onFilled(order, fillPrice);
            } catch {
                // A listener failure must never undo a fill.
            }
        }
    }

    async modifyOrder(params) {
        const ord = this.orders.find((o) => o.orderid === params.orderid);
        if (!ord) {
            return { status: false, message: 'Paper order not found' };
        }
        if (params.price !== undefined) ord.price = Number(params.price);
        if (params.triggerprice !== undefined) ord.triggerprice = Number(params.triggerprice);
        if (params.quantity !== undefined) ord.quantity = Number(params.quantity);
        return { status: true, data: { orderid: ord.orderid }, message: 'Paper order modified' };
    }

    async cancelOrder(params) {
        const ord = this.orders.find((o) => o.orderid === params.orderid);
        if (!ord) {
            return { status: false, message: 'Paper order not found' };
        }
        ord.status = 'cancelled';
        this.fillCallbacks.delete(ord.orderid);
        return { status: true, data: { orderid: ord.orderid }, message: 'Paper order cancelled' };
    }

    async getOrderBook() {
        return { status: true, data: [...this.orders] };
    }

    async getOrderStatus(orderId) {
        const order = this.orders.find((o) => o.orderid === String(orderId));
        if (!order) return { status: false, message: 'Paper order not found' };
        return { status: true, data: { ...order, orderstatus: order.status, averageprice: order.status === 'complete' ? order.price : 0 } };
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
        const totalPnl = this.realizedPnl + unrealizedPnl;
        const currentBalance = this.virtualBalance + this.realizedPnl;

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
                realizedPnl: Math.round(this.realizedPnl * 100) / 100,
                unrealizedPnl: Math.round(unrealizedPnl * 100) / 100,
                dayPnl: Math.round(totalPnl * 100) / 100,
                totalPnl: Math.round(totalPnl * 100) / 100,
                chargesPaid: 0
            }
        };
    }

    updateLtp(symbol, ltp) {
        const price = Number(ltp);
        if (!Number.isFinite(price) || price <= 0) return;
        const target = String(symbol).toUpperCase();
        for (const position of this.positions) {
            if (position.tradingsymbol !== target) continue;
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
            const shouldFill = order.transactiontype === 'BUY' ? price <= limitPrice : price >= limitPrice;
            if (!shouldFill) continue;
            order.status = 'complete';
            this.executeFill(order, limitPrice);
        }
    }

    async setCapital(startingBalance) {
        const amount = Number(startingBalance);
        if (!Number.isFinite(amount) || amount <= 0) throw new Error('Paper trading amount must be greater than zero');
        return this.reset(amount);
    }
}
