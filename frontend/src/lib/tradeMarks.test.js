import { describe, expect, it } from 'vitest';
import { orderMarkers, riskPriceLines } from './tradeMarks';
import { maxLossRemaining, riskSummary } from '../components/RiskManagementPanel';

const T0 = Date.UTC(2026, 11, 17, 4, 0, 30); // 09:30:30 IST

describe('orderMarkers', () => {
    const orders = [
        { tradingsymbol: 'NIFTY24500CE', transactiontype: 'BUY', quantity: 75, price: 101.2, status: 'complete', createdAt: T0 },
        { tradingsymbol: 'NIFTY24500CE', transactiontype: 'SELL', quantity: 75, price: 110, status: 'complete', createdAt: T0 + 120_000 },
        { tradingsymbol: 'NIFTY24500CE', transactiontype: 'BUY', quantity: 75, price: 99, status: 'rejected', createdAt: T0 },
        { tradingsymbol: 'BANKNIFTY', transactiontype: 'BUY', quantity: 15, price: 50, status: 'complete', createdAt: T0 }
    ];

    it('marks only completed orders of the charted symbol', () => {
        const markers = orderMarkers(orders, 'NIFTY24500CE', 'ONE_MINUTE');
        expect(markers).toHaveLength(2);
        expect(markers[0]).toMatchObject({ position: 'belowBar', shape: 'arrowUp', text: 'B 75 @ 101.20' });
        expect(markers[1]).toMatchObject({ position: 'aboveBar', shape: 'arrowDown', text: 'S 75 @ 110.00' });
    });

    it('snaps each fill to the start of its candle', () => {
        const [buy] = orderMarkers(orders, 'NIFTY24500CE', 'ONE_MINUTE');
        expect(buy.time).toBe(Math.floor(T0 / 60_000) * 60);
    });

    it('returns nothing without a symbol', () => {
        expect(orderMarkers(orders, '', 'ONE_MINUTE')).toEqual([]);
    });
});

describe('riskPriceLines', () => {
    const settings = {
        sl_enabled: true, sl_points: 10,
        ctc_enabled: true, ctc_trigger_points: 10,
        pl_enabled: true, pl_trigger_amount: 750, pl_lock_amount: 375
    };

    it('draws entry, SL, CTC activation and profit-lock arming for a long', () => {
        const risk = { settings, positions: [{ symbol: 'NIFTY24500CE', side: 'BUY', entryPrice: 100, quantity: 75, stopLoss: 90 }] };
        const lines = riskPriceLines(risk, 'NIFTY24500CE');
        expect(lines.map((l) => [l.title.split(' ')[0], l.price])).toEqual([
            ['ENTRY', 100], ['SL', 90], ['CTC', 110], ['Profit', 110]
        ]);
    });

    it('mirrors the levels for a short', () => {
        const risk = { settings: { ...settings, pl_enabled: false }, positions: [{ symbol: 'X', side: 'SELL', entryPrice: 100, quantity: 10, stopLoss: 110 }] };
        const lines = riskPriceLines(risk, 'X');
        expect(lines[0].title).toMatch(/^SHORT/);
        expect(lines.find((l) => l.title === 'CTC activates').price).toBe(90);
    });

    it('shows the CTC stop once CTC is armed', () => {
        const risk = { settings, positions: [{ symbol: 'X', side: 'BUY', entryPrice: 100, quantity: 75, stopLoss: 100.5, ctcArmed: true }] };
        const lines = riskPriceLines(risk, 'X');
        expect(lines.find((l) => l.title === 'CTC stop').price).toBe(100.5);
        expect(lines.some((l) => l.title === 'CTC activates')).toBe(false);
    });

    it('skips rules switched off by 0', () => {
        const risk = {
            settings: { ...settings, ctc_trigger_points: 0, pl_trigger_amount: 0 },
            positions: [{ symbol: 'X', side: 'BUY', entryPrice: 100, quantity: 75, stopLoss: null }]
        };
        expect(riskPriceLines(risk, 'X').map((l) => l.title)).toEqual(['ENTRY ₹100.00 × 75']);
    });

    it('draws nothing when the symbol has no position', () => {
        expect(riskPriceLines({ settings, positions: [] }, 'X')).toEqual([]);
    });
});

describe('risk helpers', () => {
    it('treats a max loss of 0 as "no loss limit"', () => {
        expect(maxLossRemaining({ ue_enabled: true, ue_max_loss: 0 }, -9000)).toBe(Infinity);
        expect(maxLossRemaining({ ue_enabled: true, ue_max_loss: 5000 }, -1200)).toBe(3800);
        expect(maxLossRemaining({ ue_enabled: false, ue_max_loss: 5000 }, -1200)).toBeNull();
    });

    it('summarises only the rules that are on', () => {
        expect(riskSummary({})).toBe('No risk rules on');
        expect(riskSummary({ sl_enabled: true, sl_points: 0, ue_enabled: true, ue_max_loss: 0, ue_max_profit: 2000 }))
            .toMatch(/^Day no loss limit \/ \+₹/);
    });
});
