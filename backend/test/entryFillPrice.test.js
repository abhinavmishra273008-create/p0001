// STEP 5: risk management uses the real fill price, not the protected LIMIT price.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MultiAccountManager } from '../src/accounts/multiAccountManager.js';
import { RiskManagementService } from '../src/services/riskManagementService.js';
import { OrderFillTracker, unwrapOrderUpdate } from '../src/services/orderFillTracker.js';

function riskWith(settings) {
    return new RiskManagementService({ settingsStore: { getSettings: () => ({ settings: { risk: settings } }) } });
}

const liveRouter = (orderid = 'L1') => ({
    isPaperMode: () => false,
    placeOrder: vi.fn(async () => ({ status: true, data: { orderid, uniqueorderid: `U-${orderid}` } }))
});

const LIVE_BUY = {
    tradingsymbol: 'NIFTY22DEC2625750CE', symboltoken: '58666', exchange: 'NFO', transactiontype: 'BUY',
    ordertype: 'LIMIT', producttype: 'INTRADAY', quantity: '75', price: '202', automated: true
};

describe('live entry price until the fill is known', () => {
    afterEach(() => vi.useRealTimers());

    it('fill_live_entry_registers_ltp_not_the_protected_limit', async () => {
        const risk = riskWith({ sl_enabled: true, sl_points: 10 });
        const manager = new MultiAccountManager({ store: { load: async () => [], save: async () => {} } });
        await manager.executeOrder({ primaryRouter: liveRouter(), riskService: risk, entryPrice: 200, params: LIVE_BUY });
        const pos = risk.positions.get('NIFTY22DEC2625750CE');
        expect(pos.entryPrice).toBe(200);
        expect(pos.stopLoss).toBe(190);
        expect(pos.pendingFill).toMatchObject({ orderId: 'L1', uniqueOrderId: 'U-L1' });
    });

    it('fill_broker_average_replaces_the_interim_price_and_moves_the_stop', async () => {
        const risk = riskWith({ sl_enabled: true, sl_points: 10 });
        const manager = new MultiAccountManager({ store: { load: async () => [], save: async () => {} } });
        await manager.executeOrder({ primaryRouter: liveRouter(), riskService: risk, entryPrice: 200, params: LIVE_BUY });
        expect(risk.applyFill({ symbol: 'NIFTY22DEC2625750CE', orderId: 'L1', avgPrice: 200.6 })).toBe(true);
        const pos = risk.positions.get('NIFTY22DEC2625750CE');
        expect(pos).toMatchObject({ entryPrice: 200.6, stopLoss: 190.6, pendingFill: null, entryPriceSource: 'BROKER_FILL' });
        // A fill for some other order changes nothing.
        expect(risk.applyFill({ symbol: 'NIFTY22DEC2625750CE', orderId: 'OTHER', avgPrice: 150 })).toBe(false);
    });

    it('fill_ctc_and_profit_lock_wait_for_the_real_fill', async () => {
        const risk = riskWith({ ctc_enabled: true, ctc_trigger_points: 5, ctc_lock_points: 0, pl_enabled: true, pl_trigger_amount: 300, pl_lock_amount: 100 });
        const manager = new MultiAccountManager({ store: { load: async () => [], save: async () => {} } });
        await manager.executeOrder({ primaryRouter: liveRouter(), riskService: risk, entryPrice: 200, params: LIVE_BUY });
        await risk.processTick('NIFTY22DEC2625750CE', 206); // +6 on the interim price
        let pos = risk.positions.get('NIFTY22DEC2625750CE');
        expect(pos.ctcArmed).toBe(false);
        expect(pos.profitLockArmed).toBe(false);
        risk.applyFill({ symbol: 'NIFTY22DEC2625750CE', orderId: 'L1', avgPrice: 200.2 });
        await risk.processTick('NIFTY22DEC2625750CE', 206);
        pos = risk.positions.get('NIFTY22DEC2625750CE');
        expect(pos.ctcArmed).toBe(true);
        expect(pos.stopLoss).toBe(200.2);
    });

    it('fill_paper_entries_are_final_at_once', async () => {
        const risk = riskWith({ sl_enabled: true, sl_points: 10 });
        const manager = new MultiAccountManager({ store: { load: async () => [], save: async () => {} } });
        const paper = { isPaperMode: () => true, placeOrder: async () => ({ status: true, data: { orderid: 'P1' } }) };
        await manager.executeOrder({ primaryRouter: paper, riskService: risk, entryPrice: 200, params: { ...LIVE_BUY, ordertype: 'MARKET', price: '200' } });
        expect(risk.positions.get('NIFTY22DEC2625750CE')).toMatchObject({ entryPrice: 200, pendingFill: null });
    });
});

describe('order updates and polling', () => {
    afterEach(() => vi.useRealTimers());

    it('fill_order_stream_payload_is_unwrapped', () => {
        const flat = unwrapOrderUpdate({
            'user-id': 'X', 'status-code': '200', 'order-status': 'AB05',
            orderData: { orderid: 'L1', uniqueorderid: 'U-L1', tradingsymbol: 'NIFTY22DEC2625750CE', orderstatus: 'complete', averageprice: 200.6, filledshares: '75' }
        });
        expect(flat).toMatchObject({ orderid: 'L1', uniqueorderid: 'U-L1', status: 'complete', averageprice: 200.6, filledshares: 75 });
        expect(unwrapOrderUpdate({ orderid: 'L2', status: 'open' })).toMatchObject({ orderid: 'L2', status: 'open' });
    });

    it('fill_order_update_applies_the_average_price', async () => {
        const risk = riskWith({ sl_enabled: true, sl_points: 10 });
        const manager = new MultiAccountManager({ store: { load: async () => [], save: async () => {} } });
        const tracker = new OrderFillTracker({ riskService: risk, getRouter: () => null });
        manager.setFillTracker(tracker);
        await manager.executeOrder({ primaryRouter: liveRouter(), riskService: risk, entryPrice: 200, params: LIVE_BUY });
        tracker.handleOrderUpdate({ orderData: { orderid: 'L1', orderstatus: 'complete', averageprice: 199.8, tradingsymbol: 'NIFTY22DEC2625750CE' } });
        expect(risk.positions.get('NIFTY22DEC2625750CE')).toMatchObject({ entryPrice: 199.8, stopLoss: 189.8, pendingFill: null });
        tracker.stop();
    });

    it('fill_order_status_is_polled_every_second_until_filled', async () => {
        vi.useFakeTimers();
        const risk = riskWith({ sl_enabled: true, sl_points: 10 });
        const statuses = ['open', 'open', 'complete'];
        const router = { getOrderStatus: vi.fn(async () => ({ status: true, data: { orderid: 'L1', orderstatus: statuses.shift(), averageprice: 201 } })) };
        const tracker = new OrderFillTracker({ riskService: risk, getRouter: () => router, pollMs: 1000 });
        const manager = new MultiAccountManager({ store: { load: async () => [], save: async () => {} } });
        manager.setFillTracker(tracker);
        await manager.executeOrder({ primaryRouter: liveRouter(), riskService: risk, entryPrice: 200, params: LIVE_BUY });
        expect(router.getOrderStatus).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1000);
        expect(router.getOrderStatus).toHaveBeenCalledTimes(1);
        expect(router.getOrderStatus).toHaveBeenLastCalledWith('U-L1');
        await vi.advanceTimersByTimeAsync(2000);
        expect(router.getOrderStatus).toHaveBeenCalledTimes(3);
        expect(risk.positions.get('NIFTY22DEC2625750CE')).toMatchObject({ entryPrice: 201, pendingFill: null });
        await vi.advanceTimersByTimeAsync(5000);
        expect(router.getOrderStatus).toHaveBeenCalledTimes(3); // stops once filled
        tracker.stop();
    });
});
