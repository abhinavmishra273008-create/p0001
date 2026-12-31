// Replay Lab: run the real Algo 1 / Algo 2 (HA Hold) engines over a recording.
//
// A recording holds the live ticks of the CE and the PE of Algo 2 (.data/ticks, from the tick recorder;
// older files hold one contract). They are replayed exactly as they arrived, both contracts together.
//
// Each algo runs alone in its own worker thread (replayWorker.js) on a simulated clock, in
// paper mode, with the rule moved onto the recorded contracts. A worker has its own Date, so the
// simulated time never reaches the live engine running in the server's thread.
import { Worker } from 'node:worker_threads';
import { extractOptionMeta, readRecordingBundle } from '../stream/tickRecorder.js';
import { toEpochMs } from '../stream/candleAggregator.js';
import { calculateOrderCharges, calculateRoundTripPnl } from '../../../shared/charges.js';

const IST_OFFSET_MS = 19_800_000;
const SEED_BARS = 400;
const WORKER_TIMEOUT_MS = 5 * 60_000;
const MAX_EVENTS = 800;

export const istDayOfMs = (ms) => new Date(Number(ms) + IST_OFFSET_MS).toISOString().slice(0, 10);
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

/** The ticks of each contract in a recording, in order of arrival: [{ symbol, ticks }], the contract with most ticks first. */
export function recordingLegs(ticks) {
    const legs = new Map();
    for (const tick of ticks) {
        if (!(tickMs(tick) > 0)) continue;
        if (!legs.has(tick.sym)) legs.set(tick.sym, []);
        legs.get(tick.sym).push(tick);
    }
    return Array.from(legs, ([symbol, own]) => ({ symbol, ticks: own.sort((a, b) => tickMs(a) - tickMs(b)) }))
        .sort((a, b) => b.ticks.length - a.ticks.length);
}

/** The 1-minute candles of the ticks of one contract, as the live chart had them. */
export function minuteCandles(ticks) {
    const bars = new Map();
    // Volume of a candle = growth of the day volume, as in the live candles. Ticks are not every trade.
    let dayVolume = null;
    let day = '';
    for (const t of ticks) {
        const ms = toEpochMs(t.et) || tickMs(t);
        const time = Math.floor(ms / 60_000) * 60;
        const price = Number(t.ltp);
        let volume = Number(t.q || 0);
        if (t.v != null) {
            const tickDay = istDayOfMs(ms);
            volume = day === tickDay && dayVolume != null ? Math.max(0, Number(t.v) - dayVolume) : 0;
            dayVolume = day === tickDay ? Math.max(dayVolume ?? 0, Number(t.v)) : Number(t.v);
            day = tickDay;
        }
        const bar = bars.get(time);
        if (!bar) {
            bars.set(time, { time, open: price, high: price, low: price, close: price, volume });
            continue;
        }
        bar.high = Math.max(bar.high, price);
        bar.low = Math.min(bar.low, price);
        bar.close = price;
        bar.volume += volume;
    }
    return Array.from(bars.values()).sort((a, b) => a.time - b.time);
}

/** All ticks of these legs in order of arrival. */
export const ticksInOrder = (legs) => legs.flatMap((leg) => leg.ticks).sort((a, b) => tickMs(a) - tickMs(b));

/**
 * The part of a recording to replay: the chosen contracts, or all of them.
 * Returns { day, ticks, legs: [{ symbol, opt, strike, token, exchange, exchangeType, instrument, ticks }], indexLegs }.
 * `indexLegs` has the recorded index prices in the same form; they are in neither `ticks` nor `legs`.
 */
export async function loadRecordingForReplay({ filePath, instrumentFor = () => null, symbols = null }) {
    const bundle = await readRecordingBundle(filePath);
    const describe = ({ symbol, ticks }) => {
        const [first] = ticks;
        const instrument = instrumentFor(symbol, first);
        return {
            symbol,
            ...extractOptionMeta(first, symbol),
            token: String(first.tok || instrument?.token || ''),
            exchange: first.ex || instrument?.exchange || 'NSE',
            exchangeType: first.xt ?? instrument?.exchangeType ?? 1,
            instrument,
            ticks
        };
    };
    const legs = recordingLegs(bundle.ticks).filter((leg) => !symbols || symbols.includes(leg.symbol)).map(describe);
    if (legs.length === 0) throw new Error('This recording has no ticks.');
    const ticks = ticksInOrder(legs);
    return { day: istDayOfMs(tickMs(ticks[0])), ticks, legs, indexLegs: recordingLegs(bundle.indexTicks).map(describe) };
}

/**
 * A saved rule moved onto the recorded contracts: one rule for each, on that contract's own candles. A CE rule gets only
 * the CE, a PE rule only the PE. When the recording lacks that side, the rule is tested on what there is.
 */
export function rulesForRecording(rule, instruments) {
    const side = rule.strikeSelection?.enabled ? rule.strikeSelection.optionType : 'BOTH';
    const wanted = instruments.filter((inst) => side === 'BOTH' || inst.opt === side);
    return (wanted.length > 0 ? wanted : instruments).map((inst) => ruleForContract(rule, inst));
}

function ruleForContract(rule, inst) {
    const { resolvedContracts, ...rest } = rule;
    return {
        ...rest,
        id: `${rule.id}-${inst.symbol}`,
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
 * A BUY with no SELL is still open at the end of the recording (valued at its price in `lastPrices`).
 */
export function pairTrades(tradeLog, lastPrices = {}) {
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
                initialPoint: row.initialPoint ?? null,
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
        trade.lastPrice = Number(lastPrices[trade.symbol]) || trade.entryPrice;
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
export function summarizeReplay(result, { algo }) {
    const lastPrices = result?.lastPrices || {};
    if (algo === 'haHold') {
        return {
            algo,
            trades: pairTrades(result.haHoldTradeLog, lastPrices),
            events: (result.haHoldDecisions || []).filter((d) => d.action !== 'SKIP' || d.reason !== 'HISTORY_NOT_LOADED').slice(-MAX_EVENTS).map((d) => ({
                at: d.at, symbol: d.symbol ?? null, action: d.action, reason: d.reason, price: d.price ?? d.candle?.close ?? null,
                initialPoint: d.initialPoint ?? null, stopPrice: d.stopPrice ?? null, targetPrice: d.targetPrice ?? null
            })),
            riskEvents: (result.riskEvents || []).slice(0, 100),
            stats: result.stats || {}
        };
    }
    const decisions = (result?.decisions || []).filter((d) => d.action !== 'SKIP' || d.reason !== 'HISTORY_NOT_LOADED');
    return {
        algo,
        trades: pairTrades(result.algo1TradeLog, lastPrices),
        events: decisions.slice(-MAX_EVENTS).map((d) => ({
            at: d.at, symbol: d.symbol ?? null, action: d.action, reason: d.reason, price: d.price ?? d.candle?.close ?? null,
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
 * Past 1-minute candles before the recording (from the disk cache only, no broker call), so that indicators and
 * Heikin-Ashi start from the same bars the chart had.
 */
export async function addSeedBars(recording, historicalCandleService) {
    for (const leg of [...recording.legs, ...recording.indexLegs]) {
        if (!leg.token || !historicalCandleService?.getCandles) continue;
        try {
            const res = await historicalCandleService.getCandles({
                exchange: leg.exchange,
                symboltoken: leg.token,
                interval: 'ONE_MINUTE',
                symbol: leg.symbol,
                allowBroker: false
            });
            leg.seedBars = Array.isArray(res) ? res : (res?.candles || []);
        } catch {
            // played without earlier candles
        }
    }
}

/** The contracts of a recording, and the candles from before it. */
export function replayInstruments(recording) {
    const seedHistory = {};
    const instruments = recording.legs.map(({ symbol, opt, token, exchange, exchangeType, instrument, ticks, seedBars = [] }) => {
        const firstBucket = Math.floor(tickMs(ticks[0]) / 60_000) * 60;
        const seed = dedupeBars(seedBars.filter((bar) => Number(bar?.time) < firstBucket)).slice(-SEED_BARS);
        if (seed.length > 0) seedHistory[symbol] = seed;
        return {
            symbol,
            opt,
            token,
            exchange,
            exchangeType,
            lotSize: Math.max(1, Number(instrument?.lotSize) || 1),
            name: instrument?.name || symbol,
            instrumentType: instrument?.instrumentType || '',
            expiry: instrument?.expiry || '',
            strike: instrument?.strike ?? null
        };
    });
    return { instruments, seedHistory };
}

/**
 * Replay one recording through each chosen algo (each alone, in parallel).
 * `recording`: from loadRecordingForReplay; a leg can have `seedBars`, 1-minute candles from before the recording.
 * `algo1Rule` / `haHoldRule`: a saved rule (or a default one), or null to skip that algo.
 */
export async function runRecordingBacktest({
    recording,
    algo1Rule = null,
    haHoldRule = null,
    settings = {},
    haHoldSettings = null,
    capital = null,
    timeoutMs = WORKER_TIMEOUT_MS,
    run = runReplayInWorker
}) {
    const { instruments, seedHistory } = replayInstruments(recording);
    const usableCapital = Number(capital) > 0 ? Number(capital) : null;
    const test = async (algo, rule, extra = {}) => {
        if (!rule) return null;
        const moved = rulesForRecording(rule, instruments);
        const job = { ticks: recording.ticks, settings, instruments, seedHistory, capital: usableCapital, algo, rules: [], haHoldRules: [], ...extra };
        job[algo === 'haHold' ? 'haHoldRules' : 'rules'] = moved;
        return { ...(await run(job, { timeoutMs })), symbols: moved.map((r) => r.tradingsymbol) };
    };
    const [algo1, haHold] = await Promise.all([test('algo1', algo1Rule), test('haHold', haHoldRule, { haHoldSettings })]);
    return {
        day: recording.day,
        ticks: recording.ticks.length,
        from: tickMs(recording.ticks[0]),
        until: tickMs(recording.ticks[recording.ticks.length - 1]),
        legs: instruments.map(({ symbol, opt, lotSize }) => ({ symbol, opt, lotSize, seededBars: seedHistory[symbol]?.length || 0 })),
        capital: usableCapital,
        algo1,
        haHold
    };
}

function dedupeBars(bars) {
    const map = new Map();
    for (const b of bars) map.set(Number(b.time), { time: Number(b.time), open: Number(b.open), high: Number(b.high), low: Number(b.low), close: Number(b.close), volume: Number(b.volume) || 0 });
    return Array.from(map.values()).sort((a, b) => a.time - b.time);
}
