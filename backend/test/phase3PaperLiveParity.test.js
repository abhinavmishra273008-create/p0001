import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PaperBroker } from '../src/broker/paperBroker.js';
import { LiveBroker, ANGEL_ONE_COMPLIANCE } from '../src/broker/liveBroker.js';
import { BrokerRouter, BROKER_MODES } from '../src/broker/brokerAdapter.js';
import { BROKER_LIMITS } from '../src/broker/angelRateGate.js';
import { MultiAccountManager } from '../src/accounts/multiAccountManager.js';
import { RiskManagementService } from '../src/services/riskManagementService.js';
import { OrderFillTracker } from '../src/services/orderFillTracker.js';
import { InstrumentMasterService } from '../src/services/instrumentMasterService.js';
import { CandleAggregator } from '../src/stream/candleAggregator.js';
import { AutomationPipeline } from '../src/automation/automationPipeline.js';
import { HaHoldRuleStore } from '../src/accounts/haHoldRuleStore.js';
import { HaHoldManager } from '../src/accounts/haHoldManager.js';
import { AlgoRuleStore } from '../src/accounts/algoRuleStore.js';
import { CentralSignalManager } from '../src/accounts/signalManager.js';
import { cloneDefaultIndicatorSettings } from '../../shared/indicators/defaults.js';

function istMs(hhmm, sec = 0, day = 18) {
    const [hh, mm] = hhmm.split(':').map(Number);
    return Date.UTC(2026, 11, day, 0, 0, 0) + (hh * 60 + mm - 330) * 60_000 + sec * 1_000;
}

describe('Phase 3: Paper = Live Parity & Realistic PaperBroker', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(istMs('09:20', 0));
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it('rejects orders with no valid quote (removes 100 fallback) and fills BUY at ask, SELL at bid', async () => {
        const master = new InstrumentMasterService();
        master.symbols = [
            { symbol: 'NIFTY26DEC24500CE', token: '81001', name: 'NIFTY', expiry: '26DEC2026', strike: 24500, lotSize: 75, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' }
        ];
        master.indexSymbols();
        const paper = new PaperBroker(500_000, { instrumentService: master });

        // 1) No quote -> MARKET order MUST be rejected (never falls back to 100!)
        const noQuoteRes = await paper.placeOrder({
            tradingsymbol: 'NIFTY26DEC24500CE', symboltoken: '81001', exchange: 'NFO',
            transactiontype: 'BUY', ordertype: 'MARKET', producttype: 'INTRADAY', quantity: 75
        });
        expect(noQuoteRes.status).toBe(false);
        expect(noQuoteRes.message).toMatch(/NO_VALID_QUOTE/);
        expect(paper.positions).toHaveLength(0);

        // 2) No quote -> automated LIMIT order MUST be rejected
        const noQuoteAuto = await paper.placeOrder({
            tradingsymbol: 'NIFTY26DEC24500CE', symboltoken: '81001', exchange: 'NFO',
            transactiontype: 'BUY', ordertype: 'LIMIT', producttype: 'INTRADAY', quantity: 75, price: 105, automated: true
        });
        expect(noQuoteAuto.status).toBe(false);
        expect(noQuoteAuto.message).toMatch(/NO_VALID_QUOTE/);

        // 3) Feed valid quote with bid/ask spread -> BUY fills at ASK (102.4), SELL fills at BID (105.6)
        paper.updateQuote('NIFTY26DEC24500CE', { ltp: 102.0, bid: 101.8, ask: 102.4 });
        const buyRes = await paper.placeOrder({
            tradingsymbol: 'NIFTY26DEC24500CE', symboltoken: '81001', exchange: 'NFO',
            transactiontype: 'BUY', ordertype: 'LIMIT', producttype: 'INTRADAY', quantity: 75, price: 103.5, automated: true
        });
        expect(buyRes.status).toBe(true);
        expect(buyRes.data.fillPrice).toBe(102.4);

        paper.updateQuote('NIFTY26DEC24500CE', { ltp: 106.0, bid: 105.6, ask: 106.2 });
        const sellRes = await paper.placeOrder({
            tradingsymbol: 'NIFTY26DEC24500CE', symboltoken: '81001', exchange: 'NFO',
            transactiontype: 'SELL', ordertype: 'LIMIT', producttype: 'INTRADAY', quantity: 75, price: 104.5, automated: true
        });
        expect(sellRes.status).toBe(true);
        expect(sellRes.data.fillPrice).toBe(105.6);
        expect(paper.positions).toHaveLength(0);
        expect(paper.realizedPnl).toBeCloseTo((105.6 - 102.4) * 75, 2);
    });

    it('supports configurable fill delay, partial fills, and simulated rejections in PaperBroker', async () => {
        const paper = new PaperBroker(500_000);
        paper.updateQuote('SBIN-EQ', { ltp: 800, bid: 799.5, ask: 800.5 });

        // 1) Simulated rejection
        paper.configureSimulation({ nextOutcomes: ['REJECT'] });
        const rej = await paper.placeOrder({
            tradingsymbol: 'SBIN-EQ', exchange: 'NSE', transactiontype: 'BUY', ordertype: 'LIMIT', quantity: 10, price: 808, automated: true
        });
        expect(rej.status).toBe(false);
        expect(rej.message).toMatch(/PAPER_SIMULATED_REJECTION/);

        // 2) Simulated partial fill (60% of 10 = 6 shares)
        paper.configureSimulation({ partialFillRatio: 0.6, fillDelayMs: 0 });
        const part = await paper.placeOrder({
            tradingsymbol: 'SBIN-EQ', exchange: 'NSE', transactiontype: 'BUY', ordertype: 'LIMIT', quantity: 10, price: 808, automated: true
        });
        expect(part.status).toBe(true);
        expect(part.data.filledShares).toBe(6);
        expect(part.data.unfilledShares).toBe(4);
        expect(part.data.status).toBe('partially filled');
        expect(paper.positions[0].netqty).toBe(6);

        // 3) Simulated fill delay (25ms)
        paper.configureSimulation({ partialFillRatio: 1, fillDelayMs: 25 });
        let callbackFill = null;
        const delayed = await paper.placeOrder({
            tradingsymbol: 'SBIN-EQ', exchange: 'NSE', transactiontype: 'SELL', ordertype: 'LIMIT', quantity: 6, price: 792, automated: true
        });
        expect(delayed.status).toBe(true);
        expect(delayed.data.pending).toBe(true);
        paper.onOrderFilled(delayed.data.orderid, (_ord, px) => { callbackFill = px; });

        await new Promise((r) => setTimeout(r, 50));
        expect(callbackFill).toBe(799.5); // filled at bid after delay!
        expect(paper.positions).toHaveLength(0);
    });

    it('enforces Angel One SmartAPI lot-size multiples, LIMIT-only automated orders, and <= 10 OPS rate limits', async () => {
        const master = new InstrumentMasterService();
        master.symbols = [
            { symbol: 'NIFTY26DEC24500CE', token: '81001', name: 'NIFTY', expiry: '26DEC2026', strike: 24500, lotSize: 75, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' }
        ];
        master.indexSymbols();

        // Official Angel One / SEBI compliance checks
        expect(ANGEL_ONE_COMPLIANCE.maxOrdersPerSec).toBe(10);
        expect(BROKER_LIMITS.orderMutations.perSecond).toBeLessThanOrEqual(ANGEL_ONE_COMPLIANCE.maxOrdersPerSec);
        expect(ANGEL_ONE_COMPLIANCE.staticIpRequired).toBe(true);
        expect(ANGEL_ONE_COMPLIANCE.automatedOrderType).toBe('LIMIT');

        // Both PaperBroker and LiveBroker reject non-lot-multiple quantities on NFO!
        const paper = new PaperBroker(500_000, { instrumentService: master });
        paper.updateQuote('NIFTY26DEC24500CE', { ltp: 100, bid: 99.5, ask: 100.5 });
        await expect(paper.placeOrder({
            tradingsymbol: 'NIFTY26DEC24500CE', exchange: 'NFO', transactiontype: 'BUY', ordertype: 'LIMIT', quantity: 50, price: 101
        })).rejects.toThrow(/ORDER_LOT_SIZE_INVALID/);

        const sdk = { placeOrder: vi.fn(async () => ({ status: true, data: { orderid: 'L1' } })) };
        const live = new LiveBroker(
            { getValidSession: async () => ({}), getSdk: () => sdk },
            () => false,
            () => true,
            () => ({ state: 'LIVE', isStale: false }),
            { instrumentService: master }
        );
        await expect(live.placeOrder({
            tradingsymbol: 'NIFTY26DEC24500CE', exchange: 'NFO', transactiontype: 'BUY', ordertype: 'LIMIT', quantity: 50, price: 101, automated: true
        })).rejects.toThrow(/ORDER_LOT_SIZE_INVALID/);
        expect(sdk.placeOrder).not.toHaveBeenCalled();
    });

    it('produces IDENTICAL trades, fill prices, exit reasons and P&L across PaperBroker and mocked LiveBroker for the exact same ticks & fills', async () => {
        const TICKS = [
            { t: istMs('09:21', 1), ltp: 100.0, bid: 99.8, ask: 100.2 },
            { t: istMs('09:21', 5), ltp: 102.0, bid: 101.8, ask: 102.4 }, // green candle -> BUY fills at ask 102.4
            { t: istMs('09:21', 15), ltp: 106.0, bid: 105.7, ask: 106.2 },
            { t: istMs('09:21', 25), ltp: 112.4, bid: 112.0, ask: 112.8 }, // hits targetPts (+10 -> 102.4+10=112.4) -> SELL fills at bid 112.0
            { t: istMs('09:22', 1), ltp: 110.0, bid: 109.8, ask: 110.2 },
            { t: istMs('09:22', 5), ltp: 113.0, bid: 112.7, ask: 113.3 }, // green candle -> BUY fills at ask 113.3
            { t: istMs('09:22', 20), ltp: 111.0, bid: 110.6, ask: 111.3 }  // hits stop (113.3 - 2 = 111.3) -> SELL fills at bid 110.6
        ];

        async function runEngine(mode) {
            const dir = mkdtempSync(path.join(os.tmpdir(), `parity-${mode}-`));
            try {
                const master = new InstrumentMasterService();
                master.symbols = [
                    { symbol: 'NIFTY26DEC24500CE', token: '81001', name: 'NIFTY', expiry: '26DEC2026', strike: 24500, lotSize: 75, instrumentType: 'OPTIDX', exchangeType: 2, exchange: 'NFO' }
                ];
                master.indexSymbols();
                const latestTicks = {};
                const sentPayloads = [];
                const paperBroker = new PaperBroker(500_000, { instrumentService: master });
                let seq = 0;

                // Mocked LiveBroker whose exchange matches at exact same bid/ask as PaperBroker
                const mockSdk = {
                    placeOrder: vi.fn(async (params) => {
                        seq += 1;
                        sentPayloads.push({
                            tradingsymbol: params.tradingsymbol,
                            transactiontype: params.transactiontype,
                            ordertype: params.ordertype,
                            quantity: params.quantity,
                            automated: params.automated
                        });
                        const q = latestTicks[params.tradingsymbol]?.tick || {};
                        const fillPx = params.transactiontype === 'BUY' ? Number(q.ask || q.ltp) : Number(q.bid || q.ltp);
                        const oid = `LIVE-${seq}`;
                        return { status: true, data: { orderid: oid, uniqueorderid: `U-${oid}`, fillPrice: fillPx } };
                    }),
                    getOrderBook: vi.fn(async () => ({ status: true, data: [] })),
                    getPosition: vi.fn(async () => ({ status: true, data: [] }))
                };
                const liveBroker = new LiveBroker(
                    { getValidSession: async () => ({}), getSdk: () => mockSdk },
                    () => false,
                    () => true,
                    () => ({ state: 'LIVE', isStale: false }),
                    { instrumentService: master }
                );
                // Record paper payloads too so we assert identical engine payloads across modes
                const origPaperPlace = paperBroker.placeOrder.bind(paperBroker);
                paperBroker.placeOrder = async (params, opts) => {
                    sentPayloads.push({
                        tradingsymbol: params.tradingsymbol,
                        transactiontype: params.transactiontype,
                        ordertype: params.ordertype,
                        quantity: params.quantity,
                        automated: params.automated
                    });
                    return origPaperPlace(params, opts);
                };

                const router = new BrokerRouter({
                    paperBroker,
                    liveBroker,
                    initialMode: mode === 'LIVE' ? BROKER_MODES.LIVE : BROKER_MODES.PAPER
                });

                const settingsStore = { getSettings: () => ({ settings: cloneDefaultIndicatorSettings() }) };
                const riskService = new RiskManagementService({
                    brokerRouter: router,
                    settingsStore,
                    instrumentService: master,
                    getLiveLtp: (sym) => Number(latestTicks[sym]?.tick?.ltp || 0)
                });
                riskService.stateFile = path.join(dir, 'risk.json');
                const accountManager = new MultiAccountManager({ store: { load: async () => [], save: async () => {} } });
                const fillTracker = new OrderFillTracker({ riskService, getRouter: () => router });
                accountManager.setFillTracker(fillTracker);

                const aggregator = new CandleAggregator(path.join(dir, 'candles'));
                aggregator.persistLiveCandle = async () => {};
                const algo1 = new CentralSignalManager({
                    accountManager, primaryRouter: router, instrumentService: master,
                    getLatestTicks: () => latestTicks, riskService,
                    ruleStore: new AlgoRuleStore(path.join(dir, 'a1.json')),
                    indicatorStore: settingsStore, candleAggregator: aggregator
                });
                const haHold = new HaHoldManager({
                    accountManager, primaryRouter: router, instrumentService: master,
                    getLatestTicks: () => latestTicks, riskService,
                    ruleStore: new HaHoldRuleStore(path.join(dir, 'hh.json')),
                    indicatorStore: settingsStore, candleAggregator: aggregator,
                    stateFile: path.join(dir, 'hh-state.json')
                });
                await haHold.init();
                await haHold.saveRule({
                    id: 'hh-parity', enabled: true, lots: 1,
                    tradingsymbol: 'NIFTY26DEC24500CE', symboltoken: '81001', exchange: 'NFO',
                    maxEntriesPerDay: 5, reentryDelaySec: 0, allowSameCandleReentry: false,
                    schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' },
                    entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0 },
                    haHold: { stopBufferPts: 2, targetPts: 10 }
                });

                const pipeline = new AutomationPipeline({
                    candleAggregator: aggregator, signalManager: algo1, extraManagers: [haHold], riskService,
                    onTick: (ref, tick, receivedAt) => {
                        latestTicks[ref.symbol] = { tick, updatedAt: receivedAt, stale: false };
                        if (mode === 'PAPER') paperBroker.updateQuote(ref.symbol, tick);
                    }
                }).start();

                for (const tk of TICKS) {
                    vi.setSystemTime(tk.t);
                    pipeline.ingestTick(
                        master.getBySymbol('NIFTY26DEC24500CE'),
                        { ltp: tk.ltp, bid: tk.bid, ask: tk.ask, exchangeTimestamp: tk.t },
                        tk.t
                    );
                    await pipeline.idle();
                    await Promise.resolve();
                    // In LIVE mode, simulate immediate exchange fill update arriving on OrderStream
                    if (mode === 'LIVE') {
                        for (const entry of haHold.activeEntries.values()) {
                            if (!entry.fillConfirmed && entry.orderId) {
                                fillTracker.handleOrderUpdate({
                                    orderData: {
                                        orderid: entry.orderId,
                                        tradingsymbol: entry.symbol,
                                        orderstatus: 'complete',
                                        averageprice: entry.fillPrice,
                                        filledshares: String(entry.quantity)
                                    }
                                });
                            }
                        }
                    }
                    await pipeline.idle();
                }

                pipeline.stop();
                fillTracker.stop();
                return {
                    payloads: sentPayloads,
                    trades: haHold.tradeLog.map((r) => ({
                        side: r.side,
                        symbol: r.symbol,
                        quantity: r.quantity,
                        fillPrice: r.fillPrice,
                        exitReason: r.exitReason
                    })),
                    realizedPnl: haHold.realizedPnlToday
                };
            } finally {
                rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
            }
        }

        const paperOut = await runEngine('PAPER');
        const liveOut = await runEngine('LIVE');

        // 1. Both modes executed 2 full round-trip trades (BUY -> target exit, BUY -> stop exit)
        expect(paperOut.trades).toHaveLength(4);
        // 2. Engine sent IDENTICAL LIMIT automated order payloads to PaperBroker and LiveBroker
        expect(paperOut.payloads).toEqual(liveOut.payloads);
        expect(paperOut.payloads.every((p) => p.ordertype === 'LIMIT' && p.automated === true)).toBe(true);
        // 3. Exact same fill prices (ask on BUY, bid on SELL), exit reasons, quantities, and realized P&L!
        expect(paperOut.trades).toEqual(liveOut.trades);
        expect(paperOut.realizedPnl).toBe(liveOut.realizedPnl);
        expect(paperOut.trades[0]).toMatchObject({ side: 'BUY', fillPrice: 102.4 });
        expect(paperOut.trades[1]).toMatchObject({ side: 'SELL', fillPrice: 112.0, exitReason: 'PROFIT_TARGET_HIT' });
        expect(paperOut.trades[2]).toMatchObject({ side: 'BUY', fillPrice: 113.3 });
        expect(paperOut.trades[3]).toMatchObject({ side: 'SELL', fillPrice: 110.6, exitReason: 'INITIAL_STOP' });
    });
});
