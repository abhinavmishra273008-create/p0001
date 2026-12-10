import { describe, expect, it } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { CentralSignalManager } from '../src/accounts/signalManager.js';
import { AlgoRuleStore } from '../src/accounts/algoRuleStore.js';
import { MultiAccountManager } from '../src/accounts/multiAccountManager.js';
import { PaperBroker } from '../src/broker/paperBroker.js';
import { BrokerRouter } from '../src/broker/brokerAdapter.js';
import { RiskManagementService } from '../src/services/riskManagementService.js';
import { InstrumentMasterService } from '../src/services/instrumentMasterService.js';
import { CandleAggregator } from '../src/stream/candleAggregator.js';
import Fastify from 'fastify';
import { registerApiRoutes } from '../src/routes/apiRoutes.js';

// End-to-end: rule exactly as the Automation panel saves it by default, driven by
// raw ticks through the real CandleAggregator, the way server.js wires it.

const istMs = (hhmm, sec = 0) => {
    const [hh, mm] = hhmm.split(':').map(Number);
    return Date.UTC(2026, 11, 10, 0, 0, 0) + ((hh * 60 + mm - 330) * 60 + sec) * 1000;
};

const PANEL_DEFAULT_RULE = {
    enabled: true,
    lots: 1,
    signalSource: 'CONTRACT',
    chartType: 'candle',
    symboltoken: '',
    exchange: 'NSE',
    tradingsymbol: '',
    timeframe: 'ONE_MINUTE',
    maxEntriesPerDay: 0,
    reentryDelaySec: 30,
    schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' },
    entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0, indicatorCondition: 'SMA_CROSS_UP' },
    exitTrigger: { mode: 'CANDLE_RED_TICK_START', tickBufferPoints: 0, indicatorCondition: 'SMA_CROSS_DOWN' }
};

function setup() {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'algo-scenario-'));
    const master = new InstrumentMasterService();
    // Same shape as the real Angel instrument master: the index spot is "Nifty 50".
    master.symbols = [
        { symbol: 'Nifty 50', token: '99926000', name: 'NIFTY', expiry: '', strike: null, lotSize: 1, instrumentType: 'AMXIDX', exchangeType: 1, exchange: 'NSE' },
        { symbol: 'SBIN-EQ', token: '3045', name: 'SBIN', expiry: '', strike: null, lotSize: 1, instrumentType: '', exchangeType: 1, exchange: 'NSE' },
        ...[24400, 24450, 24500, 24550, 24600].flatMap((strike) => [
            { symbol: `NIFTY15DEC26${strike}CE`, token: `C${strike}`, name: 'NIFTY', expiry: '15DEC2026', strike, lotSize: 75, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' },
            { symbol: `NIFTY15DEC26${strike}PE`, token: `P${strike}`, name: 'NIFTY', expiry: '15DEC2026', strike, lotSize: 75, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' }
        ])
    ];
    master.indexSymbols();

    const ticks = {};
    const paperBroker = new PaperBroker(10_000_000);
    const primaryRouter = new BrokerRouter({ paperBroker });
    const settingsStore = { getSettings: () => ({ settings: { risk: {} } }) };
    const riskService = new RiskManagementService({ brokerRouter: primaryRouter, settingsStore, instrumentService: master });
    const ruleStore = new AlgoRuleStore(path.join(dir, 'rules.json'));
    const manager = new CentralSignalManager({
        accountManager: new MultiAccountManager({ store: { load: async () => [], save: async () => {} } }),
        primaryRouter,
        instrumentService: master,
        getLatestTicks: () => ticks,
        riskService,
        ruleStore,
        subscribeSymbol: () => {}
    });
    const aggregator = new CandleAggregator(null);
    const pending = [];
    aggregator.on('candle:update', ({ symbol, interval, candle }) => {
        pending.push(manager.processCandleEvent({ type: 'candle:tick', symbol, interval, candle, now: candle.time * 1000 }));
    });
    aggregator.on('candle:final', ({ symbol, interval, candle }) => {
        pending.push(manager.processCandleEvent({ type: 'candle:final', symbol, interval, candle, now: candle.time * 1000 }));
    });

    const tick = async (symbol, ltp, ms) => {
        const ref = master.getBySymbol(symbol);
        ticks[symbol] = { tick: { ltp, exchangeTimestamp: ms }, updatedAt: ms };
        aggregator.processTick(ref, { ltp, exchangeTimestamp: ms });
        while (pending.length) await pending.shift();
    };
    const openSymbols = () => paperBroker.positions.filter((p) => Number(p.netqty) !== 0).map((p) => p.tradingsymbol).sort();
    return { dir, manager, paperBroker, ruleStore, tick, openSymbols, ticks };
}

describe('Automation panel default rules, driven by live ticks', () => {
    it('CE+PE ATM on NIFTY: saves, resolves the ATM pair from the Nifty 50 spot, enters on green, exits on red', async () => {
        const h = setup();
        try {
            await h.manager.init();
            await h.tick('Nifty 50', 24507, istMs('09:15'));
            const saved = await h.manager.saveRule({
                ...PANEL_DEFAULT_RULE,
                id: 'rule-both',
                strikeSelection: { enabled: true, underlying: 'NIFTY', expiry: '', optionType: 'BOTH', mode: 'ATM_OFFSET', moneyness: 'ATM', targetDelta: 0.5, strikePrice: 0 }
            });
            expect(saved.id).toBe('rule-both');
            expect((await h.ruleStore.list()).map((r) => r.id)).toEqual(['rule-both']);

            // Before start time: nothing trades.
            await h.tick('NIFTY15DEC2624500CE', 150, istMs('09:18', 1));
            await h.tick('NIFTY15DEC2624500CE', 155, istMs('09:18', 30));
            expect(h.openSymbols()).toEqual([]);

            // After start: a green forming candle on each leg enters that leg.
            await h.tick('NIFTY15DEC2624500CE', 150, istMs('09:21', 1));
            await h.tick('NIFTY15DEC2624500CE', 153, istMs('09:21', 10));
            await h.tick('NIFTY15DEC2624500PE', 140, istMs('09:21', 2));
            await h.tick('NIFTY15DEC2624500PE', 142, istMs('09:21', 12));
            expect(h.openSymbols()).toEqual(['NIFTY15DEC2624500CE', 'NIFTY15DEC2624500PE']);

            // Red forming candle on CE exits CE only.
            await h.tick('NIFTY15DEC2624500CE', 156, istMs('09:23', 1));
            await h.tick('NIFTY15DEC2624500CE', 151, istMs('09:23', 20));
            expect(h.openSymbols()).toEqual(['NIFTY15DEC2624500PE']);

            const status = h.manager.getStatus();
            expect(status.legContracts['rule-both'].CE.symbol).toBe('NIFTY15DEC2624500CE');
            expect(status.legContracts['rule-both'].PE.symbol).toBe('NIFTY15DEC2624500PE');
            expect(status.tradeLog.map((t) => `${t.symbol}:${t.reason}`)).toEqual([
                'NIFTY15DEC2624500CE:ENTRY',
                'NIFTY15DEC2624500PE:ENTRY',
                'NIFTY15DEC2624500CE:ALGO_EXIT_TRIGGER'
            ]);
        } finally {
            rmSync(h.dir, { recursive: true, force: true });
        }
    });

    it('single CE ATM: enters the ATM call on a green candle', async () => {
        const h = setup();
        try {
            await h.manager.init();
            await h.tick('Nifty 50', 24548, istMs('09:15'));
            await h.manager.saveRule({
                ...PANEL_DEFAULT_RULE,
                id: 'rule-ce',
                strikeSelection: { enabled: true, underlying: 'NIFTY', expiry: '', optionType: 'CE', mode: 'ATM_OFFSET', moneyness: 'ATM', targetDelta: 0.5, strikePrice: 0 }
            });
            await h.tick('NIFTY15DEC2624550CE', 120, istMs('09:30', 1));
            await h.tick('NIFTY15DEC2624550CE', 124, istMs('09:30', 9));
            expect(h.openSymbols()).toEqual(['NIFTY15DEC2624550CE']);
        } finally {
            rmSync(h.dir, { recursive: true, force: true });
        }
    });

    it('direct stock: enters on a green candle and survives a restart of the rule store', async () => {
        const h = setup();
        try {
            await h.manager.init();
            await h.manager.saveRule({
                ...PANEL_DEFAULT_RULE,
                id: 'rule-sbin',
                tradingsymbol: 'SBIN-EQ',
                symboltoken: '3045',
                strikeSelection: { enabled: false, underlying: 'NIFTY', expiry: '', optionType: 'BOTH', mode: 'ATM_OFFSET', moneyness: 'ATM', targetDelta: 0.5, strikePrice: 0 }
            });
            await h.tick('SBIN-EQ', 800, istMs('09:40', 1));
            await h.tick('SBIN-EQ', 803, istMs('09:40', 5));
            expect(h.openSymbols()).toEqual(['SBIN-EQ']);

            const reloaded = new AlgoRuleStore(h.ruleStore.filePath);
            expect((await reloaded.list()).map((r) => r.id)).toEqual(['rule-sbin']);
        } finally {
            rmSync(h.dir, { recursive: true, force: true });
        }
    });

    it('HTTP: the panel save / toggle / resolve requests succeed and a saved rule round-trips', async () => {
        const h = setup();
        try {
            await h.manager.init();
            await h.tick('Nifty 50', 24507, istMs('09:15'));
            const app = Fastify();
            app.setErrorHandler((e, r, reply) => reply.status(e.name === 'ZodError' ? 400 : 500).send({ error: e.message }));
            await registerApiRoutes(app, {
                signalManager: h.manager,
                algoRuleStore: h.ruleStore,
                instrumentService: { getBySymbol: () => null, search: () => [] },
                getLatestTicks: () => h.ticks,
                getLatestTick: (s) => h.ticks[s] || null,
                getWatchlist: () => [],
                getConnectionState: () => 'CONNECTED'
            });
            const strikeSelection = { enabled: true, underlying: 'NIFTY', expiry: '', optionType: 'BOTH', mode: 'ATM_OFFSET', moneyness: 'ATM', targetDelta: 0.5, strikePrice: 0 };

            const preview = await app.inject({ method: 'POST', url: '/api/algo/resolve-strike', payload: strikeSelection });
            expect(preview.statusCode, preview.body).toBe(200);
            expect(preview.json().contracts.CE.symbol).toBe('NIFTY15DEC2624500CE');
            expect(preview.json().contracts.PE.symbol).toBe('NIFTY15DEC2624500PE');

            const save = await app.inject({ method: 'POST', url: '/api/algo/rules', payload: { ...PANEL_DEFAULT_RULE, id: 'rule-http', accountId: null, strikeSelection } });
            expect(save.statusCode, save.body).toBe(200);

            const status = (await app.inject({ method: 'GET', url: '/api/algo/status' })).json();
            const stored = status.rules.find((r) => r.id === 'rule-http');
            expect(stored).toBeTruthy();

            // The panel posts the stored rule straight back when toggling it.
            const toggle = await app.inject({ method: 'POST', url: '/api/algo/rules', payload: { ...stored, enabled: !stored.enabled } });
            expect(toggle.statusCode, toggle.body).toBe(200);
            const master = await app.inject({ method: 'POST', url: '/api/algo/master', payload: { enabled: true } });
            expect(master.statusCode, master.body).toBe(200);
            await app.close();
        } finally {
            rmSync(h.dir, { recursive: true, force: true });
        }
    });

    it('places one order when several ticks of the same green candle are evaluated at once', async () => {
        const h = setup();
        try {
            await h.manager.init();
            await h.manager.saveRule({
                ...PANEL_DEFAULT_RULE,
                id: 'rule-race',
                tradingsymbol: 'SBIN-EQ',
                symboltoken: '3045',
                strikeSelection: { enabled: false, underlying: 'NIFTY', expiry: '', optionType: 'BOTH', mode: 'ATM_OFFSET', moneyness: 'ATM', targetDelta: 0.5, strikePrice: 0 }
            });
            h.ticks['SBIN-EQ'] = { tick: { ltp: 805 } };
            const t = Math.floor(istMs('10:05') / 1000);
            const event = (close) => h.manager.processCandleEvent({
                type: 'candle:tick', symbol: 'SBIN-EQ', interval: 'ONE_MINUTE', now: istMs('10:05', 10),
                candle: { time: t, open: 800, high: close, low: 800, close }
            });
            await Promise.all([event(803), event(804), event(805), event(805)]);
            expect(h.paperBroker.orders).toHaveLength(1);
            expect(h.openSymbols()).toEqual(['SBIN-EQ']);
        } finally {
            rmSync(h.dir, { recursive: true, force: true });
        }
    });
});

