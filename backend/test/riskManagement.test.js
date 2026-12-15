import { describe, expect, it, vi } from 'vitest';
import { RiskManagementService } from '../src/services/riskManagementService.js';

function createRisk(overrides = {}) {
    const settings = {
        ctc_enabled: false,
        ctc_trigger_points: 10,
        sl_enabled: false,
        sl_points: 10,
        pl_enabled: false,
        pl_trigger_amount: 1000,
        pl_lock_amount: 1000,
        ue_enabled: false,
        ue_max_loss: 5000,
        ue_max_profit: 5000,
        csl_enabled: false,
        csl_max_count: 3,
        ...overrides
    };
    const brokerRouter = {
        placeOrder: vi.fn(async (params) => ({ status: true, data: { orderid: `EXIT-${params.tradingsymbol}` } })),
        getAccountSummary: vi.fn(async () => ({ data: { dayPnl: 0 } }))
    };
    const service = new RiskManagementService({
        brokerRouter,
        settingsStore: { getSettings: () => ({ settings: { risk: settings } }) },
        accountService: { getSnapshot: () => ({ dayPnl: 0 }) }
    });
    return { service, brokerRouter, settings };
}

describe('Risk management state machine', () => {
    it('arms CTC for BUY and exits at cost only after a later back-to-entry tick', async () => {
        const { service, brokerRouter } = createRisk({ ctc_enabled: true, ctc_trigger_points: 10 });
        service.registerEntry({ symbol: 'TEST', side: 'BUY', quantity: 1, entryPrice: 100 });
        await service.processTick('TEST', 110);
        expect(service.positions.get('TEST').ctcArmed).toBe(true);
        await service.processTick('TEST', 105);
        expect(brokerRouter.placeOrder).not.toHaveBeenCalled();
        await service.processTick('TEST', 100);
        expect(brokerRouter.placeOrder).toHaveBeenCalledTimes(1);
    });

    it('arms CTC for SELL and mirrors trigger/back-to-cost behavior', async () => {
        const { service, brokerRouter } = createRisk({ ctc_enabled: true, ctc_trigger_points: 10 });
        service.registerEntry({ symbol: 'TEST', side: 'SELL', quantity: 1, entryPrice: 100 });
        await service.processTick('TEST', 90);
        expect(service.positions.get('TEST').ctcArmed).toBe(true);
        await service.processTick('TEST', 95);
        expect(brokerRouter.placeOrder).not.toHaveBeenCalled();
        await service.processTick('TEST', 100);
        expect(brokerRouter.placeOrder).toHaveBeenCalledTimes(1);
    });

    it('moves the CTC stop to entry + lock points and exits there as CTC, not as an SL hit', async () => {
        const { service, brokerRouter } = createRisk({
            ctc_enabled: true, ctc_trigger_points: 10, ctc_lock_points: 3,
            sl_enabled: true, sl_points: 10, csl_enabled: true, csl_max_count: 1
        });
        const exits = [];
        service.on('risk:force_exit', (event) => exits.push(event.reason));
        service.registerEntry({ symbol: 'TEST', side: 'BUY', quantity: 1, entryPrice: 100 });
        expect(service.positions.get('TEST').stopLoss).toBe(90);
        await service.processTick('TEST', 110);
        expect(service.positions.get('TEST').stopLoss).toBe(103);
        await service.processTick('TEST', 104);
        expect(brokerRouter.placeOrder).not.toHaveBeenCalled();
        await service.processTick('TEST', 103);
        expect(brokerRouter.placeOrder).toHaveBeenCalledTimes(1);
        expect(exits).toEqual(['CTC_COST_EXIT']);
        expect(service.consecutiveSlHits).toBe(0);
        expect(service.halted).toBe(false);
    });

    it('mirrors the CTC lock for SELL and caps a lock at or above the trigger', async () => {
        const { service } = createRisk({ ctc_enabled: true, ctc_trigger_points: 10, ctc_lock_points: 15 });
        service.registerEntry({ symbol: 'TEST', side: 'SELL', quantity: 1, entryPrice: 100 });
        await service.processTick('TEST', 90);
        expect(service.positions.get('TEST').stopLoss).toBe(95);
    });

    it('keeps protecting open positions after trading is halted', async () => {
        const { service, brokerRouter } = createRisk({ sl_enabled: true, sl_points: 10 });
        service.registerEntry({ symbol: 'TEST', side: 'BUY', quantity: 1, entryPrice: 100 });
        service.halted = true;
        service.haltReason = 'CONSECUTIVE_SL_LIMIT';
        await service.processTick('TEST', 89);
        expect(brokerRouter.placeOrder).toHaveBeenCalledTimes(1);
    });

    it('places mirrored BUY/SELL stop loss state after entry', () => {
        const buy = createRisk({ sl_enabled: true, sl_points: 10 });
        buy.service.registerEntry({ symbol: 'BUYTEST', side: 'BUY', quantity: 1, entryPrice: 100 });
        expect(buy.service.positions.get('BUYTEST').stopLoss).toBe(90);

        const sell = createRisk({ sl_enabled: true, sl_points: 10 });
        sell.service.registerEntry({ symbol: 'SELLTEST', side: 'SELL', quantity: 1, entryPrice: 100 });
        expect(sell.service.positions.get('SELLTEST').stopLoss).toBe(110);
    });

    it('arms profit lock and does not exit on the arming tick', async () => {
        const { service, brokerRouter } = createRisk({
            pl_enabled: true, pl_trigger_amount: 100, pl_lock_amount: 80
        });
        service.registerEntry({ symbol: 'TEST', side: 'BUY', quantity: 1, entryPrice: 100 });
        await service.processTick('TEST', 200);
        expect(service.positions.get('TEST').profitLockArmed).toBe(true);
        expect(brokerRouter.placeOrder).not.toHaveBeenCalled();
        await service.processTick('TEST', 190);
        expect(brokerRouter.placeOrder).not.toHaveBeenCalled();
        await service.processTick('TEST', 180);
        expect(brokerRouter.placeOrder).toHaveBeenCalledTimes(1);
    });

    it('fires the SL exit on the hitting tick without waiting for the broker P&L call', async () => {
        const { service, brokerRouter } = createRisk({ sl_enabled: true, sl_points: 10, ue_enabled: true });
        let releaseSummary;
        brokerRouter.getAccountSummary.mockImplementation(() => new Promise((resolve) => {
            releaseSummary = () => resolve({ data: { dayPnl: 0 } });
        }));
        service.registerEntry({ symbol: 'FAST', side: 'BUY', quantity: 1, entryPrice: 100 });
        const tick = service.processTick('FAST', 89);
        await new Promise((resolve) => setTimeout(resolve, 0));
        // The broker P&L call is still pending, yet the stop-loss exit is already out.
        expect(brokerRouter.placeOrder).toHaveBeenCalledTimes(1);
        expect(service.positions.has('FAST')).toBe(false);
        releaseSummary();
        await tick;
    });

    it('universal exit has highest priority and blocks further trading', async () => {
        const { service, brokerRouter } = createRisk({ ue_enabled: true, ue_max_loss: 500, ue_max_profit: 0 });
        brokerRouter.getAccountSummary.mockResolvedValue({ data: { dayPnl: -600 } });
        service.registerEntry({ symbol: 'TEST', side: 'BUY', quantity: 1, entryPrice: 100 });
        await service.processTick('TEST', 99);
        expect(service.halted).toBe(true);
        expect(service.haltReason).toBe('UNIVERSAL_MAX_LOSS');
        expect(service.canTrade()).toBe(false);
    });

    it('supports Universal Max Profit in percentage mode based on capital', async () => {
        const { service, brokerRouter } = createRisk({
            ue_enabled: true,
            ue_max_loss: 5000,
            ue_max_profit: 5,
            ue_profit_mode: 'PERCENT'
        });
        brokerRouter.getAccountSummary.mockResolvedValue({ data: { startingCoins: 10000, dayPnl: 400 } });
        service.registerEntry({ symbol: 'PCTTEST', side: 'BUY', quantity: 1, entryPrice: 100 });
        await service.processTick('PCTTEST', 102);
        expect(service.halted).toBe(false);

        service.lastUniversalCheck = 0;
        brokerRouter.getAccountSummary.mockResolvedValue({ data: { startingCoins: 10000, dayPnl: 500 } });
        await service.processTick('PCTTEST', 105);
        expect(service.halted).toBe(true);
        expect(service.haltReason).toBe('UNIVERSAL_MAX_PROFIT');
    });

    it('consecutive SL count stops the algo and profitable exit resets it', async () => {
        const { service, brokerRouter } = createRisk({ sl_enabled: true, sl_points: 10, csl_enabled: true, csl_max_count: 2 });
        service.registerEntry({ symbol: 'ONE', side: 'BUY', quantity: 1, entryPrice: 100 });
        await service.processTick('ONE', 89);
        expect(service.consecutiveSlHits).toBe(1);

        service.registerEntry({ symbol: 'TWO', side: 'BUY', quantity: 1, entryPrice: 100 });
        await service.processTick('TWO', 89);
        expect(service.halted).toBe(true);
        expect(brokerRouter.placeOrder).toHaveBeenCalledTimes(2);

        const reset = createRisk({ sl_enabled: true, sl_points: 10, csl_enabled: true, csl_max_count: 3 });
        reset.service.registerEntry({ symbol: 'WIN', side: 'BUY', quantity: 1, entryPrice: 100 });
        await reset.service.placeExit(reset.service.positions.get('WIN'), 'PROFITABLE_EXIT', 120);
        reset.service.onProfitableExit();
        expect(reset.service.consecutiveSlHits).toBe(0);
    });
});
