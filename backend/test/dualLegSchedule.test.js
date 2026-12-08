import { describe, expect, it } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { CentralSignalManager } from '../src/accounts/signalManager.js';
import { AlgoRuleStore } from '../src/accounts/algoRuleStore.js';
import { MultiAccountManager } from '../src/accounts/multiAccountManager.js';
import { PaperBroker } from '../src/broker/paperBroker.js';
import { BrokerRouter } from '../src/broker/brokerAdapter.js';
import { InstrumentMasterService } from '../src/services/instrumentMasterService.js';

function ist(hhmm) {
    const [hh, mm] = hhmm.split(':').map(Number);
    return Date.UTC(2026, 11, 7, 0, 0, 0) + (hh * 60 + mm - 330) * 60_000;
}

async function setup(dir) {
    const master = new InstrumentMasterService();
    master.symbols = [
        { symbol: 'NIFTY', token: '99926000', name: 'NIFTY', expiry: '', strike: null, lotSize: 1, instrumentType: 'AMXIDX', exchangeType: 1, exchange: 'NSE' },
        { symbol: 'NIFTY26DEC24500CE', token: '81001', name: 'NIFTY', expiry: '26DEC2026', strike: 24500, lotSize: 75, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' },
        { symbol: 'NIFTY26DEC24500PE', token: '81002', name: 'NIFTY', expiry: '26DEC2026', strike: 24500, lotSize: 75, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' }
    ];
    master.indexSymbols();
    const subscribed = [];
    const manager = new CentralSignalManager({
        accountManager: new MultiAccountManager({ store: { load: async () => [], save: async () => {} } }),
        primaryRouter: new BrokerRouter({ paperBroker: new PaperBroker(1_000_000) }),
        instrumentService: master,
        optionChainService: { getOptionChain: async () => ({ spotPrice: 24505, atmStrike: 24500, rows: [] }) },
        getLatestTicks: () => ({ NIFTY: { tick: { ltp: 24505 } } }),
        subscribeSymbol: (inst) => { subscribed.push(inst.symbol); },
        ruleStore: new AlgoRuleStore(path.join(dir, 'rules.json'))
    });
    await manager.init();
    await manager.saveRule({
        id: 'both',
        enabled: true,
        lots: 1,
        signalSource: 'CONTRACT',
        timeframe: 'ONE_MINUTE',
        strikeSelection: { enabled: true, underlying: 'NIFTY', optionType: 'BOTH', mode: 'ATM_OFFSET', moneyness: 'ATM' },
        schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    return { manager, subscribed };
}

describe('simultaneous CE + PE schedule', () => {
    it('moves PE to scanning when only CE has printed a candle after start time', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'dual-sched-'));
        try {
            const { manager } = await setup(dir);
            // A doji (no green/red signal) on CE only; PE has not ticked yet.
            await manager.processCandleEvent({
                type: 'candle:tick', symbol: 'NIFTY26DEC24500CE', interval: 'ONE_MINUTE', now: ist('10:01'),
                candle: { time: 1000, open: 150, close: 150 }
            });
            const states = manager.getStatus().ruleStates;
            expect(states['both:CE']).toBe('SCANNING_GREEN_ENTRY');
            expect(states['both:PE']).toBe('SCANNING_GREEN_ENTRY');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('moves both legs on the clock with no candles at all, and back after no-entry time', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'dual-sched-'));
        try {
            const { manager } = await setup(dir);
            await manager.refreshScheduleStates(new Date(ist('09:10')));
            expect(manager.getStatus().ruleStates['both:PE']).toBe('WAITING_FOR_START_TIME');
            await manager.refreshScheduleStates(new Date(ist('09:21')));
            let states = manager.getStatus().ruleStates;
            expect(states['both:CE']).toBe('SCANNING_GREEN_ENTRY');
            expect(states['both:PE']).toBe('SCANNING_GREEN_ENTRY');
            expect(states.both).toBe('SCANNING_GREEN_ENTRY');
            await manager.refreshScheduleStates(new Date(ist('14:50')));
            states = manager.getStatus().ruleStates;
            expect(states['both:PE']).toBe('NO_NEW_ENTRIES');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('never overrides a leg that is in a position', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'dual-sched-'));
        try {
            const { manager } = await setup(dir);
            manager.ruleStates.set('both:CE', 'IN_POSITION');
            await manager.refreshScheduleStates(new Date(ist('14:50')));
            expect(manager.getStatus().ruleStates['both:CE']).toBe('IN_POSITION');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
