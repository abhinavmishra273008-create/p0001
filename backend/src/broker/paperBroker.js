/**
 * Stage 1 PaperBroker implementing the unified broker adapter interface.
 * Never imports or calls Angel One SmartAPI SDK.
 */
export class PaperBroker {
    orders = [];
    trades = [];
    positions = [];
    startingBalance = 1_000_000;

    async placeOrder(params) {
        const orderid = `PAPER-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const order = {
            orderid,
            tradingsymbol: params.tradingsymbol,
            symboltoken: params.symboltoken,
            transactiontype: params.transactiontype,
            exchange: params.exchange,
            ordertype: params.ordertype,
            producttype: params.producttype,
            quantity: Number(params.quantity || 0),
            price: Number(params.price || 0),
            triggerprice: Number(params.triggerprice || 0),
            status: 'pending',
            createdAt: Date.now()
        };
        this.orders.unshift(order);
        return { status: true, data: { orderid }, message: 'Paper order accepted' };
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
        return { status: true, data: { orderid: ord.orderid }, message: 'Paper order cancelled' };
    }

    async getOrderBook() {
        return { status: true, data: [...this.orders] };
    }

    async getTradeBook() {
        return { status: true, data: [...this.trades] };
    }

    async getPositions() {
        return { status: true, data: [...this.positions] };
    }

    async getAccountSummary() {
        return {
            status: true,
            data: {
                balance: this.startingBalance,
                usedMargin: 0,
                availableFunds: this.startingBalance,
                realizedPnl: 0,
                unrealizedPnl: 0,
                dayPnl: 0,
                totalPnl: 0,
                chargesPaid: 0
            }
        };
    }
}
