import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    loadRawTickRecording,
    loadCachedDayRecording,
    runComparisonForDataset
} from '../scripts/verifyPhase6Proof.js';
import { PaperBroker } from '../src/broker/paperBroker.js';
import { LiveBroker } from '../src/broker/liveBroker.js';
import { BrokerRouter } from '../src/broker/brokerAdapter.js';
import { ShadowOrderLogger, buildAngelOneOrderPayload } from '../src/broker/shadowOrderLogger.js';
import { MultiAccountManager } from '../src/accounts/multiAccountManager.js';
import { DurableOrderStore } from '../src/services/durableOrderStore.js';
import { InstrumentMasterService } from '../src/services/instrumentMasterService.js';

const BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('Phase 6: Proof — Independent CE/PE Replay Parity, Stop Buffers & Shadow Mode', () => {
    it('matches the completely separate independent oracle 100% on real CE raw ticks (buffers 0, 2, 5)', async () => {
        const ds = loadRawTickRecording(path.join(BACKEND_DIR, '.data', 'ticks', 'NIFTY22DEC2625800CE-2026-12-18.jsonl'));
        expect(ds.symbol).toBe('NIFTY22DEC2625800CE');
        expect(ds.ticks.length).toBeGreaterThan(300);

        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        try {
            const results = await runComparisonForDataset(ds, { stopBuffers: [0, 2, 5], targetPts: 15, lotSize: 65 });
            expect(results).toHaveLength(3);
            for (const r of results) {
                expect(r.diffs).toEqual([]);
                expect(r.exactMatch).toBe(true);
                expect(r.engineSummary.trades).toBeGreaterThan(0);
                expect(r.engineSummary.charges).toBeGreaterThan(0);
                expect(r.engineSummary.netPnl).toBeCloseTo(r.engineSummary.grossPnl - r.engineSummary.charges, 1);
            }
        } finally {
            logSpy.mockRestore();
        }
    }, 30_000);

    it('matches the completely separate independent oracle 100% on full-day CE and PE recordings (buffers 0, 2, 5)', async () => {
        const ceDs = loadCachedDayRecording(path.join(BACKEND_DIR, '.cache', 'candle-history', 'NFO_58666_ONE_MINUTE.json'), '2026-12-18');
        const peDs = loadCachedDayRecording(path.join(BACKEND_DIR, '.cache', 'candle-history', 'NFO_58667_ONE_MINUTE.json'), '2026-12-18');
        expect(ceDs.symbol).toBe('NIFTY22DEC2625750CE');
        expect(peDs.symbol).toBe('NIFTY22DEC2625750PE');
        expect(ceDs.barCount).toBeGreaterThan(350);
        expect(peDs.barCount).toBeGreaterThan(350);

        // Run sequentially because runReplay installs a global simulated Date clock in this JS realm
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        try {
            const ceRes = await runComparisonForDataset(ceDs, { stopBuffers: [0, 2, 5], targetPts: 15, lotSize: 65 });
            const peRes = await runComparisonForDataset(peDs, { stopBuffers: [0, 2, 5], targetPts: 15, lotSize: 65 });

            for (const r of [...ceRes, ...peRes]) {
                expect(r.diffs).toEqual([]);
                expect(r.exactMatch).toBe(true);
                expect(r.engineSummary.trades).toBeGreaterThan(0);
                expect(r.engineSummary.charges).toBeGreaterThan(0);
                expect(r.engineSummary.netPnl).toBeCloseTo(r.engineSummary.grossPnl - r.engineSummary.charges, 1);
            }
        } finally {
            logSpy.mockRestore();
        }
    }, 120_000);

    it('Shadow Mode logs exact validated Angel One live order payloads without ever calling sdk.placeOrder (ENABLE_TRADING=false)', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'p6-shadow-'));
        try {
            const shadowFile = path.join(dir, 'shadow-orders.jsonl');
            const master = new InstrumentMasterService();
            master.symbols = [{
                symbol: 'NIFTY22DEC2625750CE',
                token: '58666',
                name: 'NIFTY',
                expiry: '22DEC2026',
                strike: 25750,
                lotSize: 65,
                instrumentType: 'OPTIDX',
                exchangeType: 2,
                exchange: 'NFO'
            }];
            master.indexSymbols();

            const sdk = {
                placeOrder: vi.fn(async () => ({ status: true, data: { orderid: 'SHOULD_NEVER_FIRE' } })),
                modifyOrder: vi.fn(),
                cancelOrder: vi.fn()
            };
            const sessionManager = { getValidSession: vi.fn(async () => ({})), getSdk: () => sdk };
            const paperBroker = new PaperBroker(200_000, { instrumentService: master });
            paperBroker.updateQuote('NIFTY22DEC2625750CE', { ltp: 120, bid: 119.8, ask: 120.2 });

            // ENABLE_TRADING = false! LiveBroker must NEVER send a real order.
            const liveBroker = new LiveBroker(
                sessionManager,
                () => true,  // PAPER mode
                () => false, // ENABLE_TRADING=false
                () => ({ state: 'LIVE', isStale: false }),
                { maxQty: 650, maxValue: 500_000, instrumentService: master }
            );
            const shadowLogger = new ShadowOrderLogger({
                enabled: true,
                filePath: shadowFile,
                liveBroker
            });
            const router = new BrokerRouter({ paperBroker, liveBroker, shadowLogger });
            const accountManager = new MultiAccountManager({
                store: { load: async () => [], save: async () => {} },
                feedStateProvider: () => ({ state: 'LIVE', isStale: false })
            });
            accountManager.setDurableOrderStore(new DurableOrderStore({ filePath: path.join(dir, 'intents.json') }));

            const buyRes = await accountManager.executeOrder({
                primaryRouter: router,
                entryPrice: 120,
                marketQuote: { ltp: 120, bid: 119.8, ask: 120.2 },
                strategyId: 'haHold',
                ruleId: 'r-shadow',
                legId: 'r-shadow',
                tradeId: 'A2-SHADOW-1',
                idempotencyKey: 'shadow:buy:1',
                params: {
                    variety: 'NORMAL',
                    tradingsymbol: 'NIFTY22DEC2625750CE',
                    symboltoken: '58666',
                    transactiontype: 'BUY',
                    exchange: 'NFO',
                    ordertype: 'LIMIT',
                    automated: true,
                    producttype: 'INTRADAY',
                    duration: 'DAY',
                    price: '121.2',
                    squareoff: '0',
                    stoploss: '0',
                    quantity: '65'
                }
            });
            expect(buyRes.status).toBe('SUBMITTED');
            expect(buyRes.fillPrice).toBe(120.2); // filled at ask in paper broker

            // Direct LiveBroker call is still blocked!
            await expect(liveBroker.placeOrder({
                tradingsymbol: 'NIFTY22DEC2625750CE',
                transactiontype: 'BUY',
                exchange: 'NFO',
                ordertype: 'LIMIT',
                automated: true,
                price: '121.2',
                quantity: '65'
            })).rejects.toThrow(/LIVE_ORDER_BLOCKED_IN_PAPER_MODE|LIVE_TRADING_DISABLED/);

            // Verify ZERO calls to Angel One SDK
            expect(sdk.placeOrder).not.toHaveBeenCalled();
            expect(sdk.modifyOrder).not.toHaveBeenCalled();
            expect(sdk.cancelOrder).not.toHaveBeenCalled();

            // Verify exact persisted NDJSON shadow payload
            const lines = readFileSync(shadowFile, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
            expect(lines).toHaveLength(1);
            expect(lines[0]).toMatchObject({
                mode: 'SHADOW',
                sentToBroker: false,
                endpoint: 'POST /rest/secure/angelbroking/order/v1/placeOrder',
                strategyId: 'haHold',
                tradeId: 'A2-SHADOW-1',
                idempotencyKey: 'shadow:buy:1',
                validationOk: true,
                validationError: null,
                feedCheckOk: true,
                angelOnePayload: {
                    variety: 'NORMAL',
                    tradingsymbol: 'NIFTY22DEC2625750CE',
                    symboltoken: '58666',
                    transactiontype: 'BUY',
                    exchange: 'NFO',
                    ordertype: 'LIMIT',
                    producttype: 'INTRADAY',
                    duration: 'DAY',
                    price: '121.2',
                    squareoff: '0',
                    stoploss: '0',
                    quantity: '65'
                }
            });
            // Internal-only keys must NEVER appear inside angelOnePayload
            expect(lines[0].angelOnePayload.strategyId).toBeUndefined();
            expect(lines[0].angelOnePayload.automated).toBeUndefined();
            expect(buildAngelOneOrderPayload({ tradingsymbol: 'X', strategyId: 'algo1', automated: true }))
                .toEqual({ tradingsymbol: 'X' });
        } finally {
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
    });
});
