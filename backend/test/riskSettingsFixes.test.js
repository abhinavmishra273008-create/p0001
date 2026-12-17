import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sanitizeIndicatorSettings } from '../../shared/indicators/defaults.js';
import { IndicatorSettingsStore } from '../src/services/indicatorSettingsStore.js';
import { RiskManagementService } from '../src/services/riskManagementService.js';
import { MultiAccountManager } from '../src/accounts/multiAccountManager.js';

function createRisk(overrides = {}, dayPnl = 0) {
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
    const summary = { data: { dayPnl } };
    const brokerRouter = {
        placeOrder: vi.fn(async (params) => ({ status: true, data: { orderid: `EXIT-${params.tradingsymbol}` } })),
        getAccountSummary: vi.fn(async () => summary)
    };
    const service = new RiskManagementService({
        brokerRouter,
        settingsStore: { getSettings: () => ({ settings: { risk: settings } }) },
        accountService: { getSnapshot: () => ({ dayPnl: 0 }) }
    });
    return { service, brokerRouter, settings, summary };
}

describe('risk settings accept 0 as "off"', () => {
    it('keeps a universal max loss of 0 instead of resetting it to the default', () => {
        const { settings, warnings } = sanitizeIndicatorSettings({
            risk: { ue_enabled: true, ue_max_loss: 0, ue_max_profit: 2500, sl_points: 0, ctc_trigger_points: 0, pl_trigger_amount: 0 }
        });
        expect(settings.risk.ue_max_loss).toBe(0);
        expect(settings.risk.ue_max_profit).toBe(2500);
        expect(settings.risk.sl_points).toBe(0);
        expect(settings.risk.ctc_trigger_points).toBe(0);
        expect(settings.risk.pl_trigger_amount).toBe(0);
        expect(warnings.filter((w) => w.startsWith('risk.'))).toEqual([]);
    });

    it('still rejects negative and non-numeric risk values', () => {
        const { settings, warnings } = sanitizeIndicatorSettings({ risk: { ue_max_loss: -5, sl_points: 'abc', pl_lock_amount: '' } });
        expect(settings.risk.ue_max_loss).toBe(5000);
        expect(settings.risk.sl_points).toBe(10);
        expect(settings.risk.pl_lock_amount).toBe(1000);
        expect(warnings.filter((w) => w.startsWith('risk.')).length).toBe(3);
    });

    it('universal exit with max loss 0 ignores losses but still takes the profit target', async () => {
        const { service, brokerRouter, summary } = createRisk({ ue_enabled: true, ue_max_loss: 0, ue_max_profit: 1000 }, -50_000);
        service.registerEntry({ symbol: 'UE', side: 'BUY', quantity: 1, entryPrice: 100 });
        await service.processTick('UE', 99);
        expect(service.canTrade()).toBe(true);
        expect(brokerRouter.placeOrder).not.toHaveBeenCalled();

        summary.data.dayPnl = 1200;
        service.lastUniversalCheck = 0;
        await service.processTick('UE', 101);
        expect(service.canTrade()).toBe(false);
        expect(service.haltReason).toBe('UNIVERSAL_MAX_PROFIT');
        expect(brokerRouter.placeOrder).toHaveBeenCalledTimes(1);
    });

    it('an SL of 0 points places no stop and never exits', async () => {
        const { service, brokerRouter } = createRisk({ sl_enabled: true, sl_points: 0 });
        service.registerEntry({ symbol: 'NOSL', side: 'BUY', quantity: 1, entryPrice: 100 });
        expect(service.positions.get('NOSL').stopLoss).toBeNull();
        await service.processTick('NOSL', 1);
        expect(brokerRouter.placeOrder).not.toHaveBeenCalled();
    });

    it('a CTC trigger of 0 never arms', async () => {
        const { service } = createRisk({ ctc_enabled: true, ctc_trigger_points: 0 });
        service.registerEntry({ symbol: 'CTC0', side: 'BUY', quantity: 1, entryPrice: 100 });
        await service.processTick('CTC0', 100);
        await service.processTick('CTC0', 101);
        expect(service.positions.get('CTC0').ctcArmed).toBe(false);
    });
});

describe('opposite-side orders net the tracked position', () => {
    it('a closing SELL removes a BUY instead of tracking a new short', () => {
        const { service } = createRisk({ sl_enabled: true, sl_points: 5 });
        service.registerEntry({ symbol: 'NET', side: 'BUY', quantity: 75, entryPrice: 100 });
        service.registerEntry({ symbol: 'NET', side: 'SELL', quantity: 75, entryPrice: 110 });
        expect(service.positions.has('NET')).toBe(false);
    });

    it('a partial SELL reduces the BUY and keeps its entry and stop', () => {
        const { service } = createRisk({ sl_enabled: true, sl_points: 5 });
        service.registerEntry({ symbol: 'NET', side: 'BUY', quantity: 150, entryPrice: 100 });
        service.registerEntry({ symbol: 'NET', side: 'SELL', quantity: 75, entryPrice: 104 });
        const position = service.positions.get('NET');
        expect(position).toMatchObject({ side: 'BUY', quantity: 75, entryPrice: 100, stopLoss: 95 });
    });

    it('an oversized SELL flips to a short with the excess quantity', () => {
        const { service } = createRisk({ sl_enabled: true, sl_points: 5 });
        service.registerEntry({ symbol: 'NET', side: 'BUY', quantity: 75, entryPrice: 100 });
        service.registerEntry({ symbol: 'NET', side: 'SELL', quantity: 100, entryPrice: 102 });
        expect(service.positions.get('NET')).toMatchObject({ side: 'SELL', quantity: 25, entryPrice: 102, stopLoss: 107 });
    });

    it('a closing order with no price (live MARKET) still closes the position', () => {
        const { service } = createRisk();
        service.registerEntry({ symbol: 'MKT', side: 'BUY', quantity: 10, entryPrice: 100 });
        service.registerEntry({ symbol: 'MKT', side: 'SELL', quantity: 10, entryPrice: 0 });
        expect(service.positions.has('MKT')).toBe(false);
    });
});

describe('a risk halt blocks new exposure but never an exit', () => {
    it('recognises reducing orders', () => {
        const { service } = createRisk();
        service.registerEntry({ symbol: 'H', side: 'BUY', quantity: 50, entryPrice: 100 });
        expect(service.isReducingOrder('h', 'SELL', 50)).toBe(true);
        expect(service.isReducingOrder('H', 'SELL', 60)).toBe(false);
        expect(service.isReducingOrder('H', 'BUY', 10)).toBe(false);
        expect(service.isReducingOrder('OTHER', 'SELL', 10)).toBe(false);
    });

    it('executeOrder lets a closing order through while halted and rejects a new one', async () => {
        const { service } = createRisk();
        service.registerEntry({ symbol: 'H', side: 'BUY', quantity: 50, entryPrice: 100 });
        service.halted = true;
        service.haltReason = 'UNIVERSAL_MAX_LOSS';
        const router = {
            placeOrder: vi.fn(async () => ({ status: true, data: { orderid: 'X1' } })),
            isPaperMode: () => false
        };
        const manager = Object.create(MultiAccountManager.prototype);
        manager.accounts = new Map();

        const blocked = await manager.executeOrder({
            riskService: service,
            primaryRouter: router,
            params: { tradingsymbol: 'NEW', transactiontype: 'BUY', quantity: 1, price: 10 }
        });
        expect(blocked.status).toBe('REJECTED');
        expect(router.placeOrder).not.toHaveBeenCalled();

        const exit = await manager.executeOrder({
            riskService: service,
            primaryRouter: router,
            params: { tradingsymbol: 'H', transactiontype: 'SELL', quantity: 50, price: '0' }
        });
        expect(exit.status).toBe('SUBMITTED');
        expect(service.positions.has('H')).toBe(false);
    });

    it('tracks a live MARKET entry at the given estimated price', async () => {
        const { service } = createRisk();
        const router = { placeOrder: vi.fn(async () => ({ status: true, data: { orderid: 'L1' } })), isPaperMode: () => false };
        const manager = Object.create(MultiAccountManager.prototype);
        manager.accounts = new Map();
        await manager.executeOrder({
            riskService: service,
            primaryRouter: router,
            entryPrice: 245.5,
            params: { tradingsymbol: 'LIVE', transactiontype: 'BUY', quantity: 25, price: '0' }
        });
        expect(service.positions.get('LIVE')).toMatchObject({ side: 'BUY', quantity: 25, entryPrice: 245.5 });
    });
});

describe('indicator saves never reset risk settings', () => {
    it('keeps risk across indicator save, reset and preset load; the risk route can still change it', () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'risk-keep-'));
        try {
            const store = new IndicatorSettingsStore(path.join(dir, 'indicators.db'));
            const current = store.getSettings().settings;
            store.saveSettings({ settings: { ...current, risk: { ...current.risk, ue_enabled: true, ue_max_loss: 0, sl_enabled: true, sl_points: 7 } }, includeRisk: true });
            const risk = store.getSettings().settings.risk;
            expect(risk).toMatchObject({ ue_enabled: true, ue_max_loss: 0, sl_enabled: true, sl_points: 7 });

            // Indicator editor save without a risk block (or with a stale one).
            store.saveSettings({ settings: { rsi: { period: 9 } } });
            expect(store.getSettings().settings.risk).toEqual(risk);
            store.saveSettings({ settings: { ...store.getSettings().settings, risk: { sl_enabled: false } } });
            expect(store.getSettings().settings.risk).toEqual(risk);

            store.resetSettings({});
            expect(store.getSettings().settings.risk).toEqual(risk);
            expect(store.getSettings().settings.rsi.period).toBe(14);

            store.savePreset({ name: 'P', settings: store.getSettings().settings });
            store.loadPreset({ name: 'P' });
            expect(store.getSettings().settings.risk).toEqual(risk);
            store.close();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
