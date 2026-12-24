/**
 * Phase 6 Proof & Independent Verification Script.
 *
 * IMPORTANT: `independentAlgo2Oracle` below is a completely standalone calculation
 * of Algo 2's trading rules and NSE Equity Options statutory charges. It does NOT
 * import or call HaHoldManager, CentralSignalManager, AutomationPipeline,
 * CandleAggregator, PaperBroker, RiskManagementService, or shared/charges.js.
 *
 * Its output is compared trade-by-trade against the real production engine (`runReplay`)
 * on real CE and PE recordings across stop buffers 0, 2, and 5.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runReplay } from '../src/automation/replayEngine.js';
import { candlesToTicks, pairTrades } from '../src/automation/recordingBacktest.js';

const IST_OFFSET_MS = 19_800_000;
const round2 = (n) => Math.round(Number(n) * 100) / 100;

function istClockMs(ms) {
    return new Date(Number(ms) + IST_OFFSET_MS).toISOString().slice(11, 23);
}

function istMinutesOf(ms) {
    const d = new Date(Number(ms) + IST_OFFSET_MS);
    return d.getUTCHours() * 60 + d.getUTCMinutes();
}

function parseHm(hm, fallback) {
    const [h, m] = String(hm || fallback).split(':').map(Number);
    return (Number.isFinite(h) ? h : 9) * 60 + (Number.isFinite(m) ? m : 15);
}

/**
 * Independent official NSE Equity Options charge formula (effective April 1, 2026).
 * Computed directly from official rates without importing shared/charges.js.
 */
function independentOrderCharges(side, price, quantity) {
    const turnover = Math.abs(Number(price) * Number(quantity));
    const brokerage = 20;
    const stt = side === 'SELL' ? turnover * 0.0015 : 0;
    const exchangeTxn = turnover * 0.0003503;
    const sebiFee = turnover * 0.000001;
    const stampDuty = side === 'BUY' ? turnover * 0.00003 : 0;
    const gst = (brokerage + exchangeTxn + sebiFee) * 0.18;
    return round2(brokerage + stt + exchangeTxn + sebiFee + stampDuty + gst);
}

/**
 * Completely standalone Algo 2 (original 1m candle price) oracle.
 *
 * Spec:
 * - Build 1-min IST OHLC candles directly from raw ticks (bucket = floor(ts/60000)*60).
 * - Entry (CANDLE_GREEN_TICK): while flat, inside [startTime, noNewEntriesAfter),
 *   entriesToday < maxEntriesPerDay, not same candle as last exit, cooldown elapsed,
 *   first tick where forming candle close > open -> BUY at ask || ltp.
 *   initialPoint = fillPrice; stopPrice = round2(initialPoint - stopBufferPts);
 *   targetPrice = targetPts > 0 ? initialPoint + targetPts : null.
 * - Exits (first hit wins; never exit on same ms as entry):
 *   1. Square-off clock (1s schedule tick at >= squareOffTime IST) -> SQUARE_OFF_TIME
 *   2. Profit Target: ltp >= initialPoint + targetPts -> PROFIT_TARGET_HIT
 *   3. Initial Stop: ltp <= round2(initialPoint - stopBufferPts) -> INITIAL_STOP
 *   Exit fills at bid || ltp.
 */
export function independentAlgo2Oracle({
    ticks = [],
    quantity = 65,
    stopBufferPts = 2,
    targetPts = 15,
    maxEntriesPerDay = 20,
    reentryDelaySec = 0,
    allowSameCandleReentry = false,
    startTime = '09:15',
    noNewEntriesAfter = '15:00',
    squareOffTime = '15:15'
} = {}) {
    const ordered = ticks
        .filter((t) => Number(t?.ltp) > 0)
        .map((t, i) => ({
            ts: Number(t.rt ?? t.et),
            et: t.et != null && Number(t.et) > 0 ? Number(t.et) : Number(t.rt),
            ltp: Number(t.ltp),
            bid: t.bid != null && Number(t.bid) > 0 ? Number(t.bid) : null,
            ask: t.ask != null && Number(t.ask) > 0 ? Number(t.ask) : null,
            i
        }))
        .sort((a, b) => (a.ts - b.ts) || (a.i - b.i));

    if (ordered.length === 0) return { trades: [], summary: { trades: 0, grossPnl: 0, charges: 0, netPnl: 0 } };

    const startMin = parseHm(startTime, '09:15');
    const noEntryMin = parseHm(noNewEntriesAfter, '15:00');
    const squareOffMin = parseHm(squareOffTime, '15:15');

    // Compute exact square-off timestamp for this IST trading day (mirrors 1s schedule clock)
    const firstIstDay = new Date(ordered[0].ts + IST_OFFSET_MS).toISOString().slice(0, 10);
    const sqH = String(Math.floor(squareOffMin / 60)).padStart(2, '0');
    const sqM = String(squareOffMin % 60).padStart(2, '0');
    const squareOffEpochMs = Date.parse(`${firstIstDay}T${sqH}:${sqM}:00.000+05:30`);

    let activeCandle = null;
    let openPos = null;
    let lastLtp = 0;
    let lastBid = null;
    let entriesToday = 0;
    let lastExitedCandleTime = null;
    let lastExitAt = null;
    const trades = [];

    const closeOpen = (reason, ts, ltp, bid, candleTime) => {
        if (!openPos) return;
        const exitPrice = bid || ltp;
        const grossPnl = round2((exitPrice - openPos.entryPrice) * openPos.quantity);
        const buyChg = independentOrderCharges('BUY', openPos.entryPrice, openPos.quantity);
        const sellChg = independentOrderCharges('SELL', exitPrice, openPos.quantity);
        const charges = round2(buyChg + sellChg);
        const netPnl = round2(grossPnl - charges);
        trades.push({
            entryAt: openPos.entryAt,
            entryIst: istClockMs(openPos.entryAt),
            entryPrice: openPos.entryPrice,
            exitAt: ts,
            exitIst: istClockMs(ts),
            exitPrice,
            exitReason: reason,
            quantity: openPos.quantity,
            grossPnl,
            charges,
            netPnl,
            open: false
        });
        lastExitedCandleTime = candleTime;
        lastExitAt = ts;
        openPos = null;
    };

    const lastTickTs = ordered[ordered.length - 1].ts;
    const simEndMs = lastTickTs + 61_000;

    for (const tk of ordered) {
        // Schedule clock fires square-off at exact squareOffEpochMs before processing ticks after it
        if (openPos && tk.ts >= squareOffEpochMs && lastLtp > 0) {
            const sqBucket = Math.floor(squareOffEpochMs / 60_000) * 60;
            const sqCandleTime = (activeCandle && activeCandle.time === sqBucket) ? activeCandle.time : sqBucket;
            closeOpen('SQUARE_OFF_TIME', squareOffEpochMs, lastLtp, lastBid, sqCandleTime);
        }

        // Bucket 1-minute IST candles by exchange timestamp (et) — never network receive jitter (rt)
        const bucketSec = Math.floor(tk.et / 60_000) * 60;
        if (!activeCandle || activeCandle.time !== bucketSec) {
            activeCandle = {
                time: bucketSec,
                open: tk.ltp,
                high: tk.ltp,
                low: tk.ltp,
                close: tk.ltp
            };
        } else {
            if (tk.ltp > activeCandle.high) activeCandle.high = tk.ltp;
            if (tk.ltp < activeCandle.low) activeCandle.low = tk.ltp;
            activeCandle.close = tk.ltp;
        }
        lastLtp = tk.ltp;
        lastBid = tk.bid;

        const nowMin = istMinutesOf(tk.ts);

        // 1) Open position exit checks (mirrors processTick -> evaluateOpenExits)
        if (openPos) {
            if (nowMin >= squareOffMin) {
                closeOpen('SQUARE_OFF_TIME', tk.ts, tk.ltp, tk.bid, activeCandle.time);
                continue;
            }
            if (tk.ts > openPos.entryAt) {
                if (targetPts > 0 && tk.ltp >= openPos.entryPrice + targetPts) {
                    closeOpen('PROFIT_TARGET_HIT', tk.ts, tk.ltp, tk.bid, activeCandle.time);
                    continue;
                }
                const stopPrice = round2(openPos.entryPrice - stopBufferPts);
                if (tk.ltp <= stopPrice) {
                    closeOpen('INITIAL_STOP', tk.ts, tk.ltp, tk.bid, activeCandle.time);
                    continue;
                }
            }
            continue;
        }

        // 2) Flat entry checks (mirrors evaluateLegOnCandle for CANDLE_GREEN_TICK)
        if (nowMin < startMin || nowMin >= noEntryMin || nowMin >= squareOffMin) continue;
        if (entriesToday >= maxEntriesPerDay) continue;
        if (!allowSameCandleReentry && lastExitedCandleTime === activeCandle.time) continue;
        if (reentryDelaySec > 0 && lastExitAt != null && (tk.ts - lastExitAt) < reentryDelaySec * 1000) continue;

        // Approved green signal: original 1m candle close > open
        if (activeCandle.close > activeCandle.open) {
            const fillPrice = tk.ask || tk.ltp;
            openPos = {
                entryAt: tk.ts,
                entryPrice: fillPrice,
                quantity
            };
            entriesToday += 1;
        }
    }

    // Check square-off during trailing simulated time (end = lastTickTs + 61s)
    if (openPos && simEndMs >= squareOffEpochMs && lastLtp > 0) {
        const sqBucket = Math.floor(squareOffEpochMs / 60_000) * 60;
        closeOpen('SQUARE_OFF_TIME', squareOffEpochMs, lastLtp, lastBid, sqBucket);
    }

    // If still open at end of recording, mark-to-market at lastLtp
    if (openPos) {
        const grossPnl = round2((lastLtp - openPos.entryPrice) * openPos.quantity);
        const buyChg = independentOrderCharges('BUY', openPos.entryPrice, openPos.quantity);
        trades.push({
            entryAt: openPos.entryAt,
            entryIst: istClockMs(openPos.entryAt),
            entryPrice: openPos.entryPrice,
            exitAt: null,
            exitIst: null,
            exitPrice: null,
            exitReason: null,
            quantity: openPos.quantity,
            grossPnl,
            charges: buyChg,
            netPnl: round2(grossPnl - buyChg),
            open: true,
            lastPrice: lastLtp
        });
    }

    const grossPnl = round2(trades.reduce((s, t) => s + Number(t.grossPnl || 0), 0));
    const charges = round2(trades.reduce((s, t) => s + Number(t.charges || 0), 0));
    const netPnl = round2(trades.reduce((s, t) => s + Number(t.netPnl || 0), 0));

    return {
        trades,
        summary: { trades: trades.length, grossPnl, charges, netPnl }
    };
}

export function compareEngineVsOracle(expectedTrades, engineTrades) {
    const diffs = [];
    if (expectedTrades.length !== engineTrades.length) {
        diffs.push(`Trade count mismatch: oracle=${expectedTrades.length} vs engine=${engineTrades.length}`);
    }
    const len = Math.min(expectedTrades.length, engineTrades.length);
    for (let i = 0; i < len; i += 1) {
        const e = expectedTrades[i];
        const a = engineTrades[i];
        if (e.entryAt !== a.entryAt) diffs.push(`Trade #${i + 1} entryAt: oracle=${e.entryAt} (${e.entryIst}) vs engine=${a.entryAt}`);
        if (round2(e.entryPrice) !== round2(a.entryPrice)) diffs.push(`Trade #${i + 1} entryPrice: oracle=${e.entryPrice} vs engine=${a.entryPrice}`);
        if (e.open !== a.open) diffs.push(`Trade #${i + 1} open: oracle=${e.open} vs engine=${a.open}`);
        if (e.exitAt !== a.exitAt) diffs.push(`Trade #${i + 1} exitAt: oracle=${e.exitAt} vs engine=${a.exitAt}`);
        if (round2(e.exitPrice || 0) !== round2(a.exitPrice || 0)) diffs.push(`Trade #${i + 1} exitPrice: oracle=${e.exitPrice} vs engine=${a.exitPrice}`);
        if (e.exitReason !== a.exitReason) diffs.push(`Trade #${i + 1} exitReason: oracle=${e.exitReason} vs engine=${a.exitReason}`);
        if (e.quantity !== a.quantity) diffs.push(`Trade #${i + 1} quantity: oracle=${e.quantity} vs engine=${a.quantity}`);
        if (Math.abs((e.grossPnl || 0) - (a.grossPnl || 0)) > 0.02) diffs.push(`Trade #${i + 1} grossPnl: oracle=${e.grossPnl} vs engine=${a.grossPnl}`);
        if (Math.abs((e.charges || 0) - (a.charges || 0)) > 0.05) diffs.push(`Trade #${i + 1} charges: oracle=${e.charges} vs engine=${a.charges}`);
        if (Math.abs((e.netPnl || 0) - (a.netPnl || 0)) > 0.05) diffs.push(`Trade #${i + 1} netPnl: oracle=${e.netPnl} vs engine=${a.netPnl}`);
    }
    return { exactMatch: diffs.length === 0, diffs };
}

export function loadRawTickRecording(filePath) {
    const lines = readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
    const ticks = [];
    for (const line of lines) {
        const row = JSON.parse(line);
        if (row.type || !(Number(row.ltp) > 0)) continue;
        ticks.push(row);
    }
    const first = ticks[0];
    return {
        symbol: first.sym,
        token: String(first.tok || ''),
        exchange: first.ex || 'NFO',
        exchangeType: first.xt ?? 2,
        source: 'raw-live-ticks',
        day: new Date(Number(first.rt) + IST_OFFSET_MS).toISOString().slice(0, 10),
        ticks
    };
}

export function loadCachedDayRecording(filePath, targetDay = '2026-12-18') {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    const symbol = String(parsed.symbol || '').toUpperCase();
    const token = String(parsed.symboltoken || '');
    const exchange = String(parsed.exchange || 'NFO');
    const dayBars = (parsed.candles || [])
        .filter((c) => new Date(Number(c.time) * 1000 + IST_OFFSET_MS).toISOString().slice(0, 10) === targetDay)
        .sort((a, b) => a.time - b.time);
    const inst = { symbol, token, exchange, exchangeType: 2 };
    return {
        ...inst,
        source: 'cached-1m-bars',
        day: targetDay,
        barCount: dayBars.length,
        ticks: candlesToTicks(dayBars, inst)
    };
}

export async function runComparisonForDataset(dataset, {
    stopBuffers = [0, 2, 5],
    targetPts = 15,
    lotSize = 65,
    maxEntriesPerDay = 20,
    reentryDelaySec = 0,
    startTime = '09:15',
    noNewEntriesAfter = '15:00',
    squareOffTime = '15:15'
} = {}) {
    const results = [];
    for (const stopBufferPts of stopBuffers) {
        const workDir = mkdtempSync(path.join(os.tmpdir(), `p6-proof-${dataset.symbol}-b${stopBufferPts}-`));
        try {
            const rule = {
                id: `proof-${dataset.symbol}-b${stopBufferPts}`,
                name: `Proof ${dataset.symbol} buf=${stopBufferPts}`,
                enabled: true,
                tradingsymbol: dataset.symbol,
                symboltoken: dataset.token,
                exchange: dataset.exchange,
                signalSource: 'CONTRACT',
                lots: 1,
                maxEntriesPerDay,
                reentryDelaySec,
                allowSameCandleReentry: false,
                schedule: {
                    startTime,
                    noNewEntriesAfter,
                    squareOffTime
                },
                entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0 },
                haHold: { stopBufferPts, targetPts }
            };
            const replay = await runReplay({
                ticks: dataset.ticks,
                haHoldRules: [rule],
                haHoldSettings: {
                    allowSameContractAcrossStrategies: false,
                    risk: { sl_enabled: false, ctc_enabled: false, pl_enabled: false }
                },
                instruments: [{
                    symbol: dataset.symbol,
                    token: dataset.token,
                    exchange: dataset.exchange,
                    exchangeType: dataset.exchangeType,
                    lotSize,
                    name: 'NIFTY',
                    instrumentType: 'OPTIDX'
                }],
                workDir
            });
            const lastPrice = Number(replay.lastPrices?.[dataset.symbol] || 0);
            const engineTrades = pairTrades(replay.haHoldTradeLog, lastPrice);
            const oracle = independentAlgo2Oracle({
                ticks: dataset.ticks,
                quantity: lotSize,
                stopBufferPts,
                targetPts,
                maxEntriesPerDay,
                reentryDelaySec,
                allowSameCandleReentry: false,
                startTime,
                noNewEntriesAfter,
                squareOffTime
            });
            const comparison = compareEngineVsOracle(oracle.trades, engineTrades);
            const engineGross = round2(engineTrades.reduce((s, t) => s + Number(t.grossPnl || 0), 0));
            const engineCharges = round2(engineTrades.reduce((s, t) => s + Number(t.charges || 0), 0));
            const engineNet = round2(engineTrades.reduce((s, t) => s + Number(t.netPnl || 0), 0));
            results.push({
                symbol: dataset.symbol,
                source: dataset.source,
                day: dataset.day,
                tickCount: dataset.ticks.length,
                stopBufferPts,
                targetPts,
                engineTrades,
                oracleTrades: oracle.trades,
                exactMatch: comparison.exactMatch,
                diffs: comparison.diffs,
                engineSummary: { trades: engineTrades.length, grossPnl: engineGross, charges: engineCharges, netPnl: engineNet },
                oracleSummary: oracle.summary
            });
        } finally {
            rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
    }
    return results;
}

export async function runAllPhase6Proofs() {
    const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const datasets = [
        loadRawTickRecording(path.join(backendDir, '.data', 'ticks', 'NIFTY22DEC2625800CE-2026-12-18.jsonl')),
        loadCachedDayRecording(path.join(backendDir, '.cache', 'candle-history', 'NFO_58666_ONE_MINUTE.json'), '2026-12-18'),
        loadCachedDayRecording(path.join(backendDir, '.cache', 'candle-history', 'NFO_58667_ONE_MINUTE.json'), '2026-12-18')
    ];
    const all = [];
    for (const ds of datasets) {
        const res = await runComparisonForDataset(ds, { stopBuffers: [0, 2, 5], targetPts: 15, lotSize: 65 });
        all.push(...res);
    }
    return all;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    const results = await runAllPhase6Proofs();
    console.log('\n=== PHASE 6 STOP BUFFER SENSITIVITY & ORACLE PARITY ===');
    console.table(results.map((r) => ({
        Contract: r.symbol,
        Source: r.source,
        Ticks: r.tickCount,
        Buffer: r.stopBufferPts,
        Trades: r.engineSummary.trades,
        'Gross P&L (INR)': r.engineSummary.grossPnl,
        'Charges (INR)': r.engineSummary.charges,
        'Net P&L (INR)': r.engineSummary.netPnl,
        'Oracle Match': r.exactMatch ? '100% EXACT' : `DIFF (${r.diffs.length})`
    })));
    for (const r of results) {
        if (!r.exactMatch) {
            console.error(`MISMATCH in ${r.symbol} buffer=${r.stopBufferPts}:`, r.diffs);
            process.exitCode = 1;
        }
    }
    console.log('\n=== TRADE-BY-TRADE DETAIL (stopBufferPts = 2) ===');
    for (const r of results.filter((x) => x.stopBufferPts === 2)) {
        console.log(`\n--- ${r.symbol} (${r.source}, ${r.day}, ${r.tickCount} ticks) ---`);
        console.table(r.engineTrades.map((t, idx) => ({
            '#': idx + 1,
            'Entry IST': istClockMs(t.entryAt),
            'Entry Px': t.entryPrice,
            'Exit IST': t.exitAt ? istClockMs(t.exitAt) : 'OPEN',
            'Exit Px': t.exitPrice ?? t.lastPrice,
            'Exit Reason': t.exitReason || 'OPEN',
            Qty: t.quantity,
            'Gross (INR)': t.grossPnl,
            'Charges (INR)': t.charges,
            'Net (INR)': t.netPnl,
            'vs Oracle': r.oracleTrades[idx]?.entryPrice === t.entryPrice && r.oracleTrades[idx]?.exitPrice === t.exitPrice && r.oracleTrades[idx]?.exitReason === t.exitReason ? 'EXACT' : 'DIFF'
        })));
    }
}
