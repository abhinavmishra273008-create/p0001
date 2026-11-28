import { describe, expect, it, vi } from 'vitest';
import { InstrumentMasterService } from '../src/services/instrumentMasterService.js';
import { OptionChainService } from '../src/services/optionChainService.js';
import {
    classifyStrikeMoneyness,
    findAtmStrike,
    resolveOptionContract,
    shouldRecenterAtm,
    validateOptionOrderPrecheck
} from '../src/services/optionStrikeService.js';

const FUTURE_EXPIRY = (() => {
    const d = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
    return `${String(d.getDate()).padStart(2, '0')}${months[d.getMonth()]}${d.getFullYear()}`;
})();

function createMockInstruments() {
    const svc = new InstrumentMasterService();
    const strikes = [24100, 24150, 24200, 24250, 24300, 24350, 24400];
    svc.symbols = [
        { symbol: 'Nifty 50', token: '99926000', name: 'NIFTY', expiry: '', strike: 0, lotSize: 1, instrumentType: 'AMXIDX', exchangeType: 1, exchange: 'NSE' },
        { symbol: 'SENSEX', token: '99919000', name: 'SENSEX', expiry: '', strike: 0, lotSize: 1, instrumentType: 'AMXIDX', exchangeType: 3, exchange: 'BSE' },
        ...strikes.flatMap((strike, idx) => ([
            { symbol: `NIFTY${FUTURE_EXPIRY}${strike}CE`, token: `10${idx}1`, name: 'NIFTY', expiry: FUTURE_EXPIRY, strike, lotSize: 75, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' },
            { symbol: `NIFTY${FUTURE_EXPIRY}${strike}PE`, token: `10${idx}2`, name: 'NIFTY', expiry: FUTURE_EXPIRY, strike, lotSize: 75, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' }
        ])),
        { symbol: `SENSEX${FUTURE_EXPIRY}79500CE`, token: '201', name: 'SENSEX', expiry: FUTURE_EXPIRY, strike: 79500, lotSize: 20, instrumentType: 'OPTIDX', exchangeType: 4, exchange: 'BFO' }
    ];
    return svc;
}

describe('Stage 1: InstrumentMaster, Strike Logic & Pre-Order Validation', () => {
    it('resolves spot instruments, dynamic underlyings, and NFO + BFO option expiries', () => {
        const inst = createMockInstruments();
        expect(inst.getSpotInstrument('NIFTY')?.symbol).toBe('Nifty 50');
        expect(inst.getSpotInstrument('SENSEX')?.symbol).toBe('SENSEX');
        expect(inst.getOptionUnderlyings()).toEqual(['NIFTY', 'SENSEX']);
        expect(inst.getOptionExpiries('NIFTY')).toContain(FUTURE_EXPIRY);
        expect(inst.getOptionExpiries('SENSEX')).toContain(FUTURE_EXPIRY);
    });

    it('ATM tie-breaker picks higher strike: 24225 -> 24250, 24250 -> 24250, 24275 -> 24300', () => {
        const strikes = [24100, 24150, 24200, 24250, 24300, 24350, 24400];
        expect(findAtmStrike(strikes, 24225)?.atmStrike).toBe(24250);
        expect(findAtmStrike(strikes, 24250)?.atmStrike).toBe(24250);
        expect(findAtmStrike(strikes, 24275)?.atmStrike).toBe(24300);
    });

    it('hysteresis only re-centres after spot moves more than 1 full strike past current ATM', () => {
        expect(shouldRecenterAtm(24250, 24290, 50, 1)).toBe(false);
        expect(shouldRecenterAtm(24250, 24300, 50, 1)).toBe(false);
        expect(shouldRecenterAtm(24250, 24301, 50, 1)).toBe(true);
        expect(shouldRecenterAtm(24250, 24199, 50, 1)).toBe(true);
    });

    it('resolves ATM, ITM N, and OTM N symmetrically for CE and PE', () => {
        const inst = createMockInstruments();

        // Spot = 24225 => ATM = 24250
        const ceAtm = resolveOptionContract({ instrumentService: inst, underlying: 'NIFTY', expiry: FUTURE_EXPIRY, optionType: 'CE', selection: 'ATM', spotPrice: 24225 });
        const peAtm = resolveOptionContract({ instrumentService: inst, underlying: 'NIFTY', expiry: FUTURE_EXPIRY, optionType: 'PE', selection: 'ATM', spotPrice: 24225 });
        expect(ceAtm.contract.strike).toBe(24250);
        expect(peAtm.contract.strike).toBe(24250);

        // CE ITM 2 -> 24150, CE OTM 2 -> 24350
        const ceItm2 = resolveOptionContract({ instrumentService: inst, underlying: 'NIFTY', expiry: FUTURE_EXPIRY, optionType: 'CE', selection: 'ITM 2', spotPrice: 24250 });
        const ceOtm2 = resolveOptionContract({ instrumentService: inst, underlying: 'NIFTY', expiry: FUTURE_EXPIRY, optionType: 'CE', selection: 'OTM 2', spotPrice: 24250 });
        expect(ceItm2.contract.strike).toBe(24150);
        expect(ceItm2.contract.moneyness).toBe('ITM');
        expect(ceOtm2.contract.strike).toBe(24350);
        expect(ceOtm2.contract.moneyness).toBe('OTM');

        // PE mirrored: PE ITM 2 -> 24350, PE OTM 2 -> 24150
        const peItm2 = resolveOptionContract({ instrumentService: inst, underlying: 'NIFTY', expiry: FUTURE_EXPIRY, optionType: 'PE', selection: 'ITM 2', spotPrice: 24250 });
        const peOtm2 = resolveOptionContract({ instrumentService: inst, underlying: 'NIFTY', expiry: FUTURE_EXPIRY, optionType: 'PE', selection: 'OTM 2', spotPrice: 24250 });
        expect(peItm2.contract.strike).toBe(24350);
        expect(peItm2.contract.moneyness).toBe('ITM');
        expect(peOtm2.contract.strike).toBe(24150);
        expect(peOtm2.contract.moneyness).toBe('OTM');

        expect(classifyStrikeMoneyness(24150, 24250, 'CE')).toBe('ITM');
        expect(classifyStrikeMoneyness(24150, 24250, 'PE')).toBe('OTM');
    });

    it('fails safely on missing spot or out-of-range strike selection', () => {
        const inst = createMockInstruments();
        const missingSpot = resolveOptionContract({ instrumentService: inst, underlying: 'NIFTY', expiry: FUTURE_EXPIRY, optionType: 'CE', selection: 'ATM', spotPrice: 0 });
        expect(missingSpot.ok).toBe(false);

        const outOfRange = resolveOptionContract({ instrumentService: inst, underlying: 'NIFTY', expiry: FUTURE_EXPIRY, optionType: 'CE', selection: 'ITM 10', spotPrice: 24250 });
        expect(outOfRange.ok).toBe(false);
    });

    it('enforces hard blocks (bid/ask=0, market closed, WS down) and spread/volume/stale warnings', () => {
        const contract = { symbol: 'NIFTY24250CE', lotSize: 75 };
        const now = 1_700_000_000_000;
        const liveFeed = { state: 'LIVE', lastTickTime: now - 1000 };

        // Hard blocks
        expect(validateOptionOrderPrecheck({ contract, tickPacket: { tick: { bid: 0, ask: 100 }, updatedAt: now }, feedState: liveFeed, marketOpen: true, now }).allowed).toBe(false);
        expect(validateOptionOrderPrecheck({ contract, tickPacket: { tick: { bid: 100, ask: 101 }, updatedAt: now }, feedState: liveFeed, marketOpen: false, now }).allowed).toBe(false);
        expect(validateOptionOrderPrecheck({ contract, tickPacket: { tick: { bid: 100, ask: 101 }, updatedAt: now }, feedState: { state: 'DISCONNECTED' }, marketOpen: true, now }).allowed).toBe(false);

        // Cheap OTM option: bid=2.5, ask=3.0 -> mid=2.75, spread=0.50 <= max(0.02*2.75, 1)=1 => NO spread warning
        const cheap = validateOptionOrderPrecheck({
            contract,
            tickPacket: { tick: { bid: 2.5, ask: 3.0, volume: 100 * 75 }, updatedAt: now - 1000 },
            feedState: liveFeed,
            marketOpen: true,
            strikeOffsetFromAtm: 0,
            now
        });
        expect(cheap.allowed).toBe(true);
        expect(cheap.warnings).toHaveLength(0);

        // Strong spread warning >= Rs 5 & low volume < 100 lots & stale near ATM (>10s)
        const risky = validateOptionOrderPrecheck({
            contract,
            tickPacket: { tick: { bid: 100, ask: 106, volume: 50 * 75 }, updatedAt: now - 15_000 },
            feedState: liveFeed,
            marketOpen: true,
            strikeOffsetFromAtm: 1,
            now
        });
        expect(risky.allowed).toBe(true);
        expect(risky.warnings.map((w) => w.code)).toEqual(['STALE_QUOTE', 'WIDE_SPREAD_STRONG', 'LOW_VOLUME']);

        // Far strike (> 3 from ATM) with old per-strike tick does NOT warn if whole WS is active
        const farOk = validateOptionOrderPrecheck({
            contract,
            tickPacket: { tick: { bid: 10, ask: 10.5, volume: 200 * 75 }, updatedAt: now - 25_000 },
            feedState: liveFeed,
            marketOpen: true,
            strikeOffsetFromAtm: 5,
            now
        });
        expect(farOk.warnings).toHaveLength(0);
    });

    it('OptionChainService uses live spot + marketData quotes and tags ITM / ATM / OTM accurately', async () => {
        const inst = createMockInstruments();
        const marketData = vi.fn(async ({ exchangeTokens }) => {
            const tokens = exchangeTokens.NSE || exchangeTokens.NFO || [];
            return {
                data: {
                    fetched: tokens.map((token) => ({
                        exchange: exchangeTokens.NSE ? 'NSE' : 'NFO',
                        symbolToken: token,
                        ltp: token === '99926000' ? 24210 : Number(token) * 0.5,
                        close: token === '99926000' ? 24150 : Number(token) * 0.45,
                        opnInterest: 55000,
                        tradeVolume: 12000,
                        netChange: 10,
                        percentChange: 5.5
                    }))
                }
            };
        });

        const sessionManager = {
            getValidSession: vi.fn(async () => ({})),
            getSdk: () => ({
                marketData,
                optionGreek: vi.fn(async () => ({ data: [] })),
                putCallRatio: vi.fn(async () => ({ data: [] }))
            })
        };

        const service = new OptionChainService(sessionManager, inst, () => ({ 'Nifty Bank': { tick: { ltp: 51800 }, stale: false } }));
        const result = await service.getOptionChain('NIFTY', FUTURE_EXPIRY, 10);

        expect(result.ok).toBe(true);
        expect(result.spotPrice).toBe(24210);
        expect(result.atmStrike).toBe(24200);

        const row24100 = result.strikes.find((r) => r.strikePrice === 24100);
        const row24200 = result.strikes.find((r) => r.strikePrice === 24200);
        const row24300 = result.strikes.find((r) => r.strikePrice === 24300);

        expect(row24100.call.moneyness).toBe('ITM');
        expect(row24100.put.moneyness).toBe('OTM');
        expect(row24200.isAtm).toBe(true);
        expect(row24300.call.moneyness).toBe('OTM');
        expect(row24300.put.moneyness).toBe('ITM');
    });
});
