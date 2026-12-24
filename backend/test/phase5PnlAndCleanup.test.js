import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
    DEFAULT_NSE_OPTIONS_CHARGES,
    calculateOrderCharges,
    calculateRoundTripPnl
} from '../../shared/charges.js';
import { PaperBroker } from '../src/broker/paperBroker.js';
import { BrokerRouter } from '../src/broker/brokerAdapter.js';
import { RiskManagementService } from '../src/services/riskManagementService.js';
import { resolveOptionContractByDelta } from '../src/services/optionStrikeService.js';
import { InstrumentMasterService } from '../src/services/instrumentMasterService.js';

describe('Phase 5: Gross/Net P&L with Official Charges, Estimated Option Chain Block & Cleanup', () => {
    it('calculates exact current official NSE options charges (April 1, 2026 STT 0.15%, ₹20 brokerage, NSE 0.03503%, GST 18%, stamp 0.003%)', () => {
        expect(DEFAULT_NSE_OPTIONS_CHARGES).toMatchObject({
            brokeragePerOrder: 20,
            sttSellRate: 0.0015,
            exchangeTxnRate: 0.0003503,
            sebiTurnoverRate: 0.000001,
            stampDutyBuyRate: 0.00003,
            gstRate: 0.18
        });

        // BUY 75 @ 100 (turnover ₹7,500) -> SELL 75 @ 110 (turnover ₹8,250)
        // Gross = +₹750
        // Buy leg: brok=20, stt=0, exch=2.62725, sebi=0.0075, stamp=0.225, gst=18%*(22.63475)=4.074255 -> total=26.93
        // Sell leg: brok=20, stt=12.375, exch=2.889975, sebi=0.00825, stamp=0, gst=18%*(22.898225)=4.12168 -> total=39.39
        const rt = calculateRoundTripPnl({ buyPrice: 100, sellPrice: 110, quantity: 75 });
        expect(rt.grossPnl).toBe(750);
        expect(rt.buyCharges.brokerage).toBe(20);
        expect(rt.buyCharges.stt).toBe(0);
        expect(rt.sellCharges.stt).toBeCloseTo(12.38, 2);
        expect(rt.charges).toBeCloseTo(66.32, 1);
        expect(rt.netPnl).toBeCloseTo(750 - rt.charges, 2);

        // Configurable rates override cleanly
        const custom = calculateOrderCharges({ side: 'SELL', price: 100, quantity: 75, rates: { brokeragePerOrder: 0, sttSellRate: 0.001 } });
        expect(custom.brokerage).toBe(0);
        expect(custom.stt).toBe(7.5);
    });

    it('reports Gross P&L, Charges, and Net P&L in PaperBroker and triggers Global Universal Exit on Net P&L', async () => {
        const paper = new PaperBroker(100_000);
        const router = new BrokerRouter({ paperBroker: paper });
        const settingsStore = {
            getSettings: () => ({
                settings: {
                    risk: { ue_enabled: true, ue_max_loss: 500, ue_max_profit: 500, ue_profit_mode: 'AMOUNT' }
                }
            })
        };
        const risk = new RiskManagementService({ brokerRouter: router, settingsStore });

        paper.updateQuote('NIFTY26DEC24500CE', { ltp: 100, bid: 100, ask: 100 });
        await paper.placeOrder({
            tradingsymbol: 'NIFTY26DEC24500CE', exchange: 'NFO', transactiontype: 'BUY',
            ordertype: 'MARKET', producttype: 'INTRADAY', quantity: 75
        });

        // At 107: Gross = +₹525, but entry charge (~₹26.93) means Net = ₹498.07 (< ₹500!) -> Universal Exit must NOT fire yet!
        paper.updateQuote('NIFTY26DEC24500CE', { ltp: 107, bid: 107, ask: 107 });
        const s1 = (await paper.getAccountSummary()).data;
        expect(s1.grossDayPnl).toBe(525);
        expect(s1.chargesPaid).toBeGreaterThan(25);
        expect(s1.netDayPnl).toBeLessThan(500);
        await risk.checkUniversalExit();
        expect(risk.halted).toBe(false);

        // At 108: Gross = +₹600, Net = ~₹573 >= ₹500 -> Universal Exit FIRES on Net P&L!
        paper.updateQuote('NIFTY26DEC24500CE', { ltp: 108, bid: 108, ask: 108 });
        risk.lastUniversalCheck = 0;
        await risk.checkUniversalExit();
        expect(risk.halted).toBe(true);
        expect(risk.haltReason).toBe('UNIVERSAL_MAX_PROFIT');
        expect(risk.getStatus().grossDayPnl).toBe(600);
        expect(risk.getStatus().chargesPaid).toBeGreaterThan(25);
        expect(risk.getStatus().netDayPnl).toBeGreaterThanOrEqual(500);
    });

    it('blocks strike resolution when option chain contains only estimated values (never trades on estimated data)', async () => {
        const master = new InstrumentMasterService();
        master.symbols = [
            { symbol: 'NIFTY26DEC24500CE', token: '81001', name: 'NIFTY', expiry: '26DEC2026', strike: 24500, lotSize: 75, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' }
        ];
        master.indexSymbols();
        const estimatedChainService = {
            getOptionChain: async () => ({
                ok: true,
                spotPrice: 24500,
                spotSource: 'estimated',
                hasEstimatedValues: true,
                atmStrike: 24500,
                strikes: [{
                    strikePrice: 24500,
                    call: { symbol: 'NIFTY26DEC24500CE', token: '81001', delta: 0.5, ltp: 150, estimated: true }
                }]
            })
        };
        const res = await resolveOptionContractByDelta({
            instrumentService: master,
            optionChainService: estimatedChainService,
            underlying: 'NIFTY',
            expiry: '26DEC2026',
            optionType: 'CE',
            targetDelta: 0.5,
            spotPrice: 0
        });
        expect(res.ok).toBe(false);
        expect(res.error).toMatch(/ESTIMATED_OPTION_DATA_BLOCKED/);
    });

    it('moves vitest to devDependencies in frontend/package.json without changing its version', () => {
        const pkg = JSON.parse(readFileSync(path.resolve(process.cwd(), '../frontend/package.json'), 'utf8'));
        expect(pkg.dependencies?.vitest).toBeUndefined();
        expect(pkg.devDependencies?.vitest).toBe('5.1.2');
    });
});
