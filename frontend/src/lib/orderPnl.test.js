import { describe, expect, it } from 'vitest';
import { computeOrderPnl } from './orderPnl';

const order = (side, qty, price, createdAt, extra = {}) => ({
    tradingsymbol: 'NIFTY24500CE', transactiontype: side, quantity: qty, price,
    status: 'complete', producttype: 'INTRADAY', createdAt, ...extra
});

describe('computeOrderPnl', () => {
    it('books profit on the exit order and none on the entry', () => {
        const buy = order('BUY', 75, 100, 1);
        const sell = order('SELL', 75, 110, 2);
        // Paper book is newest first.
        const { byOrder, realized, unrealized } = computeOrderPnl([sell, buy]);
        expect(byOrder.get(sell).realized).toBe(750);
        expect(byOrder.get(buy).realized).toBeNull();
        expect(realized).toBe(750);
        expect(unrealized).toBe(0);
    });

    it('matches exits first in, first out and shows live P&L on what is still held', () => {
        const b1 = order('BUY', 50, 100, 1);
        const b2 = order('BUY', 50, 120, 2);
        const s1 = order('SELL', 70, 130, 3);
        const { byOrder, realized, unrealized } = computeOrderPnl([s1, b2, b1], () => 125);
        // 50 @100 and 20 @120 closed at 130.
        expect(byOrder.get(s1).realized).toBe(50 * 30 + 20 * 10);
        // 30 of b2 still open: (125 - 120) * 30.
        expect(byOrder.get(b2).openQty).toBe(30);
        expect(byOrder.get(b2).unrealized).toBe(150);
        expect(byOrder.get(b1).unrealized).toBeNull();
        expect(realized).toBe(1700);
        expect(unrealized).toBe(150);
    });

    it('handles a short trade and ignores rejected or pending orders', () => {
        const s = order('SELL', 10, 200, 1);
        const rejected = order('BUY', 10, 1, 2, { status: 'rejected' });
        const b = order('BUY', 10, 190, 3);
        const { byOrder, realized } = computeOrderPnl([b, rejected, s]);
        expect(byOrder.get(b).realized).toBe(100);
        expect(byOrder.has(rejected)).toBe(false);
        expect(realized).toBe(100);
    });

    it('uses the broker average price and filled quantity for live orders', () => {
        const buy = { tradingsymbol: 'SBIN-EQ', transactiontype: 'BUY', quantity: '10', filledshares: '10', averageprice: 800, price: 0, status: 'complete', producttype: 'DELIVERY', updatetime: '09-Dec-2026 09:20:00' };
        const sell = { ...buy, transactiontype: 'SELL', averageprice: 790, updatetime: '09-Dec-2026 10:20:00' };
        const { byOrder } = computeOrderPnl([buy, sell]);
        expect(byOrder.get(sell).realized).toBe(-100);
    });
});
