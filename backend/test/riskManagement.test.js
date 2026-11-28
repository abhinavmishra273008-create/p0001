import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PositionGuardService } from '../src/services/positionGuardService.js';
import { RiskStore } from '../src/services/riskStore.js';

function makeMocks({ placeOrderImpl, modifyOrderImpl, getOrderBookImpl, cancelOrderImpl } = {}) {
    const placeOrder = vi.fn(placeOrderImpl || (async () => ({ status: true, data: { orderid: `ord-${Math.random().toString(36).slice(2, 7)}` } })));
    const modifyOrder = vi.fn(modifyOrderImpl || (async () => ({ status: true })));
    const getOrderBook = vi.fn(getOrderBookImpl || (async () => ({ data: [] })));
    const cancelOrder = vi.fn(cancelOrderImpl || (async () => ({ status: true })));

    const sessionManager = {
        getValidSession: vi.fn(async () => ({})),
        getSdk: vi.fn(() => ({ placeOrder, modifyOrder, getOrderBook, cancelOrder }))
    };

    const instrumentService = {
        getBySymbol: vi.fn((sym) => ({ symbol: sym, token: '3045', exchange: 'NSE' }))
    };

    return { sessionManager, instrumentService, placeOrder, modifyOrder, getOrderBook, cancelOrder };
}

describe('Risk Management Engine (all 5 features, BUY & SELL, priority, persistence)', () => {
    it('1. SL: supports points & % for BUY and SELL and places broker SL-M order', async () => {
        const mocks = makeMocks();
        const svc = new PositionGuardService(mocks.sessionManager, mocks.instrumentService);
        svc.updateSettings({ slEnabled: true, slMode: 'POINTS', slValue: 10, ctcEnabled: false, paperMode: false });

        const buyGuard = svc.addGuard({ symbol: 'SBIN-EQ', side: 'BUY', quantity: 10, entryPrice: 100 });
        expect(buyGuard.slPrice).toBe(90);

        // Wait microtask for async broker SL-M placement
        await Promise.resolve();
        expect(mocks.placeOrder).toHaveBeenCalledWith(expect.objectContaining({
            ordertype: 'STOPLOSS_MARKET',
            transactiontype: 'SELL',
            triggerprice: '90'
        }));

        svc.updateSettings({ slMode: 'PERCENT', slValue: 5 });
        const sellGuard = svc.addGuard({ symbol: 'INFY-EQ', side: 'SELL', quantity: 10, entryPrice: 200 });
        expect(sellGuard.slPrice).toBe(210); // 200 + 5%

        await svc.onTick('SBIN-EQ', { ltp: 90 });
        expect(buyGuard.status).toBe('STOP_LOSS_HIT');

        await svc.onTick('INFY-EQ', { ltp: 210 });
        expect(sellGuard.status).toBe('STOP_LOSS_HIT');
    });

    it('2. CTC: moves SL to entry + buffer once for BUY & SELL, never backwards, and modifies broker SL-M', async () => {
        const mocks = makeMocks();
        const svc = new PositionGuardService(mocks.sessionManager, mocks.instrumentService);
        svc.updateSettings({
            slEnabled: true,
            slMode: 'POINTS',
            slValue: 20,
            ctcEnabled: true,
            ctcTriggerPoints: 30,
            ctcBufferPoints: 2,
            paperMode: false
        });

        const buyGuard = svc.addGuard({ symbol: 'SBIN-EQ', side: 'BUY', quantity: 10, entryPrice: 100 });
        await new Promise((r) => setTimeout(r, 10));
        expect(buyGuard.slPrice).toBe(80);
        expect(buyGuard.c2cTriggerPrice).toBe(130);

        await svc.onTick('SBIN-EQ', { ltp: 131 });
        expect(buyGuard.c2cActivated).toBe(true);
        expect(buyGuard.slPrice).toBe(102);
        expect(mocks.modifyOrder).toHaveBeenCalledWith(expect.objectContaining({ triggerprice: '102' }));

        // Mirrored SELL: entry 200, SL 220, CTC trigger 170, target SL 198
        const sellGuard = svc.addGuard({ symbol: 'INFY-EQ', side: 'SELL', quantity: 10, entryPrice: 200 });
        expect(sellGuard.slPrice).toBe(220);
        expect(sellGuard.c2cTriggerPrice).toBe(170);

        await svc.onTick('INFY-EQ', { ltp: 169 });
        expect(sellGuard.c2cActivated).toBe(true);
        expect(sellGuard.slPrice).toBe(198);
    });

    it('3. Profit Lock: locks floor at trigger, trails upward if enabled, exits on pullback (BUY & SELL)', async () => {
        const mocks = makeMocks();
        const svc = new PositionGuardService(mocks.sessionManager, mocks.instrumentService);
        svc.updateSettings({
            slEnabled: false,
            ctcEnabled: false,
            profitLockEnabled: true,
            profitLockTrigger: 1000,
            profitLockAmount: 800,
            profitLockTrailing: true,
            paperMode: true
        });

        // BUY 100 qty @ 100 => +10 pts = +1000 profit
        const guard = svc.addGuard({ symbol: 'SBIN-EQ', side: 'BUY', quantity: 100, entryPrice: 100 });
        await svc.onTick('SBIN-EQ', { ltp: 110 }); // P&L = 1000 -> floor = 800
        expect(guard.lockedProfitFloor).toBe(800);
        expect(guard.status).toBe('ACTIVE');

        await svc.onTick('SBIN-EQ', { ltp: 115 }); // P&L = 1500 -> trailing floor = 800 + 500 = 1300
        expect(guard.lockedProfitFloor).toBe(1300);

        await svc.onTick('SBIN-EQ', { ltp: 112 }); // P&L = 1200 <= 1300 -> exit
        expect(guard.status).toBe('PROFIT_LOCK_HIT');

        // SELL 100 qty @ 200
        const sellGuard = svc.addGuard({ symbol: 'INFY-EQ', side: 'SELL', quantity: 100, entryPrice: 200 });
        await svc.onTick('INFY-EQ', { ltp: 190 }); // P&L = 1000 -> floor = 800
        expect(sellGuard.lockedProfitFloor).toBe(800);
        await svc.onTick('INFY-EQ', { ltp: 192 }); // P&L = 800 <= 800 -> exit
        expect(sellGuard.status).toBe('PROFIT_LOCK_HIT');
    });

    it('4. Universal Exit: squares off all positions, cancels pending orders, stops algo & requires confirm to override', async () => {
        const mocks = makeMocks({
            getOrderBookImpl: async () => ({ data: [{ orderid: 'pending-1', status: 'open', tradingsymbol: 'SBIN-EQ', variety: 'NORMAL' }] })
        });
        const svc = new PositionGuardService(mocks.sessionManager, mocks.instrumentService);
        svc.updateSettings({
            slEnabled: false,
            ctcEnabled: false,
            universalExitEnabled: true,
            maxDailyLoss: 500,
            paperMode: false
        });

        const g1 = svc.addGuard({ symbol: 'SBIN-EQ', side: 'BUY', quantity: 10, entryPrice: 100, skipBrokerSl: true });
        const g2 = svc.addGuard({ symbol: 'INFY-EQ', side: 'SELL', quantity: 10, entryPrice: 200, skipBrokerSl: true });

        // SBIN drops 60 pts -> unrealized loss = -600 <= -500
        await svc.onTick('SBIN-EQ', { ltp: 40 });

        expect(g1.status).toBe('UNIVERSAL_EXIT');
        expect(g2.status).toBe('UNIVERSAL_EXIT');
        expect(mocks.cancelOrder).toHaveBeenCalledWith({ variety: 'NORMAL', orderid: 'pending-1' });
        expect(svc.canPlaceNewOrder().allowed).toBe(false);

        expect(() => svc.overrideStop({ confirm: false })).toThrow();
        svc.overrideStop({ confirm: true, reason: 'Test override' });
        expect(svc.canPlaceNewOrder().allowed).toBe(true);
    });

    it('5. Consecutive SL Hit Limit: increments on SL, resets on win, stops new trades at limit while managing open trades', async () => {
        const mocks = makeMocks();
        const svc = new PositionGuardService(mocks.sessionManager, mocks.instrumentService);
        svc.updateSettings({
            slEnabled: true,
            slMode: 'POINTS',
            slValue: 10,
            ctcEnabled: false,
            universalExitEnabled: false,
            consecutiveSlEnabled: true,
            maxConsecutiveSlHits: 2,
            consecutiveSlResetRule: 'NON_LOSS',
            paperMode: true
        });

        const g1 = svc.addGuard({ symbol: 'SBIN-EQ', side: 'BUY', quantity: 10, entryPrice: 100 });
        await svc.onTick('SBIN-EQ', { ltp: 90 });
        expect(svc.getDailyState().consecutiveSlHits).toBe(1);

        // Winning exit resets counter to 0
        const gWin = svc.addGuard({ symbol: 'SBIN-EQ', side: 'BUY', quantity: 10, entryPrice: 100 });
        await svc.executeAutoExit(gWin, 110, 'MANUAL_WIN');
        expect(svc.getDailyState().consecutiveSlHits).toBe(0);

        // Two consecutive SLs hit limit = 2
        const g2 = svc.addGuard({ symbol: 'SBIN-EQ', side: 'BUY', quantity: 10, entryPrice: 100 });
        const gOpen = svc.addGuard({ symbol: 'INFY-EQ', side: 'BUY', quantity: 10, entryPrice: 200 });
        await svc.onTick('SBIN-EQ', { ltp: 90 });
        const g3 = svc.addGuard({ symbol: 'SBIN-EQ', side: 'BUY', quantity: 10, entryPrice: 100 });
        await svc.onTick('SBIN-EQ', { ltp: 90 });

        expect(svc.getDailyState().consecutiveSlHits).toBe(2);
        expect(svc.canPlaceNewOrder().allowed).toBe(false);

        // Existing open position gOpen is still managed normally
        await svc.onTick('INFY-EQ', { ltp: 190 });
        expect(gOpen.status).toBe('STOP_LOSS_HIT');
    });

    it('Priority Conflict: Universal Exit > Profit Lock > SL > CTC on the same tick', async () => {
        const mocks = makeMocks();
        const svc = new PositionGuardService(mocks.sessionManager, mocks.instrumentService);
        svc.updateSettings({
            slEnabled: true,
            slMode: 'POINTS',
            slValue: 10,
            ctcEnabled: true,
            ctcTriggerPoints: 10,
            profitLockEnabled: true,
            profitLockTrigger: 100,
            profitLockAmount: 80,
            universalExitEnabled: true,
            maxDailyLoss: 200,
            paperMode: true
        });

        // Guard 1 is already deep in loss (-150), Guard 2 drops -100 => total -250 <= -200 AND Guard 2 hits SL simultaneously -> Universal Exit wins
        const g1 = svc.addGuard({ symbol: 'INFY-EQ', side: 'BUY', quantity: 10, entryPrice: 100 });
        g1.currentPnl = -150;
        const g2 = svc.addGuard({ symbol: 'SBIN-EQ', side: 'BUY', quantity: 10, entryPrice: 100 });
        await svc.onTick('SBIN-EQ', { ltp: 90 });
        expect(g2.status).toBe('UNIVERSAL_EXIT');
    });

    it('Retries rejected exit orders, alerts on WS disconnect, and persists state across SQLite restart', async () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'risk-test-'));
        const dbPath = path.join(dir, 'risk.db');

        try {
            const mocks = makeMocks({
                placeOrderImpl: async () => ({ status: false, message: 'RMS margin error' })
            });
            const store1 = new RiskStore(dbPath);
            const svc1 = new PositionGuardService(mocks.sessionManager, mocks.instrumentService, store1);
            svc1.updateSettings({ slEnabled: true, slMode: 'POINTS', slValue: 10, paperMode: false });

            const alerts = [];
            svc1.on('risk:alert', (a) => alerts.push(a));
            svc1.onFeedStateChange({ state: 'DISCONNECTED' });
            expect(alerts.some((a) => a.rule === 'WS_DISCONNECT_ALERT')).toBe(true);

            const g = svc1.addGuard({ symbol: 'SBIN-EQ', side: 'BUY', quantity: 10, entryPrice: 100, skipBrokerSl: true });
            await svc1.onTick('SBIN-EQ', { ltp: 90 });

            // 3 retry attempts + critical alert
            expect(mocks.placeOrder).toHaveBeenCalledTimes(3);
            expect(alerts.some((a) => a.rule === 'EXIT_ORDER_FAILED')).toBe(true);
            store1.close();

            // Restart with fresh RiskStore + PositionGuardService
            const store2 = new RiskStore(dbPath);
            const svc2 = new PositionGuardService(mocks.sessionManager, mocks.instrumentService, store2);
            expect(svc2.getDailyState().consecutiveSlHits).toBe(1);
            expect(svc2.getLogs().length).toBeGreaterThan(0);
            store2.close();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
