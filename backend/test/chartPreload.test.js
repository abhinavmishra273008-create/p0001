import { describe, expect, it } from 'vitest';
import { ChartPreload } from '../src/services/chartPreload.js';

const options = [];
for (let strike = 100; strike <= 400; strike += 5) {
    for (const type of ['CE', 'PE']) options.push({ symbol: `N${strike}${type}`, name: 'N', expiry: 'E', strike });
}
const spot = { symbol: 'N50', name: 'N' };

function make() {
    const state = { strike: 150, open: true };
    const preload = new ChartPreload({
        instrumentService: { getSpotInstrument: () => spot, getOptionsByUnderlyingAndExpiry: () => options },
        candles: { missesTicks: () => false, loadAhead: async () => true },
        getCentres: async () => [options.find(({ strike }) => strike === state.strike)],
        canLoad: () => false,
        isMarketOpen: () => state.open,
        onChange: () => {}
    });
    return { state, preload, symbols: () => preload.instruments().map(({ symbol }) => symbol) };
}

describe('charts loaded ahead', () => {
    it('has the index and 3 strikes on each side, CE and PE, without an open chart', async () => {
        const { preload, symbols } = make();
        await preload.check();
        expect(symbols()).toHaveLength(15);
        expect(symbols()).toEqual(expect.arrayContaining(['N50', 'N135CE', 'N135PE', 'N165CE', 'N165PE']));
    });

    it('keeps the live prices of old strikes until the market closes', async () => {
        const { state, preload, symbols } = make();
        for (state.strike = 150; state.strike <= 215; state.strike += 5) await preload.check();
        expect(symbols()).toContain('N135CE');
        state.open = false;
        state.strike = 215;
        await preload.check();
        expect(symbols()).toHaveLength(30);
        expect(symbols()).toContain('N230PE');
    });

    it('stays far below the 1000 subscriptions of the feed', async () => {
        const { state, preload, symbols } = make();
        for (state.strike = 120; state.strike <= 380; state.strike += 5) await preload.check();
        expect(symbols()).toHaveLength(100);
        expect(symbols()).toContain('N380CE');
    });
});
