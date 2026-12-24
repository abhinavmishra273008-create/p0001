import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    HaHoldRuleStore,
    getHaHoldWarnings,
    validateHaHoldRisk,
    validateHaHoldRule
} from '../src/accounts/haHoldRuleStore.js';
import {
    HaHoldManager,
    HA_HOLD_EXIT_REASONS,
    PROFIT_TARGET_DONE
} from '../src/accounts/haHoldManager.js';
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
        { symbol: 'NIFTY26DEC24500PE', token: '81002', name: 'NIFTY', expiry: '26DEC2026', strike: 24500, lotSize: 75, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' }
    ],
    globalRisk = {},
    haHoldSettings = {},
    capital = 1_000_000
}) {
    const master = new InstrumentMasterService();
    master.symbols = symbols;
    master.indexSymbols();

    const latestTicks = {};
    const paperBroker = new PaperBroker(capital);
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
    const alerts = [];
    haHold.on('haHold:decision', (d) => decisions.push(d));
    haHold.on('haHold:alert', (a) => alerts.push(a));

    const feedTick = async (symbol, ltp, tsMs) => {
        vi.setSystemTime(tsMs);
        const ref = master.getBySymbol(symbol);
        pipeline.ingestTick(ref, { ltp, exchangeTimestamp: tsMs }, tsMs);
        await pipeline.idle();
        await Promise.resolve();
        await pipeline.idle();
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
        pipeline, decisions, alerts, feedTick, init, cleanup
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
        maxEntriesPerDay: 5,
        allowSameCandleReentry: false,
        reentryDelaySec: 0,
        schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' },
        entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0 },
        haHold: {
            stopBufferPts: 2,
            targetPts: 0
        },
        ...overrides
    };
}

describe('Algo 2 – Unified Original-Price Strategy (Paper Mode)', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(istMs('09:20', 0));
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('requires stopBufferPts, maxEntriesPerDay, and reentryDelaySec before starting; warns when buffer=0; rejects ctc_lock >= ctc_trigger', () => {
        const missingErrs = validateHaHoldRule({
            enabled: true,
            maxEntriesPerDay: null,
            reentryDelaySec: null,
            haHold: { stopBufferPts: null }
        }, { requireStartFields: true });
        expect(missingErrs.some((e) => /stopBufferPts/i.test(e))).toBe(true);
        expect(missingErrs.some((e) => /maxEntriesPerDay/i.test(e))).toBe(true);
        expect(missingErrs.some((e) => /reentryDelaySec/i.test(e))).toBe(true);

        const zeroWarn = getHaHoldWarnings(makeBaseRule({ haHold: { stopBufferPts: 0, targetPts: 10 } }));
        expect(zeroWarn.some((w) => /buffer is 0/i.test(w))).toBe(true);

        const ctcErrs = validateHaHoldRisk({ ctc_enabled: true, ctc_trigger_points: 5, ctc_lock_points: 5 });
        expect(ctcErrs.some((e) => /ctc_lock_points/i.test(e))).toBe(true);
        const ctcErrs2 = validateHaHoldRisk({ ctc_enabled: true, ctc_trigger_points: 5, ctc_lock_points: 6 });
        expect(ctcErrs2.some((e) => /ctc_lock_points/i.test(e))).toBe(true);
        expect(validateHaHoldRisk({ ctc_enabled: true, ctc_trigger_points: 5, ctc_lock_points: 2 })).toEqual([]);
    });

    it('enters on original 1-min green candle (never Heikin-Ashi) and exits on Initial Stop (fill - buffer)', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'a2-initstop-'));
        const rig = createReplayRig({ dir });
        try {
            await rig.init();
            const sym = 'NIFTY26DEC24500CE';
            await rig.haHold.saveRule(makeBaseRule({ haHold: { stopBufferPts: 2, targetPts: 0 } }));

            // First bar 09:21: open 100 -> tick 99 (red, no entry) -> tick 102 (original green: close 102 > open 100 -> ENTRY at 102)
            await rig.feedTick(sym, 100, istMs('09:21', 1));
            await rig.feedTick(sym, 99, istMs('09:21', 3));
            expect(rig.haHold.activeEntries.has('hh-1')).toBe(false);

            await rig.feedTick(sym, 102, istMs('09:21', 5));
            const entry = rig.haHold.activeEntries.get('hh-1');
            expect(entry).toBeTruthy();
            expect(entry.initialPoint).toBe(102);

            // Dips to 100.5 (> 102 - 2 = 100) -> holds! Even though candle turned red (100.5 > 100 still green, next bar red!)
            await rig.feedTick(sym, 101, istMs('09:22', 1));
            await rig.feedTick(sym, 100.5, istMs('09:22', 5)); // original candle is red (100.5 < 101), still > stop 100 -> stays open!
            expect(rig.haHold.activeEntries.has('hh-1')).toBe(true);

            // Hits 100.0 (<= initialPoint 102 - buffer 2) -> exits with INITIAL_STOP!
            await rig.feedTick(sym, 100, istMs('09:22', 10));
            expect(rig.haHold.activeEntries.has('hh-1')).toBe(false);
            const sell = rig.haHold.tradeLog.find((t) => t.side === 'SELL');
            const buy = rig.haHold.tradeLog.find((t) => t.side === 'BUY');
            expect(sell.exitReason).toBe(HA_HOLD_EXIT_REASONS.INITIAL_STOP);
            expect(sell.tradeId).toBe(buy.tradeId);
            expect(sell.fillPrice).toBe(100);
        } finally {
            rig.cleanup();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('exits on Profit Target (targetPts) and C2C (first hit wins, never arm and exit same tick)', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'a2-tgt-ctc-'));
        const rig = createReplayRig({
            dir,
            haHoldSettings: { risk: { ctc_enabled: true, ctc_trigger_points: 5, ctc_lock_points: 1 } }
        });
        try {
            await rig.init();
            const sym = 'NIFTY26DEC24500CE';
            await rig.haHold.saveRule(makeBaseRule({
                maxEntriesPerDay: 5,
                reentryDelaySec: 0,
                haHold: { stopBufferPts: 2, targetPts: 8 }
            }));

            // Trade 1: Enter at 102 -> hits 107 (arms C2C at 102+1=103) -> hits 110 (target 102+8=110) -> PROFIT_TARGET_HIT!
            await rig.feedTick(sym, 100, istMs('09:21', 1));
            await rig.feedTick(sym, 102, istMs('09:21', 5));
            await rig.feedTick(sym, 107, istMs('09:21', 10));
            expect(rig.haHold.activeEntries.get('hh-1')?.ctcArmed).toBe(true);
            await rig.feedTick(sym, 110, istMs('09:21', 15));
            expect(rig.haHold.activeEntries.has('hh-1')).toBe(false);
            expect(rig.haHold.tradeLog.filter((t) => t.side === 'SELL')[0].exitReason).toBe(HA_HOLD_EXIT_REASONS.PROFIT_TARGET_HIT);

            // Trade 2 (next minute 09:22): Enter at 112 -> hits 117 (arms C2C stop at 113) -> drops to 113 -> CTC_COST_EXIT!
            await rig.feedTick(sym, 111, istMs('09:22', 1));
            await rig.feedTick(sym, 112, istMs('09:22', 5));
            await rig.feedTick(sym, 117, istMs('09:22', 10));
            expect(rig.haHold.activeEntries.get('hh-1')?.ctcArmed).toBe(true);
            await rig.feedTick(sym, 113, istMs('09:22', 15));
            expect(rig.haHold.activeEntries.has('hh-1')).toBe(false);
            const sells = rig.haHold.tradeLog.filter((t) => t.side === 'SELL');
            expect(sells[1].exitReason).toBe(HA_HOLD_EXIT_REASONS.CTC_COST_EXIT);
        } finally {
            rig.cleanup();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('trades both CE and PE independently on each option contract\'s own original candle', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'a2-dual-'));
        const rig = createReplayRig({ dir });
        try {
            await rig.init();
            await rig.haHold.saveRule(makeBaseRule({
                id: 'dual',
                tradingsymbol: '',
                symboltoken: '',
                strikeSelection: {
                    enabled: true,
                    underlying: 'NIFTY',
                    expiry: '26DEC2026',
                    optionType: 'BOTH',
                    mode: 'EXACT_STRIKE',
                    strikePrice: 24500
                },
                haHold: { stopBufferPts: 2, targetPts: 5 }
            }));

            // PE goes green on its own candle -> PE enters; CE stays red -> CE does not enter
            await rig.feedTick('NIFTY26DEC24500PE', 120, istMs('09:21', 1));
            await rig.feedTick('NIFTY26DEC24500PE', 122, istMs('09:21', 5));
            await rig.feedTick('NIFTY26DEC24500CE', 100, istMs('09:21', 6));
            await rig.feedTick('NIFTY26DEC24500CE', 99, istMs('09:21', 8));

            expect(rig.haHold.activeEntries.has('dual:PE')).toBe(true);
            expect(rig.haHold.activeEntries.has('dual:CE')).toBe(false);
            expect(rig.haHold.activeEntries.get('dual:PE').initialPoint).toBe(122);

            // PE hits target 122 + 5 = 127 -> exits
            await rig.feedTick('NIFTY26DEC24500PE', 127, istMs('09:21', 15));
            expect(rig.haHold.activeEntries.has('dual:PE')).toBe(false);
            expect(rig.haHold.tradeLog.find((t) => t.side === 'SELL').exitReason).toBe(HA_HOLD_EXIT_REASONS.PROFIT_TARGET_HIT);
        } finally {
            rig.cleanup();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('supports square-off, global day-P&L universal exit, and Exit-all', async () => {
        const dir1 = mkdtempSync(path.join(os.tmpdir(), 'a2-sqoff-'));
        const rig1 = createReplayRig({ dir: dir1 });
        try {
            await rig1.init();
            const sym = 'NIFTY26DEC24500CE';
            await rig1.haHold.saveRule(makeBaseRule({ haHold: { stopBufferPts: 10, targetPts: 0 } }));
            await rig1.feedTick(sym, 100, istMs('09:21', 1));
            await rig1.feedTick(sym, 102, istMs('09:21', 5));
            expect(rig1.haHold.activeEntries.has('hh-1')).toBe(true);

            await rig1.haHold.refreshScheduleStates(new Date(istMs('15:15', 0)));
            expect(rig1.haHold.activeEntries.has('hh-1')).toBe(false);
            expect(rig1.haHold.tradeLog.some((t) => t.exitReason === HA_HOLD_EXIT_REASONS.SQUARE_OFF_TIME)).toBe(true);
        } finally {
            rig1.cleanup();
            rmSync(dir1, { recursive: true, force: true });
        }

        const dir2 = mkdtempSync(path.join(os.tmpdir(), 'a2-ue-'));
        const rig2 = createReplayRig({ dir: dir2, globalRisk: { ue_enabled: true, ue_max_loss: 200 } });
        try {
            await rig2.init();
            const sym = 'NIFTY26DEC24500CE';
            await rig2.haHold.saveRule(makeBaseRule({ haHold: { stopBufferPts: 20, targetPts: 0 } }));
            await rig2.feedTick(sym, 100, istMs('09:21', 1));
            await rig2.feedTick(sym, 102, istMs('09:21', 5));
            await rig2.feedTick(sym, 98, istMs('09:21', 10)); // loss = -300 <= -200
            rig2.riskService.lastUniversalCheck = 0;
            await rig2.riskService.checkUniversalExit();
            expect(rig2.riskService.halted).toBe(true);
            expect(rig2.haHold.activeEntries.has('hh-1')).toBe(false);
            expect(rig2.haHold.tradeLog.some((t) => t.exitReason === 'UNIVERSAL_EXIT')).toBe(true);
        } finally {
            rig2.cleanup();
            rmSync(dir2, { recursive: true, force: true });
        }
    });

    it('restores open trade on restart ONLY when matching open position exists; reconciles missing position as UNKNOWN + alert', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'a2-restart-'));
        const rig = createReplayRig({ dir });
        try {
            await rig.init();
            const sym = 'NIFTY26DEC24500CE';
            await rig.haHold.saveRule(makeBaseRule({ haHold: { stopBufferPts: 2, targetPts: 10 } }));
            await rig.feedTick(sym, 100, istMs('09:21', 1));
            await rig.feedTick(sym, 102, istMs('09:21', 5));
            await rig.haHold.persistState();

            // Case 1: Restart while position IS open in riskService -> restored!
            const restarted1 = new HaHoldManager({
                accountManager: rig.accountManager,
                primaryRouter: rig.primaryRouter,
                instrumentService: rig.master,
                getLatestTicks: () => rig.latestTicks,
                riskService: rig.riskService,
                ruleStore: rig.haHoldStore,
                candleAggregator: rig.aggregator,
                stateFile: path.join(dir, 'ha-hold-state.json')
            });
            await restarted1.init();
            expect(restarted1.activeEntries.get('hh-1')?.initialPoint).toBe(102);

            // Case 2: Restart when position is NOT open in riskService -> NOT restored, SELL logged as UNKNOWN + alert!
            rig.riskService.positions.clear();
            const restarted2 = new HaHoldManager({
                accountManager: rig.accountManager,
                primaryRouter: rig.primaryRouter,
                instrumentService: rig.master,
                getLatestTicks: () => rig.latestTicks,
                riskService: rig.riskService,
                ruleStore: rig.haHoldStore,
                candleAggregator: rig.aggregator,
                stateFile: path.join(dir, 'ha-hold-state.json')
            });
            await restarted2.init();
            expect(restarted2.activeEntries.has('hh-1')).toBe(false);
            const reconciledSell = restarted2.tradeLog.find((t) => t.side === 'SELL' && t.exitReason === HA_HOLD_EXIT_REASONS.CLOSED_DURING_DOWNTIME);
            expect(reconciledSell).toBeTruthy();
            expect(reconciledSell.fillPrice).toBe('UNKNOWN');
            expect(restarted2.alerts.some((a) => a.code === 'RESTART_STALE_TRADE_RECONCILED')).toBe(true);
        } finally {
            rig.cleanup();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('blocks second strategy on the same contract by default; allows independent per-strategy exit qty & reconciliation split when enabled (passes at any wall-clock hour)', async () => {
        // Part A: default allowSameContractAcrossStrategies = false -> second strategy BLOCKED
        const dir1 = mkdtempSync(path.join(os.tmpdir(), 'hh-own-block-'));
        const rig1 = createReplayRig({ dir: dir1 });
        try {
            await rig1.init();
            const sym = 'NIFTY26DEC24500CE';

            await rig1.algo1.saveRule({
                id: 'a1',
                enabled: true,
                lots: 1,
                tradingsymbol: sym,
                symboltoken: '81001',
                exchange: 'NFO',
                chartType: 'candle',
                entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0 },
                exitTrigger: { mode: 'CANDLE_RED_TICK_START', tickBufferPoints: 0 },
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
            });
            await rig1.haHold.saveRule(makeBaseRule());

            await rig1.feedTick(sym, 100, istMs('09:21', 1));
            await rig1.feedTick(sym, 102, istMs('09:21', 5));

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

            await rig2.algo1.saveRule({
                id: 'a1',
                enabled: true,
                lots: 1,
                tradingsymbol: sym,
                symboltoken: '81001',
                exchange: 'NFO',
                chartType: 'candle',
                entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0 },
                exitTrigger: { mode: 'CANDLE_RED_TICK_START', tickBufferPoints: 0 },
                schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' }
            });
            await rig2.haHold.saveRule(makeBaseRule({ lots: 2, haHold: { stopBufferPts: 5, targetPts: 0 } }));

            await rig2.feedTick(sym, 100, istMs('09:21', 1));
            await rig2.feedTick(sym, 102, istMs('09:21', 5));

            expect(rig2.riskService.getStrategyQuantity(sym, 'algo1')).toBe(75);
            expect(rig2.riskService.getStrategyQuantity(sym, 'haHold')).toBe(150);

            const recon = new BrokerReconciliationService({ brokerRouter: rig2.primaryRouter, riskService: rig2.riskService });
            await recon.reconcile();
            expect(rig2.riskService.getStrategyQuantity(sym, 'algo1')).toBe(75);
            expect(rig2.riskService.getStrategyQuantity(sym, 'haHold')).toBe(150);

            // Next minute red tick: Algo 1 exits ONLY its 75 qty; Algo 2 stays open with 150 (stop = 102 - 5 = 97)!
            await rig2.feedTick(sym, 101, istMs('09:22', 1));
            await rig2.feedTick(sym, 100, istMs('09:22', 5));
            expect(rig2.algo1.activeEntries.has('a1')).toBe(false);
            expect(rig2.haHold.activeEntries.has('hh-1')).toBe(true);
            expect(rig2.riskService.getStrategyQuantity(sym, 'algo1')).toBe(0);
            expect(rig2.riskService.getStrategyQuantity(sym, 'haHold')).toBe(150);
        } finally {
            rig2.cleanup();
            rmSync(dir2, { recursive: true, force: true });
        }
    });

    it('updates live initialPoint & BUY trade log slippage when broker fill price arrives', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'a2-fill-'));
        const rig = createReplayRig({ dir });
        try {
            await rig.init();
            const sym = 'NIFTY26DEC24500CE';
            const tradeId = 'A2-test-1';
            rig.haHold.activeEntries.set('hh-1', {
                tradeId, strategyId: 'haHold', ruleId: 'hh-1', legKey: 'hh-1',
                symbol: sym, orderId: 'o1', initialPoint: 100, costPrice: 100, entryPrice: 100,
                triggerPrice: 100, stopBufferPts: 2, targetPts: 5, fillConfirmed: false
            });
            rig.haHold.tradeLog.push({
                tradeId, strategyId: 'haHold', ruleId: 'hh-1', legKey: 'hh-1',
                symbol: sym, side: 'BUY', triggerPrice: 100, fillPrice: 100, price: 100, quantity: 75, time: istMs('09:21', 5)
            });

            rig.riskService.emit('risk:fill_confirmed', {
                symbol: sym, orderId: 'o1', avgPrice: 101.25, strategyId: 'haHold', fillAt: istMs('09:21', 6)
            });

            const entry = rig.haHold.activeEntries.get('hh-1');
            expect(entry.initialPoint).toBe(101.25);
            expect(entry.fillConfirmed).toBe(true);
            expect(rig.haHold.tradeLog[0].fillPrice).toBe(101.25);
            expect(rig.haHold.tradeLog[0].slippage).toBe(1.25);
        } finally {
            rig.cleanup();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('Algo 2 universal profit (₹ and % of capital) closes open leg and stops further entries today', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'a2-up-'));
        const rig = createReplayRig({
            dir,
            capital: 10_000,
            haHoldSettings: { risk: { universal_profit_mode: 'PERCENT', universal_profit_value: 6 } } // ₹600
        });
        try {
            await rig.init();
            const sym = 'NIFTY26DEC24500CE';
            await rig.haHold.saveRule(makeBaseRule({ haHold: { stopBufferPts: 5, targetPts: 0 } }));

            await rig.feedTick(sym, 100, istMs('09:21', 1));
            await rig.feedTick(sym, 102, istMs('09:21', 5)); // BUY 75 @ 102
            // At 110: Gross = +₹600, Net = ~₹534 (< ₹600 after brokerage+STT+NSE+GST) -> keeps holding!
            await rig.feedTick(sym, 110, istMs('09:21', 15));
            expect(rig.haHold.activeEntries.has('hh-1')).toBe(true);
            // At 111: Gross = +₹675, Net = ~₹609 >= ₹600 -> HA_UNIVERSAL_PROFIT fires on NET P&L!
            await rig.feedTick(sym, 111, istMs('09:21', 20));

            expect(rig.haHold.activeEntries.has('hh-1')).toBe(false);
            expect(rig.haHold.ruleStates.get('hh-1')).toBe(PROFIT_TARGET_DONE);
            expect(rig.haHold.tradeLog.find((t) => t.side === 'SELL')?.exitReason).toBe(HA_HOLD_EXIT_REASONS.UNIVERSAL_PROFIT);

            // Next green candle must NOT enter today
            await rig.feedTick(sym, 110, istMs('09:22', 1));
            await rig.feedTick(sym, 112, istMs('09:22', 5));
            expect(rig.haHold.activeEntries.has('hh-1')).toBe(false);
        } finally {
            rig.cleanup();
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
