/**
 * Full-day recorded-tick replay for Algo 2 – HA Hold (paper mode).
 * Demonstrates every phase transition (PRE_ARM -> HOLD -> NORMAL) and exit reason:
 *   Trade 1: PRE_ARM -> HA_PREARM_RED
 *   Trade 2: PRE_ARM -> HOLD -> NORMAL -> HA_HOLD_COST_RED
 *   Trade 3: PRE_ARM -> HOLD -> NORMAL (stays NORMAL above armLevel) -> HA_HOLD_RED_AFTER_COST
 *   Trade 4: PRE_ARM -> HOLD -> NORMAL -> HA_POSTCOST_SL
 *   Trade 5: PRE_ARM -> HOLD -> SQUARE_OFF_TIME
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HaHoldRuleStore } from '../src/accounts/haHoldRuleStore.js';
import { HaHoldManager } from '../src/accounts/haHoldManager.js';
import { MultiAccountManager } from '../src/accounts/multiAccountManager.js';
import { PaperBroker } from '../src/broker/paperBroker.js';
import { BrokerRouter } from '../src/broker/brokerAdapter.js';
import { RiskManagementService } from '../src/services/riskManagementService.js';
import { InstrumentMasterService } from '../src/services/instrumentMasterService.js';
import { CandleAggregator } from '../src/stream/candleAggregator.js';
import { AutomationPipeline } from '../src/automation/automationPipeline.js';
import { cloneDefaultIndicatorSettings } from '../../shared/indicators/defaults.js';

function istMs(hhmm, sec = 0) {
    const [hh, mm] = hhmm.split(':').map(Number);
    const utcMinutes = hh * 60 + mm - 330;
    return Date.UTC(2026, 11, 18, 0, 0, 0) + utcMinutes * 60_000 + sec * 1_000;
}

const dir = mkdtempSync(path.join(os.tmpdir(), 'hh-day-replay-'));
try {
    const sym = 'NIFTY26DEC24500CE';
    const master = new InstrumentMasterService();
    master.symbols = [
        { symbol: sym, token: '81001', name: 'NIFTY', expiry: '26DEC2026', strike: 24500, lotSize: 75, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' }
    ];
    master.indexSymbols();

    const latestTicks = {};
    const paperBroker = new PaperBroker(1_000_000);
    const primaryRouter = new BrokerRouter({ paperBroker });
    const settingsStore = { getSettings: () => ({ settings: { ...cloneDefaultIndicatorSettings(), risk: {} } }) };
    const riskService = new RiskManagementService({
        brokerRouter: primaryRouter,
        settingsStore,
        instrumentService: master,
        getLiveLtp: (s) => Number(latestTicks[s]?.tick?.ltp || 0)
    });
    riskService.stateFile = path.join(dir, 'risk.json');

    const accountManager = new MultiAccountManager({ store: { load: async () => [], save: async () => {} } });
    const aggregator = new CandleAggregator(path.join(dir, 'candles'));
    aggregator.persistLiveCandle = async () => {};
    const ruleStore = new HaHoldRuleStore(path.join(dir, 'rules.json'));
    const haHold = new HaHoldManager({
        accountManager,
        primaryRouter,
        instrumentService: master,
        getLatestTicks: () => latestTicks,
        riskService,
        ruleStore,
        indicatorStore: settingsStore,
        candleAggregator: aggregator,
        stateFile: path.join(dir, 'ha-hold-state.json')
    });

    const timeline = [];
    haHold.on('haHold:decision', (d) => timeline.push(d));

    const pipeline = new AutomationPipeline({
        candleAggregator: aggregator,
        signalManager: null,
        extraManagers: [haHold],
        riskService,
        onTick: (ref, tick, receivedAt) => {
            latestTicks[ref.symbol] = { tick, updatedAt: receivedAt, stale: false };
            paperBroker.updateLtp?.(ref.symbol, Number(tick.ltp || 0));
        }
    }).start();

    await haHold.init();
    await haHold.saveRule({
        id: 'hh-day',
        enabled: true,
        lots: 1,
        tradingsymbol: sym,
        symboltoken: '81001',
        exchange: 'NFO',
        schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' },
        entryTrigger: { mode: 'HA_GREEN_TICK', tickBufferPoints: 0 },
        haHold: {
            costBufferPts: 1.0,
            armPts: 5.0,
            preArmExit: 'HA_RED_TICK',
            postCostExit: 'HA_RED_TICK',
            postCostSLPts: 10.0,
            holdDisplayMode: 'REAL_WITH_SHADING'
        }
    });

    aggregator.seedFromHistory(sym, 'ONE_MINUTE', [
        { time: Math.floor(istMs('09:19') / 1000), open: 100, high: 100, low: 100, close: 100 }
    ]);

    const tick = async (hhmm, sec, ltp) => {
        const ts = istMs(hhmm, sec);
        pipeline.ingestTick(master.getBySymbol(sym), { ltp, exchangeTimestamp: ts }, ts);
        await pipeline.idle();
        await new Promise((r) => setImmediate(r));
        await pipeline.idle();
    };

    // Trade 1: Enter 102 -> falls before arm -> HA_PREARM_RED
    await tick('09:21', 2, 100);
    await tick('09:21', 10, 102);
    await tick('09:22', 10, 99);

    // Trade 2: Enter 102 -> arms at 116 (HOLD) -> red at 103.5 ignored -> hits costLevel 103 while red -> HA_HOLD_COST_RED
    await tick('09:30', 2, 102);
    await tick('09:30', 25, 116);
    await tick('09:31', 10, 103.5);
    await tick('09:32', 10, 103);

    // Trade 3: Enter 109 -> arms at 118 (HOLD) -> dips to 110 while HA still green (NORMAL) -> rallies to 120 (stays NORMAL) -> next red exits HA_HOLD_RED_AFTER_COST
    await tick('10:00', 2, 109);
    await tick('10:00', 25, 118);
    await tick('10:00', 40, 110);
    await tick('10:00', 50, 120);
    await tick('10:01', 15, 104);

    // Trade 4: Enter 115 -> arms at 125 (HOLD) -> dips to 116 while green (NORMAL) -> crashes to 105 -> HA_POSTCOST_SL
    await tick('11:00', 2, 115);
    await tick('11:00', 20, 125);
    await tick('11:00', 30, 116);
    await tick('11:00', 45, 105);

    // Trade 5: Enter 112 -> arms at 120 (HOLD) -> held through red -> 15:15 SQUARE_OFF_TIME
    await tick('14:00', 2, 112);
    await tick('14:00', 25, 120);
    await tick('14:30', 15, 115);
    await haHold.refreshScheduleStates(new Date(istMs('15:15', 0)));

    pipeline.stop();
    console.log('\n=== HA HOLD RECORDED-DAY REPLAY (2026-12-18, PAPER MODE) ===');
    for (const d of timeline) {
        const haStr = d.ha ? `HA[${d.ha.open}/${d.ha.high}/${d.ha.low}/${d.ha.close} ${d.ha.color}]` : 'HA[-]';
        console.log(`${d.istTime} IST | ${d.decision.padEnd(16)} | phase=${String(d.phase).padEnd(7)} | ltp=${String(d.ltp).padEnd(6)} | cost=${d.costPrice ?? '-'} costLvl=${d.costLevel ?? '-'} arm=${d.armLevel ?? '-'} | ${haStr} | reason=${d.reason}`);
    }
    const summary = await paperBroker.getAccountSummary();
    console.log(`\nTotal Orders: ${paperBroker.orders.length} | Day P&L: ₹${Number(summary?.data?.dayPnl || 0).toFixed(2)}`);
} finally {
    await new Promise((r) => setTimeout(r, 150));
    rmSync(dir, { recursive: true, force: true });
}
