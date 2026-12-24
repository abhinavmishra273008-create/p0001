// Replay Lab: run the real Algo 1 / Algo 2 (HA Hold) engines over a recording.
//
// A recording is either live ticks (.data/ticks/<SYMBOL>-<date>.jsonl, from the tick
// recorder) or a chart snapshot (.data/recordings/*.json, 1-minute candles only). Snapshot
// candles are turned into ticks (open -> low/high -> high/low -> close per minute), so those
// results are approximate; tick recordings replay exactly what arrived.
//
// Each algo runs alone in its own worker thread (replayWorker.js) on a simulated clock, in
// paper mode, with the rule moved onto the recorded symbol. A worker has its own Date, so the
// simulated time never reaches the live engine running in the server's thread.
import { Worker } from 'node:worker_threads';
import { readFile } from 'node:fs/promises';
import { readTickFile } from '../stream/tickRecorder.js';
import { toEpochMs } from '../stream/candleAggregator.js';
import { calculateOrderCharges, calculateRoundTripPnl } from '../../../shared/charges.js';

const IST_OFFSET_MS = 19_800_000;
const SEED_BARS = 400;
const WORKER_TIMEOUT_MS = 5 * 60_000;
const MAX_EVENTS = 400;

export const istDayOfMs = (ms) => new Date(Number(ms) + IST_OFFSET_MS).toISOString().slice(0, 10);
const istDayOfSec = (sec) => istDayOfMs(Number(sec) * 1000);
const round2 = (n) => Math.round(Number(n) * 100) / 100;

/** Arrival time of a recorded tick (ms): receive time, else the exchange time. */
const tickMs = (t) => Number(t?.rt) || toEpochMs(t?.et) || 0;

/**
 * Ticks for the replay from 1-minute candles: per minute open (+1 s), then low and high
 * (green bar) or high and low (red bar) at +15 s / +35 s, then close at +58 s.
 */
export function candlesToTicks(candles, inst) {
    const ticks = [];
    let cum = 0;
    for (const bar of candles) {
        const t0 = Number(bar.time) * 1000;
        const green = Number(bar.close) >= Number(bar.open);
        const path = green
            ? [[1_000, bar.open], [15_000, bar.low], [35_000, bar.high], [58_000, bar.close]]
            : [[1_000, bar.open], [15_000, bar.high], [35_000, bar.low], [58_000, bar.close]];
        const vol = Math.max(0, Number(bar.volume) || 0);
        path.forEach(([offset, price]) => {
            cum += Math.round(vol / 4);
            const at = t0 + offset;
            ticks.push({ rt: at, et: at, ltp: round2(price), v: cum, sym: inst.symbol, tok: String(inst.token || ''), ex: inst.exchange || 'NSE', xt: inst.exchangeType ?? 1 });
        });
    }
    return ticks;
}

/**
 * The ticks to replay from one recording file. Tick files hold one symbol and one day; a
 * snapshot is replayed on its latest day, its earlier candles becoming past history.
 * Returns { symbol, token, exchange, exchangeType, source, day, ticks, seedBars }.
 */
export async function loadRecordingForReplay({ type, filePath, instrumentFor = () => null }) {
    if (type === 'ticks') {
        const all = (await readTickFile(filePath)).filter((t) => tickMs(t) > 0);
        if (all.length === 0) throw new Error('This recording has no ticks.');
        // One symbol per file; keep the one most ticks belong to.
        const counts = new Map();
        for (const t of all) counts.set(t.sym, (counts.get(t.sym) || 0) + 1);
        const symbol = Array.from(counts.entries()).sort((a, b) => b[1] - a[1])[0][0];
        const ticks = all.filter((t) => t.sym === symbol).sort((a, b) => tickMs(a) - tickMs(b));
        const first = ticks[0];
        const ref = instrumentFor(symbol) || {};
        return {
            symbol,
            token: String(first.tok || ref.token || ''),
            exchange: first.ex || ref.exchange || 'NSE',
            exchangeType: first.xt ?? ref.exchangeType ?? 1,
            source: 'ticks',
            day: istDayOfMs(tickMs(first)),
            ticks,
            seedBars: []
        };
    }
    const parsed = JSON.parse(await readFile(filePath, 'utf8'));
    const symbol = String(parsed?.symbol || '').toUpperCase();
    const candles = (Array.isArray(parsed?.candles) ? parsed.candles : [])
        .filter((c) => Number.isFinite(Number(c?.time)) && Number(c?.open) > 0 && Number(c?.close) > 0)
        .sort((a, b) => a.time - b.time);
    if (!symbol || candles.length === 0) throw new Error('This snapshot has no candles.');
    const ref = instrumentFor(symbol) || {};
    const inst = { symbol: ref.symbol || symbol, token: String(ref.token || ''), exchange: ref.exchange || 'NSE', exchangeType: ref.exchangeType ?? 1 };
    const day = istDayOfSec(candles[candles.length - 1].time);
    const dayBars = candles.filter((c) => istDayOfSec(c.time) === day);
    return {
        ...inst,
        source: 'candles',
        day,
        ticks: candlesToTicks(dayBars, inst),
        seedBars: candles.filter((c) => istDayOfSec(c.time) !== day).slice(-SEED_BARS)
    };
}

/** A saved rule moved onto the recorded symbol: a single-leg rule on that contract's own candles. */
export function ruleForRecording(rule, inst) {
    const { resolvedContracts, ...rest } = rule || {};
    return {
        ...rest,
        enabled: true,
        accountId: null,
        tradingsymbol: inst.symbol,
        symboltoken: String(inst.token || ''),
        exchange: inst.exchange || 'NSE',
        signalSource: 'CONTRACT',
        strikeSelection: { ...(rule?.strikeSelection || {}), enabled: false }
    };
}

/**
 * Pair a strategy's trade log into trades: each BUY with the next SELL of the same leg.
 * A BUY with no SELL is still open at the end of the recording (valued at `lastPrice`).
 */
export function pairTrades(tradeLog, lastPrice = 0) {
    const trades = [];
    const open = new Map();
    for (const row of Array.isArray(tradeLog) ? tradeLog : []) {
        const key = String(row?.tradeId || row?.legKey || row?.ruleId || '');
        if (row?.side === 'BUY') {
            const fillPx = Number(row.fillPrice ?? row.price) || 0;
            const trade = {
                tradeId: row.tradeId || null,
                legKey: row.legKey || key,
                symbol: row.symbol,
                entryAt: Number(row.fillAt ?? row.time),
                triggerAt: row.triggerAt ?? null,
                orderSentAt: row.orderSentAt ?? null,
                triggerPrice: row.triggerPrice ?? null,
                entryPrice: fillPx,
                slippage: row.slippage ?? null,
                quantity: Number(row.quantity) || 0,
                entryReason: row.reason || 'ENTRY',
                exitAt: null,
                exitPrice: null,
                exitReason: null,
                exitPhase: null,
                pnl: null,
                open: true
            };
            open.set(key, trade);
            trades.push(trade);
        } else if (row?.side === 'SELL' && open.has(key)) {
            const trade = open.get(key);
            open.delete(key);
            const rawExit = row.fillPrice ?? row.price;
            const hasExit = rawExit !== 'UNKNOWN' && Number.isFinite(Number(rawExit)) && Number(rawExit) > 0;
            trade.exitAt = Number(row.fillAt ?? row.time);
            trade.exitPrice = hasExit ? Number(rawExit) : null;
            trade.exitReason = row.exitReason || row.reason || 'EXIT';
            trade.exitPhase = row.phase || null;
            if (hasExit) {
                const rt = calculateRoundTripPnl({ buyPrice: trade.entryPrice, sellPrice: trade.exitPrice, quantity: trade.quantity });
                trade.pnl = rt.grossPnl;
                trade.grossPnl = rt.grossPnl;
                trade.charges = rt.charges;
                trade.netPnl = rt.netPnl;
            } else {
                trade.pnl = null;
                trade.grossPnl = null;
                trade.charges = null;
                trade.netPnl = null;
            }
            trade.open = false;
        }
    }
    for (const trade of open.values()) {
        trade.lastPrice = Number(lastPrice) || trade.entryPrice;
        const gross = round2((trade.lastPrice - trade.entryPrice) * trade.quantity);
        const buyChg = calculateOrderCharges({ side: 'BUY', price: trade.entryPrice, quantity: trade.quantity }).total;
        trade.pnl = gross;
        trade.grossPnl = gross;
        trade.charges = buyChg;
        trade.netPnl = round2(gross - buyChg);
    }
    return trades;
}

/** The parts of a replay run the Replay Lab shows, for one algo. */
export function summarizeReplay(result, { algo, symbol }) {
    const lastPrice = Number(result?.lastPrices?.[symbol] || 0);
    if (algo === 'haHold') {
        return {
            algo,
            trades: pairTrades(result.haHoldTradeLog, lastPrice),
            events: (result.haHoldDecisions || []).slice(-MAX_EVENTS).map((d) => ({
                at: d.ts, action: d.decision, reason: d.reason, price: d.ltp,
                initialPoint: d.initialPoint ?? null, stopPrice: d.stopPrice ?? null, targetPrice: d.targetPrice ?? null
            })),
            riskEvents: (result.riskEvents || []).slice(0, 100),
            stats: result.stats || {}
        };
    }
    const decisions = (result?.decisions || []).filter((d) => d.action !== 'SKIP' || d.reason !== 'HISTORY_NOT_LOADED');
    return {
        algo,
        trades: pairTrades(result.algo1TradeLog, lastPrice),
        events: decisions.slice(-MAX_EVENTS).map((d) => ({
            at: d.at, action: d.action, reason: d.reason, price: d.price ?? d.candle?.close ?? null,
            result: d.result ?? null, candleTime: d.candle?.time ?? null
        })),
        riskEvents: (result.riskEvents || []).slice(0, 100),
        stats: result.stats || {}
    };
}

/** Run one replay in a worker thread; resolves with its summary. */
export function runReplayInWorker(job, { timeoutMs = WORKER_TIMEOUT_MS } = {}) {
    return new Promise((resolve, reject) => {
        const worker = new Worker(new URL('./replayWorker.js', import.meta.url), { workerData: job });
        let settled = false;
        const finish = (fn, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            fn(value);
        };
        const timer = setTimeout(() => {
            void worker.terminate();
            finish(reject, new Error(`Replay took longer than ${Math.round(timeoutMs / 1000)} s and was stopped.`));
        }, timeoutMs);
        worker.once('message', (msg) => {
            if (msg?.ok) finish(resolve, msg.summary);
            else finish(reject, new Error(msg?.error || 'Replay failed'));
        });
        worker.once('error', (error) => finish(reject, error));
        worker.once('exit', (code) => {
            if (code !== 0) finish(reject, new Error(`Replay stopped unexpectedly (exit code ${code}).`));
        });
    });
}

/**
 * Replay one recording through each chosen algo (each alone, in parallel).
 * `algo1Rule` / `haHoldRule`: a saved rule (or a default one), or null to skip that algo.
 */
export async function runRecordingBacktest({
    recording,
    algo1Rule = null,
    haHoldRule = null,
    settings = {},
    haHoldSettings = null,
    instrument = null,
    seedBars = [],
    capital = null,
    timeoutMs = WORKER_TIMEOUT_MS,
    run = runReplayInWorker
}) {
    const inst = {
        symbol: recording.symbol,
        token: recording.token,
        exchange: recording.exchange,
        exchangeType: recording.exchangeType,
        lotSize: Math.max(1, Number(instrument?.lotSize) || 1),
        name: instrument?.name || recording.symbol,
        instrumentType: instrument?.instrumentType || '',
        expiry: instrument?.expiry || '',
        strike: instrument?.strike ?? null
    };
    const firstMs = tickMs(recording.ticks[0]);
    const firstBucket = Math.floor(firstMs / 60_000) * 60;
    const seed = [...(recording.seedBars || []), ...(seedBars || [])]
        .filter((b) => Number(b?.time) < firstBucket)
        .sort((a, b) => a.time - b.time);
    const seedHistory = seed.length ? { [inst.symbol]: dedupeBars(seed).slice(-SEED_BARS) } : null;
    const base = {
        ticks: recording.ticks,
        settings,
        instruments: [inst],
        seedHistory,
        capital: Number(capital) > 0 ? Number(capital) : null,
        symbol: inst.symbol
    };
    const jobs = [];
    if (algo1Rule) {
        jobs.push(run({ ...base, algo: 'algo1', rules: [ruleForRecording(algo1Rule, inst)], haHoldRules: [] }, { timeoutMs }));
    } else jobs.push(Promise.resolve(null));
    if (haHoldRule) {
        jobs.push(run({ ...base, algo: 'haHold', rules: [], haHoldRules: [ruleForRecording(haHoldRule, inst)], haHoldSettings }, { timeoutMs }));
    } else jobs.push(Promise.resolve(null));
    const [algo1, haHold] = await Promise.all(jobs);
    return {
        symbol: inst.symbol,
        day: recording.day,
        source: recording.source,
        ticks: recording.ticks.length,
        from: firstMs,
        until: tickMs(recording.ticks[recording.ticks.length - 1]),
        lotSize: inst.lotSize,
        seededBars: seedHistory ? seedHistory[inst.symbol].length : 0,
        capital: Number(capital) > 0 ? Number(capital) : null,
        algo1,
        haHold
    };
}

function dedupeBars(bars) {
    const map = new Map();
    for (const b of bars) map.set(Number(b.time), { time: Number(b.time), open: Number(b.open), high: Number(b.high), low: Number(b.low), close: Number(b.close), volume: Number(b.volume) || 0 });
    return Array.from(map.values()).sort((a, b) => a.time - b.time);
}
