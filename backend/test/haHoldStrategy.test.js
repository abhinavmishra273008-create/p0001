import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HaHoldRuleStore, validateHaHoldRule } from '../src/accounts/haHoldRuleStore.js';
import { HaHoldManager, HA_HOLD_PHASES, HA_HOLD_EXIT_REASONS, computeHaHoldDisplayColor } from '../src/accounts/haHoldManager.js';
import { CentralSignalManager } from '../src/accounts/signalManager.js';
import { AlgoRuleStore } from '../src/accounts/algoRuleStore.js';
import { MultiAccountManager } from '../src/accounts/multiAccountManager.js';
import { PaperBroker } from '../src/broker/paperBroker.js';
import { BrokerRouter } from '../src/broker/brokerAdapter.js';
import { RiskManagementService } from '../src/services/riskManagementService.js';
import { BrokerReconciliationService } from '../src/services/brokerReconciliationService.js';
import { InstrumentMasterService } from '../src/services/instrumentMasterService.js';
import { CandleAggregator } from '../src/stream/candleAggregator.js';
import { AutomationPipeline } from '../src/automation/automationPipeline.js';
import { cloneDefaultIndicatorSettings } from '../../shared/indicators/defaults.js';

function istMs(hhmm, sec = 0, day = 18) {
    const [hh, mm] = hhmm.split(':').map(Number);
    const utcMinutes = hh * 60 + mm - 330;
    const base = Date.UTC(2026, 11, day, 0, 0, 0);
    return base + utcMinutes * 60_000 + sec * 1_000;
}

function createReplayRig({
    dir,
    symbols = [
        { symbol: 'NIFTY26DEC24500CE', token: '81001', name: 'NIFTY', expiry: '26DEC2026', strike: 24500, lotSize: 75, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' },
        { symbol: 'NIFTY26DEC24500PE', token: '81002', name: 'NIFTY', expiry: '26DEC2026', strike: 24500, lotSize: 75, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' },
        { symbol: 'Nifty 50', token: '99926000', name: 'NIFTY', expiry: '', strike: null, lotSize: 1, instrumentType: 'AMXIDX', exchangeType: 1, exchange: 'NSE' }
    ],
    globalRisk = {},
    haHoldSettings = {}
}) {
    const master = new InstrumentMasterService();
    master.symbols = symbols;
    master.indexSymbols();

    const latestTicks = {};
    const paperBroker = new PaperBroker(1_000_000);
    const primaryRouter = new BrokerRouter({ paperBroker });
    const mergedSettings = { ...cloneDefaultIndicatorSettings(), risk: { ...globalRisk } };
    const settingsStore = { getSettings: () => ({ settings: mergedSettings }) };

    const riskService = new RiskManagementService({
        brokerRouter: primaryRouter,
        settingsStore,
        instrumentService: master,
        getLiveLtp: (sym) => Number(latestTicks[sym]?.tick?.ltp || 0)
    });
    riskService.stateFile = path.join(dir, 'risk-state.json');

    const accountManager = new MultiAccountManager({ store: { load: async () => [], save: async () => {} } });
    const aggregator = new CandleAggregator(path.join(dir, 'candles'));
    aggregator.persistLiveCandle = async () => {};

    const algo1Store = new AlgoRuleStore(path.join(dir, 'algo1-rules.json'));
    const haHoldStore = new HaHoldRuleStore(path.join(dir, 'ha-hold-rules.json'), {
        defaultRiskProvider: () => globalRisk
    });

    const algo1 = new CentralSignalManager({
        accountManager,
        primaryRouter,
        instrumentService: master,
        getLatestTicks: () => latestTicks,
        riskService,
        ruleStore: algo1Store,
        indicatorStore: settingsStore,
        candleAggregator: aggregator,
        strategyId: 'algo1',
        allowSameContractAcrossStrategies: () => haHoldStore.getSettings().allowSameContractAcrossStrategies
    });

    const haHold = new HaHoldManager({
        accountManager,
        primaryRouter,
        instrumentService: master,
        getLatestTicks: () => latestTicks,
        riskService,
        ruleStore: haHoldStore,
        indicatorStore: settingsStore,
        candleAggregator: aggregator,
        stateFile: path.join(dir, 'ha-hold-state.json')
    });

    const pipeline = new AutomationPipeline({
        candleAggregator: aggregator,
        signalManager: algo1,
        extraManagers: [haHold],
        riskService,
        onTick: (ref, tick, receivedAt) => {
            latestTicks[ref.symbol] = { tick, updatedAt: receivedAt, stale: false };
            paperBroker.updateLtp?.(ref.symbol, Number(tick.ltp || 0));
        }
    }).start();

    const decisions = [];
    haHold.on('haHold:decision', (d) => decisions.push(d));

    const feedTick = async (symbol, ltp, tsMs) => {
        const ref = master.getBySymbol(symbol);
        pipeline.ingestTick(ref, { ltp, exchangeTimestamp: tsMs }, tsMs);
        await pipeline.idle();
        await new Promise((r) => setImmediate(r));
        await pipeline.idle();
    };

    const seedBars = (symbol, bars) => {
        aggregator.seedFromHistory(symbol, 'ONE_MINUTE', bars);
    };

    const init = async () => {
        await algo1.init();
        await haHold.init();
        if (Object.keys(haHoldSettings).length > 0) {
            await haHold.saveSettings(haHoldSettings);
        }
    };

    const cleanup = () => {
        pipeline.stop();
        algo1.stopScheduleClock();
        haHold.stopScheduleClock();
    };

    return {
        master, latestTicks, paperBroker, primaryRouter, riskService,
        accountManager, aggregator, algo1Store, haHoldStore, algo1, haHold,
        pipeline, decisions, feedTick, seedBars, init, cleanup
    };
}

function makeBaseRule(overrides = {}) {
    return {
        id: 'hh-1',
        enabled: true,
        lots: 1,
        tradingsymbol: 'NIFTY26DEC24500CE',
        symboltoken: '81001',
        exchange: 'NFO',
        signalSource: 'CONTRACT',
        allowSameCandleReentry: false,
        reentryDelaySec: 0,
        schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' },
        entryTrigger: { mode: 'HA_GREEN_TICK', tickBufferPoints: 0 },
        haHold: {
            costBufferPts: 1.0,
            armPts: 5.0,
            preArmExit: 'HA_RED_TICK',
            postCostExit: 'HA_RED_TICK',
            postCostSLPts: 10.0,
            holdDisplayMode: 'REAL_WITH_SHADING'
        },
        ...overrides
    };
}

describe('Algo 2 – HA Hold Strategy (Replay Harness, Paper Mode)', () => {
    it('validates armPts > costBufferPts and rejects invalid config', () => {
        const errs = validateHaHoldRule({ haHold: { costBufferPts: 5, armPts: 5 } });
        expect(errs.some((e) => /armPts/i.test(e))).toBe(true);
        const liveErrs = validateHaHoldRule({ haHold: { costBufferPts: 1, armPts: 5, postCostSLPts: 0 } }, { liveTradingEnabled: true });
        expect(liveErrs.some((e) => /postCostSLPts/i.test(e))).toBe(true);
    });

    it('enters on first green HA tick and exits on HA red / SL if price falls before arming (never arms)', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'hh-prearm-'));
        const rig = createReplayRig({
            dir,
            haHoldSettings: { risk: { sl_enabled: true, sl_points: 4 } }
        });
        try {
            await rig.init();
            await rig.haHold.saveRule(makeBaseRule());
            const sym = 'NIFTY26DEC24500CE';

            // Seed one prior bar so HA open starts at 100
            rig.seedBars(sym, [{ time: Math.floor(istMs('09:20') / 1000), open: 100, high: 100, low: 100, close: 100 }]);

            // 09:21: first tick 100 (neutral), second tick 102 -> HA green -> ENTRY at 102
            await rig.feedTick(sym, 100, istMs('09:21', 1));
            expect(rig.paperBroker.orders).toHaveLength(0);
            await rig.feedTick(sym, 102, istMs('09:21', 5));
            expect(rig.paperBroker.orders).toHaveLength(1);
            expect(rig.haHold.activeEntries.get('hh-1')?.phase).toBe(HA_HOLD_PHASES.PRE_ARM);
            expect(rig.haHold.activeEntries.get('hh-1')?.costPrice).toBe(102);

            // Next minute 09:22: price drops to 99 -> HA turns red -> exits with HA_PREARM_RED (never armed)
            await rig.feedTick(sym, 99, istMs('09:22', 2));
            expect(rig.haHold.activeEntries.has('hh-1')).toBe(false);
            const exitTrade = rig.haHold.tradeLog.find((t) => t.side === 'SELL');
            expect(exitTrade?.reason).toBe(HA_HOLD_EXIT_REASONS.PREARM_RED);

            // Second trade: re-enters at 09:23 on green HA (105), then falls >= 4 pts SL before arming -> SL_HIT
            await rig.haHold.saveRule(makeBaseRule({
                haHold: { costBufferPts: 1, armPts: 5, preArmExit: 'HA_RED_CLOSE', postCostExit: 'HA_RED_TICK', postCostSLPts: 10, holdDisplayMode: 'REAL_WITH_SHADING' }
            }));
            await rig.feedTick(sym, 105, istMs('09:23', 2));
            expect(rig.haHold.activeEntries.get('hh-1')?.phase).toBe(HA_HOLD_PHASES.PRE_ARM);
            const cost2 = rig.haHold.activeEntries.get('hh-1').costPrice;
            await rig.feedTick(sym, cost2 - 4.5, istMs('09:23', 10));
            expect(rig.haHold.activeEntries.has('hh-1')).toBe(false);
            expect(rig.haHold.tradeLog.at(-1)?.reason).toBe(HA_HOLD_EXIT_REASONS.SL_HIT);
        } finally {
            rig.cleanup();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('arms into HOLD at armLevel, ignores red HA candles in HOLD, and exits same tick on costLevel while HA is red (even with PAINT_GREEN)', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'hh-hold-red-'));
        const rig = createReplayRig({ dir });
        try {
            await rig.init();
            // Enable PAINT_GREEN to ALSO prove painted colors NEVER reach signal/exit logic!
            await rig.haHold.saveRule(makeBaseRule({
                haHold: {
                    costBufferPts: 1.0,
                    armPts: 5.0,
                    preArmExit: 'HA_RED_TICK',
                    postCostExit: 'HA_RED_TICK',
                    postCostSLPts: 10.0,
                    holdDisplayMode: 'PAINT_GREEN'
                }
            }));
            const sym = 'NIFTY26DEC24500CE';
            rig.seedBars(sym, [{ time: Math.floor(istMs('09:20') / 1000), open: 100, high: 100, low: 100, close: 100 }]);

            // Enter at 102 -> costLevel = 103, armLevel = 107
            await rig.feedTick(sym, 100, istMs('09:21', 1));
            await rig.feedTick(sym, 102, istMs('09:21', 5));
            expect(rig.haHold.activeEntries.get('hh-1')?.phase).toBe(HA_HOLD_PHASES.PRE_ARM);

            // Price reaches 116 (>= 107) -> arms into PHASE B (HOLD); 09:21 HA close = 108 -> next bar HA open = 104
            await rig.feedTick(sym, 116, istMs('09:21', 20));
            expect(rig.haHold.activeEntries.get('hh-1')?.phase).toBe(HA_HOLD_PHASES.HOLD);

            // Verify display color in HOLD with PAINT_GREEN is 'green' even when true HA is 'red'
            expect(computeHaHoldDisplayColor('red', HA_HOLD_PHASES.HOLD, 'PAINT_GREEN')).toBe('green');

            // 09:22: Price drops to 103.5 (HA close = 103.5 < HA open = 104 -> TRUE HA RED, still above costLevel 103) -> MUST NOT EXIT in HOLD!
            await rig.feedTick(sym, 103.5, istMs('09:22', 10));
            expect(rig.haHold.activeEntries.get('hh-1')?.phase).toBe(HA_HOLD_PHASES.HOLD);
            expect(rig.paperBroker.orders).toHaveLength(1);

            // 09:23: Price drops to 103 (<= costLevel, TRUE HA RED: 103 < 103.75) -> transitions to NORMAL and exits SAME TICK!
            await rig.feedTick(sym, 103, istMs('09:23', 5));
            expect(rig.haHold.activeEntries.has('hh-1')).toBe(false);
            const exit = rig.haHold.tradeLog.at(-1);
            expect(exit?.reason).toBe(HA_HOLD_EXIT_REASONS.HOLD_COST_RED);
            expect(exit?.price).toBe(103);

            // Confirm decision log recorded true HA color = 'red' (not painted 'green')
            const exitDecision = rig.decisions.find((d) => d.decision === 'EXIT' && d.reason === HA_HOLD_EXIT_REASONS.HOLD_COST_RED);
            expect(exitDecision?.ha?.color).toBe('red');
        } finally {
            rig.cleanup();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('in HOLD when costLevel is hit while HA is green -> holds in NORMAL, never returns to HOLD above armLevel, exits on next HA red', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'hh-hold-green-'));
        const rig = createReplayRig({ dir });
        try {
            await rig.init();
            await rig.haHold.saveRule(makeBaseRule());
            const sym = 'NIFTY26DEC24500CE';
            rig.seedBars(sym, [{ time: Math.floor(istMs('09:20') / 1000), open: 100, high: 100, low: 100, close: 100 }]);

            // Entry at 102 -> costLevel = 103, armLevel = 107
            await rig.feedTick(sym, 100, istMs('09:21', 1));
            await rig.feedTick(sym, 102, istMs('09:21', 5));
            // Rally to 108 -> HOLD
            await rig.feedTick(sym, 108, istMs('09:21', 15));
            expect(rig.haHold.activeEntries.get('hh-1')?.phase).toBe(HA_HOLD_PHASES.HOLD);

            // Same minute 09:21: dip to 103 (costLevel) while HA is STILL GREEN (O=100, H=108, L=100, C=103 -> HA close=102.75 > HA open=100)
            await rig.feedTick(sym, 103, istMs('09:21', 30));
            // Transitions to PHASE C (NORMAL) and KEEPS HOLDING because true HA is green!
            expect(rig.haHold.activeEntries.get('hh-1')?.phase).toBe(HA_HOLD_PHASES.NORMAL);
            expect(rig.paperBroker.orders).toHaveLength(1);

            // Price rallies BACK above armLevel (112 >= 107) -> PHASE C is PERMANENT, must NEVER return to HOLD!
            await rig.feedTick(sym, 112, istMs('09:21', 45));
            expect(rig.haHold.activeEntries.get('hh-1')?.phase).toBe(HA_HOLD_PHASES.NORMAL);

            // Next minute 09:22: HA turns red -> exits immediately with HA_HOLD_RED_AFTER_COST
            await rig.feedTick(sym, 98, istMs('09:22', 10));
            expect(rig.haHold.activeEntries.has('hh-1')).toBe(false);
            expect(rig.haHold.tradeLog.at(-1)?.reason).toBe(HA_HOLD_EXIT_REASONS.RED_AFTER_COST);
        } finally {
            rig.cleanup();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('fires PHASE C hard safety stop (HA_POSTCOST_SL) even if postCostExit is close-only', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'hh-hard-sl-'));
        const rig = createReplayRig({ dir });
        try {
            await rig.init();
            await rig.haHold.saveRule(makeBaseRule({
                haHold: { costBufferPts: 1, armPts: 5, preArmExit: 'HA_RED_CLOSE', postCostExit: 'HA_RED_CLOSE', postCostSLPts: 10, holdDisplayMode: 'REAL_WITH_SHADING' }
            }));
            const sym = 'NIFTY26DEC24500CE';
            rig.seedBars(sym, [{ time: Math.floor(istMs('09:20') / 1000), open: 100, high: 100, low: 100, close: 100 }]);

            await rig.feedTick(sym, 100, istMs('09:21', 1));
            await rig.feedTick(sym, 102, istMs('09:21', 5)); // cost=102, arm=107, costLevel=103, hardSL=92
            await rig.feedTick(sym, 108, istMs('09:21', 15)); // HOLD
            await rig.feedTick(sym, 103, istMs('09:21', 25)); // NORMAL (HA still green)
            expect(rig.haHold.activeEntries.get('hh-1')?.phase).toBe(HA_HOLD_PHASES.NORMAL);

            // Crash to 92 (<= 102 - 10) mid-candle -> hard stop fires immediately!
            await rig.feedTick(sym, 92, istMs('09:21', 40));
            expect(rig.haHold.activeEntries.has('hh-1')).toBe(false);
            expect(rig.haHold.tradeLog.at(-1)?.reason).toBe(HA_HOLD_EXIT_REASONS.POSTCOST_SL);
        } finally {
            rig.cleanup();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('supports square-off, day-P&L universal exit, and Exit-all in every phase (PRE_ARM, HOLD, NORMAL)', async () => {
        // 1) Square-off in HOLD
        const dir1 = mkdtempSync(path.join(os.tmpdir(), 'hh-sqoff-'));
        const rig1 = createReplayRig({ dir: dir1 });
        try {
            await rig1.init();
            await rig1.haHold.saveRule(makeBaseRule({ schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' } }));
            const sym = 'NIFTY26DEC24500CE';
            rig1.seedBars(sym, [{ time: Math.floor(istMs('09:20') / 1000), open: 100, high: 100, low: 100, close: 100 }]);
            await rig1.feedTick(sym, 100, istMs('09:21', 1));
            await rig1.feedTick(sym, 102, istMs('09:21', 5));
            await rig1.feedTick(sym, 108, istMs('09:21', 15));
            expect(rig1.haHold.activeEntries.get('hh-1')?.phase).toBe(HA_HOLD_PHASES.HOLD);
            await rig1.haHold.refreshScheduleStates(new Date(istMs('15:15', 0)));
            expect(rig1.haHold.activeEntries.has('hh-1')).toBe(false);
            expect(rig1.haHold.tradeLog.at(-1)?.reason).toBe(HA_HOLD_EXIT_REASONS.SQUARE_OFF_TIME);
        } finally {
            rig1.cleanup();
            rmSync(dir1, { recursive: true, force: true });
        }

        // 2) Exit-All in PRE_ARM
        const dir2 = mkdtempSync(path.join(os.tmpdir(), 'hh-exitall-'));
        const rig2 = createReplayRig({ dir: dir2 });
        try {
            await rig2.init();
            await rig2.haHold.saveRule(makeBaseRule());
            const sym = 'NIFTY26DEC24500CE';
            rig2.seedBars(sym, [{ time: Math.floor(istMs('09:20') / 1000), open: 100, high: 100, low: 100, close: 100 }]);
            await rig2.feedTick(sym, 100, istMs('09:21', 1));
            await rig2.feedTick(sym, 102, istMs('09:21', 5));
            expect(rig2.haHold.activeEntries.get('hh-1')?.phase).toBe(HA_HOLD_PHASES.PRE_ARM);
            await rig2.riskService.exitAll('MANUAL_RISK_EXIT');
            await new Promise((r) => setTimeout(r, 10));
            expect(rig2.haHold.activeEntries.has('hh-1')).toBe(false);
            expect(rig2.haHold.tradeLog.at(-1)?.reason).toBe('MANUAL_RISK_EXIT');
        } finally {
            rig2.cleanup();
            rmSync(dir2, { recursive: true, force: true });
        }

        // 3) Day-P&L Universal Exit in HOLD halts BOTH algo1 and haHold
        const dir3 = mkdtempSync(path.join(os.tmpdir(), 'hh-ue-'));
        const rig3 = createReplayRig({
            dir: dir3,
            globalRisk: { ue_enabled: true, ue_max_loss: 5000, ue_max_profit: 400, ue_profit_mode: 'AMOUNT' }
        });
        try {
            await rig3.init();
            await rig3.haHold.saveRule(makeBaseRule());
            const sym = 'NIFTY26DEC24500CE';
            rig3.seedBars(sym, [{ time: Math.floor(istMs('09:20') / 1000), open: 100, high: 100, low: 100, close: 100 }]);
            await rig3.feedTick(sym, 100, istMs('09:21', 1));
            await rig3.feedTick(sym, 102, istMs('09:21', 5)); // 75 qty @ 102
            // Price jumps +6 pts -> +450 profit >= ue_max_profit 400 -> UNIVERSAL_EXIT halts BOTH!
            rig3.riskService.lastUniversalCheck = 0;
            await rig3.feedTick(sym, 108, istMs('09:21', 15));
            await new Promise((r) => setTimeout(r, 15));
            expect(rig3.riskService.halted).toBe(true);
            expect(rig3.haHold.activeEntries.has('hh-1')).toBe(false);
            expect(rig3.haHold.tradeLog.at(-1)?.reason).toBe('UNIVERSAL_EXIT');
        } finally {
            rig3.cleanup();
            rmSync(dir3, { recursive: true, force: true });
        }
    });

    it('restores phase (HOLD) and levels (costPrice, costLevel, armLevel) after restart mid-HOLD', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'hh-restart-'));
        const rig = createReplayRig({ dir });
        try {
            await rig.init();
            await rig.haHold.saveRule(makeBaseRule());
            const sym = 'NIFTY26DEC24500CE';
            rig.seedBars(sym, [{ time: Math.floor(istMs('09:20') / 1000), open: 100, high: 100, low: 100, close: 100 }]);
            await rig.feedTick(sym, 100, istMs('09:21', 1));
            await rig.feedTick(sym, 102, istMs('09:21', 5));
            await rig.feedTick(sym, 108, istMs('09:21', 15));
            await rig.haHold.stateWriteQueue;

            expect(rig.haHold.activeEntries.get('hh-1')?.phase).toBe(HA_HOLD_PHASES.HOLD);
            const savedDayKey = rig.haHold.dayKey;

            // Create a brand new HaHoldManager pointing at the same persisted state file
            const restarted = new HaHoldManager({
                accountManager: rig.accountManager,
                primaryRouter: rig.primaryRouter,
                instrumentService: rig.master,
                getLatestTicks: () => rig.latestTicks,
                riskService: rig.riskService,
                ruleStore: new HaHoldRuleStore(path.join(dir, 'ha-hold-rules.json')),
                candleAggregator: rig.aggregator,
                stateFile: path.join(dir, 'ha-hold-state.json')
            });
            restarted.dayKey = savedDayKey;
            await restarted.init();

            const restored = restarted.activeEntries.get('hh-1');
            expect(restored?.phase).toBe(HA_HOLD_PHASES.HOLD);
            expect(restored?.costPrice).toBe(102);
            expect(restored?.costLevel).toBe(103);
            expect(restored?.armLevel).toBe(107);
            expect(restored?.fillConfirmed).toBe(true);
            expect(restarted.ruleStates.get('hh-1')).toBe('IN_POSITION');
        } finally {
            rig.cleanup();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('blocks second strategy on the same contract by default; allows independent per-strategy exit qty & reconciliation split when enabled', async () => {
        // Part A: default allowSameContractAcrossStrategies = false -> second strategy BLOCKED
        const dir1 = mkdtempSync(path.join(os.tmpdir(), 'hh-own-block-'));
        const rig1 = createReplayRig({ dir: dir1 });
        try {
            await rig1.init();
            const sym = 'NIFTY26DEC24500CE';
            rig1.seedBars(sym, [{ time: Math.floor(istMs('09:20') / 1000), open: 100, high: 100, low: 100, close: 100 }]);

            await rig1.algo1.saveRule({
                id: 'a1',
                enabled: true,
                lots: 1,
                tradingsymbol: sym,
                symboltoken: '81001',
                exchange: 'NFO',
                chartType: 'heikin',
                entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0 },
                exitTrigger: { mode: 'CANDLE_RED_TICK_START', tickBufferPoints: 0 },
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
            });
            await rig1.haHold.saveRule(makeBaseRule());

            await rig1.feedTick(sym, 100, istMs('09:21', 1));
            await rig1.feedTick(sym, 102, istMs('09:21', 5));

            // Algo 1 entered first (75 qty); HA Hold was BLOCKED!
            expect(rig1.algo1.activeEntries.has('a1')).toBe(true);
            expect(rig1.haHold.activeEntries.has('hh-1')).toBe(false);
            expect(rig1.paperBroker.orders).toHaveLength(1);
            expect(rig1.decisions.some((d) => d.decision === 'ENTRY_BLOCKED' && d.reason.includes('OTHER_STRATEGY_HOLDS_CONTRACT'))).toBe(true);
        } finally {
            rig1.cleanup();
            rmSync(dir1, { recursive: true, force: true });
        }

        // Part B: allowSameContractAcrossStrategies = true -> both hold own qty, each exits ONLY its own qty, reconciliation splits cleanly
        const dir2 = mkdtempSync(path.join(os.tmpdir(), 'hh-own-allow-'));
        const rig2 = createReplayRig({
            dir: dir2,
            haHoldSettings: { allowSameContractAcrossStrategies: true }
        });
        try {
            await rig2.init();
            const sym = 'NIFTY26DEC24500CE';
            rig2.seedBars(sym, [{ time: Math.floor(istMs('09:20') / 1000), open: 100, high: 100, low: 100, close: 100 }]);

            await rig2.algo1.saveRule({
                id: 'a1',
                enabled: true,
                lots: 1, // 75 qty
                tradingsymbol: sym,
                symboltoken: '81001',
                exchange: 'NFO',
                chartType: 'heikin',
                entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0 },
                exitTrigger: { mode: 'CANDLE_RED_TICK_START', tickBufferPoints: 0 },
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
            });
            await rig2.haHold.saveRule(makeBaseRule({ lots: 2 })); // 150 qty

            await rig2.feedTick(sym, 100, istMs('09:21', 1));
            await rig2.feedTick(sym, 102, istMs('09:21', 5));

            expect(rig2.algo1.activeEntries.get('a1')?.quantity).toBe(75);
            expect(rig2.haHold.activeEntries.get('hh-1')?.quantity).toBe(150);
            expect(rig2.riskService.getStrategyQuantity(sym, 'algo1')).toBe(75);
            expect(rig2.riskService.getStrategyQuantity(sym, 'haHold')).toBe(150);

            // Broker reconciliation preserves strategy split (75 + 150 = 225)
            const reconciler = new BrokerReconciliationService({
                brokerRouter: rig2.primaryRouter,
                riskService: rig2.riskService
            });
            await reconciler.reconcile();
            expect(rig2.riskService.getStrategyQuantity(sym, 'algo1')).toBe(75);
            expect(rig2.riskService.getStrategyQuantity(sym, 'haHold')).toBe(150);

            // Rally to 116 -> haHold arms into HOLD (09:21 HA close=108, next HA open=104); then 09:22 red HA at 103.5 -> algo1 exits ONLY 75 qty, haHold keeps its 150 qty!
            await rig2.feedTick(sym, 116, istMs('09:21', 20));
            expect(rig2.haHold.activeEntries.get('hh-1')?.phase).toBe(HA_HOLD_PHASES.HOLD);
            await rig2.feedTick(sym, 103.5, istMs('09:22', 10));

            expect(rig2.algo1.activeEntries.has('a1')).toBe(false);
            expect(rig2.haHold.activeEntries.get('hh-1')?.quantity).toBe(150);
            const algo1Sell = rig2.paperBroker.orders.find((o) => o.transactiontype === 'SELL' && o.strategyId === 'algo1');
            expect(algo1Sell?.quantity).toBe(75);
            expect(rig2.riskService.getStrategyQuantity(sym, 'haHold')).toBe(150);
            expect(rig2.riskService.getStrategyQuantity(sym, 'algo1')).toBe(0);
        } finally {
            rig2.cleanup();
            rmSync(dir2, { recursive: true, force: true });
        }
    });

    it('mirrors PE on SPOT source (index HA red = PE entry, index HA green = PE exit) while PE levels use PE premium', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'hh-spot-pe-'));
        const rig = createReplayRig({ dir });
        try {
            await rig.init();
            const spot = 'Nifty 50';
            const pe = 'NIFTY26DEC24500PE';
            rig.seedBars(spot, [{ time: Math.floor(istMs('09:20') / 1000), open: 24500, high: 24500, low: 24500, close: 24500 }]);
            await rig.feedTick(pe, 120, istMs('09:20', 50));

            await rig.haHold.saveRule(makeBaseRule({
                id: 'spot-pe',
                tradingsymbol: '',
                symboltoken: '',
                signalSource: 'SPOT',
                strikeSelection: {
                    enabled: true,
                    underlying: 'NIFTY',
                    expiry: '26DEC2026',
                    optionType: 'PE',
                    mode: 'EXACT_STRIKE',
                    strikePrice: 24500
                }
            }));

            // Index drops (red HA on Spot) -> PE enters at PE premium (120), NOT index price!
            await rig.feedTick(spot, 24480, istMs('09:21', 5));
            const entry = rig.haHold.activeEntries.get('spot-pe');
            expect(entry?.symbol).toBe(pe);
            expect(entry?.costPrice).toBe(120);
            expect(entry?.costLevel).toBe(121);
            expect(entry?.armLevel).toBe(125);
            expect(entry?.phase).toBe(HA_HOLD_PHASES.PRE_ARM);

            // PE premium rallies to 126 (>= armLevel 125) -> PE arms into HOLD!
            await rig.feedTick(pe, 126, istMs('09:21', 20));
            expect(rig.haHold.activeEntries.get('spot-pe')?.phase).toBe(HA_HOLD_PHASES.HOLD);

            // 09:22: Index bounces (green HA on Spot = bearish for PE), PE premium at 123 (above costLevel 121) -> IGNORED in HOLD!
            await rig.feedTick(pe, 123, istMs('09:22', 5));
            await rig.feedTick(spot, 24520, istMs('09:22', 10));
            expect(rig.haHold.activeEntries.get('spot-pe')?.phase).toBe(HA_HOLD_PHASES.HOLD);

            // PE premium falls to 121 (<= costLevel) while Spot HA is green (exit direction for PE!) -> exits same tick with HA_HOLD_COST_RED
            await rig.feedTick(pe, 121, istMs('09:22', 20));
            expect(rig.haHold.activeEntries.has('spot-pe')).toBe(false);
            expect(rig.haHold.tradeLog.at(-1)?.reason).toBe(HA_HOLD_EXIT_REASONS.HOLD_COST_RED);
            expect(rig.haHold.tradeLog.at(-1)?.price).toBe(121);
        } finally {
            rig.cleanup();
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('HA Hold live fill price', () => {
    it('moves the open trade\'s cost levels and its BUY trade-log row to the broker fill price', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'hh-fill-'));
        const manager = new HaHoldManager({ stateFile: path.join(dir, 'ha-hold-state.json') });
        try {
            const sym = 'NIFTY26DEC24500CE';
            manager.activeEntries.set('hh-1', {
                symbol: sym, orderId: 'o1', costPrice: 100, entryPrice: 100, costBufferPts: 1, armPts: 5, fillConfirmed: false
            });
            manager.tradeLog.push(
                { legKey: 'hh-1', symbol: sym, side: 'BUY', price: 90, time: 1 },
                { legKey: 'hh-1', symbol: sym, side: 'SELL', price: 95, time: 2 },
                { legKey: 'hh-1', symbol: sym, side: 'BUY', price: 100, time: 3 }
            );

            manager.handleFillConfirmed({ symbol: sym, orderId: 'o1', avgPrice: 100.6, strategyId: 'haHold' });
            await manager.stateWriteQueue;

            const entry = manager.activeEntries.get('hh-1');
            expect(entry.costPrice).toBe(100.6);
            expect(entry.costLevel).toBe(101.6);
            expect(entry.armLevel).toBe(105.6);
            expect(entry.fillConfirmed).toBe(true);
            expect(manager.tradeLog.map((t) => t.price)).toEqual([90, 95, 100.6]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('Algo 2 universal profit (₹ or % of capital)', () => {
    const SYM = 'NIFTY26DEC24500CE';
    // Enter at 102 on the first green HA tick (75 qty), arm at 108, then reach 110: P&L 600.
    const runToSixHundred = async (rig) => {
        rig.seedBars(SYM, [{ time: Math.floor(istMs('09:20') / 1000), open: 100, high: 100, low: 100, close: 100 }]);
        await rig.feedTick(SYM, 100, istMs('09:21', 1));
        await rig.feedTick(SYM, 102, istMs('09:21', 5));
        await rig.feedTick(SYM, 108, istMs('09:21', 15));
        expect(rig.haHold.activeEntries.get('hh-1')?.phase).toBe(HA_HOLD_PHASES.HOLD);
        expect(rig.haHold.universalHit).toBeNull();
        await rig.feedTick(SYM, 110, istMs('09:21', 30));
    };

    it('₹ target: closes the position at the target and takes no new entry today; a changed target lets it trade again', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'hh-up-amount-'));
        const rig = createReplayRig({ dir, haHoldSettings: { risk: { universal_profit_mode: 'AMOUNT', universal_profit_value: 600 } } });
        try {
            await rig.init();
            await rig.haHold.saveRule(makeBaseRule());
            await runToSixHundred(rig);

            expect(rig.haHold.activeEntries.size).toBe(0);
            expect(rig.haHold.tradeLog.at(-1)).toMatchObject({ side: 'SELL', reason: HA_HOLD_EXIT_REASONS.UNIVERSAL_PROFIT, price: 110 });
            expect(rig.haHold.universalHit).toMatchObject({ pnl: 600, target: 600, mode: 'AMOUNT' });
            expect(rig.haHold.ruleStates.get('hh-1')).toBe('PROFIT_TARGET_DONE');
            expect(rig.decisions.some((d) => d.decision === 'UNIVERSAL_PROFIT_HIT')).toBe(true);

            // A fresh green move later in the day: no entry.
            const ordersBefore = rig.paperBroker.orders.length;
            await rig.feedTick(SYM, 109, istMs('09:30', 1));
            await rig.feedTick(SYM, 115, istMs('09:30', 10));
            expect(rig.haHold.activeEntries.size).toBe(0);
            expect(rig.paperBroker.orders.length).toBe(ordersBefore);
            expect(rig.haHold.getStatus().universalProfit).toMatchObject({ mode: 'AMOUNT', value: 600, target: 600, realizedPnl: 600, dayPnl: 600 });

            // Raising the target clears today's stop.
            await rig.haHold.saveSettings({ risk: { universal_profit_value: 5000 } });
            expect(rig.haHold.universalHit).toBeNull();
            expect(rig.haHold.ruleStates.get('hh-1')).not.toBe('PROFIT_TARGET_DONE');
        } finally {
            rig.cleanup();
            await rig.haHold.stateWriteQueue;
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('% target: uses the trading capital (paper: starting coins) read once for the day', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'hh-up-pct-'));
        // Paper capital 10,00,000; 0.06 % = ₹600.
        const rig = createReplayRig({ dir, haHoldSettings: { risk: { universal_profit_mode: 'PERCENT', universal_profit_value: 0.06 } } });
        try {
            await rig.init();
            await rig.haHold.saveRule(makeBaseRule());
            await runToSixHundred(rig);

            expect(rig.haHold.universalHit).toMatchObject({ pnl: 600, target: 600, mode: 'PERCENT', value: 0.06 });
            expect(rig.haHold.tradeLog.at(-1)?.reason).toBe(HA_HOLD_EXIT_REASONS.UNIVERSAL_PROFIT);
            expect(rig.haHold.getStatus().universalProfit).toMatchObject({ mode: 'PERCENT', capital: 1_000_000, target: 600 });
        } finally {
            rig.cleanup();
            await rig.haHold.stateWriteQueue;
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('is off at 0 and keeps the hold running', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'hh-up-off-'));
        const rig = createReplayRig({ dir });
        try {
            await rig.init();
            await rig.haHold.saveRule(makeBaseRule());
            await runToSixHundred(rig);
            expect(rig.haHold.universalHit).toBeNull();
            expect(rig.haHold.activeEntries.get('hh-1')?.phase).toBe(HA_HOLD_PHASES.HOLD);
        } finally {
            rig.cleanup();
            await rig.haHold.stateWriteQueue;
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
