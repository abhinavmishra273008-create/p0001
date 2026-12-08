import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { registerApiRoutes } from '../src/routes/apiRoutes.js';
import { PaperBroker } from '../src/broker/paperBroker.js';
import { BrokerRouter } from '../src/broker/brokerAdapter.js';

function makeApp(tickLtp) {
    const app = Fastify();
    const router = new BrokerRouter({ paperBroker: new PaperBroker(100000), liveBroker: null });
    let pushed = 0;
    const ticks = tickLtp ? { 'SBIN-EQ': { tick: { ltp: tickLtp, close: 800 }, stale: false } } : {};
    app.setErrorHandler((e, r, reply) => reply.status(e.name === 'ZodError' ? 400 : 500).send({ error: e.message }));
    return registerApiRoutes(app, {
        instrumentService: { getBySymbol: (s) => s === 'SBIN-EQ' ? { symbol: 'SBIN-EQ', token: '3045', exchange: 'NSE', name: 'SBIN' } : null, search: () => [] },
        brokerRouter: router,
        accountManager: { executeOrder: async ({ params }) => { const r = await router.placeOrder(params); return { status: 'SUBMITTED', orderId: r.data.orderid }; } },
        getLatestTicks: () => ticks,
        getLatestTick: (s) => ticks[s] || null,
        onOrderExecuted: () => { pushed += 1; },
        getWatchlist: () => [], getConnectionState: () => 'CONNECTED'
    }).then(() => ({ app, router, pushedCount: () => pushed }));
}
const order = (o) => ({ method: 'POST', url: '/api/trade/order', payload: { confirm: true, symbol: 'SBIN-EQ', side: 'BUY', quantity: 1, ...o } });

describe('POST /api/trade/order', () => {
    it('accepts a MARKET order at the live price and pushes a snapshot', async () => {
        const { app, router, pushedCount } = await makeApp(812.5);
        const res = await app.inject(order({ orderType: 'MARKET' }));
        expect(res.statusCode).toBe(200);
        expect(res.json().message).toContain('812.50');
        expect(typeof res.json().latencyMs).toBe('number');
        expect((await router.getPositions()).data[0].buyavgprice).toBe(812.5);
        expect(pushedCount()).toBe(1);
    });
    it('refuses to invent a fill price when there is no live tick', async () => {
        const { app } = await makeApp(null);
        const res = await app.inject(order({ orderType: 'MARKET' }));
        expect(res.statusCode).toBe(409);
        // and the rejection does not trip the duplicate guard on retry
        const again = await app.inject(order({ orderType: 'MARKET' }));
        expect(again.statusCode).toBe(409);
        expect(again.json().error).toContain('No live price');
    });
    it('rejects a LIMIT order with no price', async () => {
        const { app } = await makeApp(812.5);
        const res = await app.inject(order({ orderType: 'LIMIT' }));
        expect(res.statusCode).toBe(400);
    });
    it('still blocks a duplicate within 3s', async () => {
        const { app } = await makeApp(812.5);
        expect((await app.inject(order({ orderType: 'MARKET', quantity: 2 }))).statusCode).toBe(200);
        expect((await app.inject(order({ orderType: 'MARKET', quantity: 2 }))).statusCode).toBe(409);
    });
});
