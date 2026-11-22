import { describe, it, expect, vi } from 'vitest';
import { PositionGuardService } from '../src/services/positionGuardService.js';

describe('PositionGuardService (SL & Cost-to-Cost)', () => {
    const mockSessionManager = {
        getValidSession: vi.fn(),
        getSdk: vi.fn().mockReturnValue({
            placeOrder: vi.fn().mockResolvedValue({ status: true, data: { orderid: 'mock-exit-123' } })
        })
    };

    const mockInstrumentService = {
        getBySymbol: vi.fn().mockReturnValue({
            symbol: 'SBIN-EQ',
            token: '3045',
            exchange: 'NSE'
        })
    };

    it('calculates initial Stop Loss correctly from maxLoss (BUY)', () => {
        const guardService = new PositionGuardService(mockSessionManager, mockInstrumentService);

        // Bought 10 shares at ₹1,000. Max money user sets to lose: ₹500
        // Loss per share = ₹500 / 10 = ₹50
        // Initial SL price = 1000 - 50 = ₹950
        const guard = guardService.addGuard({
            symbol: 'SBIN-EQ',
            side: 'BUY',
            quantity: 10,
            entryPrice: 1000,
            maxLoss: 500,
            enableC2C: true,
            c2cTriggerPct: 0.5 // +0.5% profit = ₹1005 trigger
        });

        expect(guard.slPrice).toBe(950);
        expect(guard.initialSlPrice).toBe(950);
        expect(guard.c2cTriggerPrice).toBe(1005);
        expect(guard.c2cActivated).toBe(false);
    });

    it('calculates initial Stop Loss correctly from maxLoss (SELL / Short)', () => {
        const guardService = new PositionGuardService(mockSessionManager, mockInstrumentService);

        // Short 20 shares at ₹500. Max money user sets to lose: ₹400
        // Loss per share = ₹400 / 20 = ₹20
        // Initial SL price = 500 + 20 = ₹520
        const guard = guardService.addGuard({
            symbol: 'TATAMOTORS-EQ',
            side: 'SELL',
            quantity: 20,
            entryPrice: 500,
            maxLoss: 400,
            enableC2C: true,
            c2cTriggerPct: 1.0 // 1% profit = ₹495 trigger
        });

        expect(guard.slPrice).toBe(520);
        expect(guard.initialSlPrice).toBe(520);
        expect(guard.c2cTriggerPrice).toBe(495);
        expect(guard.c2cActivated).toBe(false);
    });

    it('activates C2C when profit target is reached, and exits at entry price if price falls back', async () => {
        const guardService = new PositionGuardService(mockSessionManager, mockInstrumentService);

        const guard = guardService.addGuard({
            symbol: 'SBIN-EQ',
            side: 'BUY',
            quantity: 10,
            entryPrice: 1000,
            maxLoss: 500,
            enableC2C: true,
            c2cTriggerPct: 0.5 // ₹1005 trigger
        });

        // 1. Tick at ₹1002 (in profit, but below +0.5% trigger)
        await guardService.onTick('SBIN-EQ', { ltp: 1002 });
        expect(guard.c2cActivated).toBe(false);
        expect(guard.slPrice).toBe(950);

        // 2. Tick at ₹1006 (above +0.5% trigger) -> C2C MUST ACTIVATE!
        await guardService.onTick('SBIN-EQ', { ltp: 1006 });
        expect(guard.c2cActivated).toBe(true);
        expect(guard.slPrice).toBe(1000); // SL moved up to Entry Price (Cost-to-Cost)

        // 3. Price runs higher to ₹1025 -> Profit runs untouched
        await guardService.onTick('SBIN-EQ', { ltp: 1025 });
        expect(guard.status).toBe('ACTIVE');
        expect(guard.slPrice).toBe(1000);

        // 4. Price falls back down to initial entry point ₹1000 -> Auto square-off at Cost-to-Cost
        await guardService.onTick('SBIN-EQ', { ltp: 1000 });
        expect(guard.status).toBe('COST_TO_COST_HIT');
        expect(guard.exitPrice).toBe(1000);
        expect(guardService.activeGuards.has(guard.id)).toBe(false);
    });

    it('triggers initial SL if trade immediately goes into loss without touching C2C', async () => {
        const guardService = new PositionGuardService(mockSessionManager, mockInstrumentService);

        const guard = guardService.addGuard({
            symbol: 'SBIN-EQ',
            side: 'BUY',
            quantity: 10,
            entryPrice: 1000,
            maxLoss: 500, // SL at 950
            enableC2C: true,
            c2cTriggerPct: 0.5
        });

        // Price drops to 980, then hits 950
        await guardService.onTick('SBIN-EQ', { ltp: 980 });
        expect(guard.status).toBe('ACTIVE');

        await guardService.onTick('SBIN-EQ', { ltp: 950 });
        expect(guard.status).toBe('STOP_LOSS_HIT');
        expect(guard.exitPrice).toBe(950);
        expect(guard.c2cActivated).toBe(false);
    });

    it('supports manual moveToCostToCost', () => {
        const guardService = new PositionGuardService(mockSessionManager, mockInstrumentService);

        const guard = guardService.addGuard({
            symbol: 'SBIN-EQ',
            side: 'BUY',
            quantity: 10,
            entryPrice: 1000,
            maxLoss: 500,
            enableC2C: true
        });

        expect(guard.slPrice).toBe(950);
        expect(guard.c2cActivated).toBe(false);

        guardService.moveToCostToCost(guard.id);

        expect(guard.slPrice).toBe(1000);
        expect(guard.c2cActivated).toBe(true);
    });
});
