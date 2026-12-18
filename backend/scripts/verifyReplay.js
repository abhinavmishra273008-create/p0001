#!/usr/bin/env node
// Independent check of a tick replay. Imports NO production code: it rebuilds every 1-minute
// candle from the raw tick file and re-derives every entry / exit straight from the written
// rules, then compares both with what the replay (the live code) produced.
//
//   node scripts/verifyReplay.js --ticks <file.jsonl> [--ticks ...] --rules <rules.json> --result <dir>/result.json
//
// Rules it can derive on its own: single-instrument candle-chart rules with entry
// CANDLE_GREEN_TICK / CANDLE_GREEN_CLOSE, exit CANDLE_RED_TICK_START / CANDLE_RED_CLOSE /
// RISK_ONLY, a points buffer, the schedule, re-entry delay, same-candle setting and daily
// limit; no entry filters and risk management off. Others are reported as not checked.
//
// The rule text it implements (from the spec):
//   candle  = ticks bucketed by EXCHANGE time into IST minutes; open = first tick, H/L/C from
//             every tick; volume = growth of the cumulative volume; closed at the minute
//             boundary + 250 ms (clock) or by the next minute's first tick, whichever is first;
//             a tick for a minute that already closed is dropped.
//   colour  = green if close > open + buffer, red if close < open - buffer, else neutral.
//   tick modes act on the first tick that makes the forming candle that colour; close modes
//   act once, at the close, on the closed candle. Exit is checked before entry on every event.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MINUTE = 60_000;
const GRACE = 250;
const CLOSE_CLOCK = 100;
const SCHEDULE_CLOCK = 1_000;
const EPS = 1e-9;

function parseArgs(argv) {
    const out = { ticks: [] };
    for (let i = 2; i < argv.length; i += 1) {
        const key = argv[i].replace(/^--/, '');
        const value = argv[i + 1];
        i += 1;
        if (key === 'ticks') out.ticks.push(value);
        else out[key] = value;
    }
    return out;
}

async function readTicks(file) {
    const out = [];
    for (const line of (await readFile(file, 'utf8')).split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
            const t = JSON.parse(line);
            if (Number(t.ltp) > 0 && t.sym) out.push(t);
        } catch { /* skip */ }
    }
    return out;
}

/** Exchange stamp in epoch ms (seconds and microseconds are converted). */
function stampMs(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return 0;
    if (n < 1e11) return Math.floor(n * 1000);
    if (n > 1e14) return Math.floor(n / 1000);
    return Math.floor(n);
}
const istMinutes = (ms) => Math.floor(((ms + 19_800_000) % 86_400_000) / MINUTE);
const hhmm = (s) => { const [h, m] = String(s).split(':').map(Number); return h * 60 + m; };
const istClock = (ms) => new Date(ms + 19_800_000).toISOString().slice(11, 23);
const colour = (c, buffer = 0) => (c.close > c.open + buffer + EPS ? 'green' : c.close < c.open - buffer - EPS ? 'red' : 'neutral');

function supported(rule) {
    const why = [];
    if (rule.strikeSelection?.enabled) why.push('strike selection');
    if ((rule.entryFilters || []).some((f) => f.enabled !== false)) why.push('entry filters');
    if (!['candle', 'bar', undefined].includes(rule.chartType)) why.push(`chart type ${rule.chartType}`);
    if (!['CANDLE_GREEN_TICK', 'CANDLE_GREEN_CLOSE'].includes(rule.entryTrigger?.mode)) why.push(`entry ${rule.entryTrigger?.mode}`);
    if (!['CANDLE_RED_TICK_START', 'CANDLE_RED_CLOSE', 'RISK_ONLY'].includes(rule.exitTrigger?.mode)) why.push(`exit ${rule.exitTrigger?.mode}`);
    return why;
}

/** Walk the day: rebuild candles and run every rule's state machine on the same event order. */
export function derive(ticks, rules) {
    const ordered = ticks.map((t, i) => ({ ...t, rt: Number(t.rt ?? t.et), i })).sort((a, b) => (a.rt - b.rt) || (a.i - b.i));
    const candles = [];
    const active = new Map(); // symbol -> candle (insertion order = close order)
    const lastFinal = new Map();
    const cumVol = new Map();
    const lastLtp = new Map();
    let offset = 0;
    let offsetSeen = false;

    const legs = rules.map((rule) => ({
        rule,
        symbol: String(rule.tradingsymbol || '').toUpperCase(),
        state: 'WAITING',
        entries: 0,
        lastExitAt: null,
        lastExitCandle: null,
        orders: [],
        buffer: Math.max(0, Number(rule.entryTrigger?.tickBufferPoints || 0)),
        sched: {
            start: hhmm(rule.schedule?.startTime || '09:20'),
            noEntry: hhmm(rule.schedule?.noNewEntryAfter || '14:45'),
            squareOff: hhmm(rule.schedule?.squareOffTime || '15:15')
        },
        delayMs: Math.max(0, Number(rule.reentryDelaySec ?? (rule.entryTrigger?.mode === 'IMMEDIATE' ? 30 : 0))) * 1000,
        maxEntries: Math.max(0, Number(rule.maxEntriesPerDay || 0))
    }));

    const order = (leg, side, at, price, reason, candleTime) => leg.orders.push({ side, at, price, reason, candleTime });

    const onCandleEvent = (symbol, c, tickMode, t) => {
        for (const leg of legs) {
            if (leg.symbol !== symbol) continue;
            const m = istMinutes(t);
            const { start, noEntry, squareOff } = leg.sched;
            if (leg.state === 'IN') {
                if (m >= squareOff) {
                    order(leg, 'SELL', t, c.close, 'SQUARE_OFF_TIME', c.time);
                    leg.state = 'SQUARED';
                    continue;
                }
                const mode = leg.rule.exitTrigger.mode;
                const red = colour(c, Math.max(0, Number(leg.rule.exitTrigger?.tickBufferPoints || 0))) === 'red';
                const fires = red && ((mode === 'CANDLE_RED_TICK_START' && tickMode) || (mode === 'CANDLE_RED_CLOSE' && !tickMode));
                if (!fires) continue;
                order(leg, 'SELL', t, c.close, 'ALGO_EXIT_TRIGGER', c.time);
                leg.state = 'SCANNING';
                leg.lastExitAt = t;
                leg.lastExitCandle = c.time;
                // falls through: the same event is checked for an entry
            }
            if (m >= squareOff) { leg.state = 'SQUARED'; continue; }
            if (leg.state === 'SQUARED') continue;
            if (m < start) { leg.state = 'WAITING'; continue; }
            if (m >= noEntry) { leg.state = 'NO_NEW'; continue; }
            if (leg.state === 'WAITING' || leg.state === 'NO_NEW') leg.state = 'SCANNING';
            if (leg.state !== 'SCANNING') continue;
            if (leg.maxEntries > 0 && leg.entries >= leg.maxEntries) continue;
            const mode = leg.rule.entryTrigger.mode;
            const green = colour(c, leg.buffer) === 'green';
            const fires = green && ((mode === 'CANDLE_GREEN_TICK' && tickMode) || (mode === 'CANDLE_GREEN_CLOSE' && !tickMode));
            if (!fires) continue;
            if (leg.lastExitAt != null && leg.delayMs > 0 && t - leg.lastExitAt < leg.delayMs) continue;
            if (!leg.rule.allowSameCandleReentry && leg.lastExitCandle === c.time) continue;
            order(leg, 'BUY', t, c.close, 'ENTRY', c.time);
            leg.state = 'IN';
            leg.entries += 1;
        }
    };

    const close = (symbol, c, t, by) => {
        active.delete(symbol);
        lastFinal.set(symbol, c.time);
        const done = { ...c, closedAt: t, closedBy: by };
        candles.push(done);
        onCandleEvent(symbol, done, false, t);
    };

    const scheduleStep = (t) => {
        const m = istMinutes(t);
        for (const leg of legs) {
            const { start, noEntry, squareOff } = leg.sched;
            if (leg.state === 'IN') {
                if (m >= squareOff) {
                    order(leg, 'SELL', t, lastLtp.get(leg.symbol), 'SQUARE_OFF_TIME', null);
                    leg.state = 'SQUARED';
                }
                continue;
            }
            if (m >= squareOff) leg.state = 'SQUARED';
            else if (leg.state === 'SQUARED') continue;
            else if (m < start) leg.state = 'WAITING';
            else if (m >= noEntry) leg.state = 'NO_NEW';
            else if (leg.state === 'WAITING' || leg.state === 'NO_NEW') leg.state = 'SCANNING';
        }
    };

    const first = ordered.length ? Math.floor(ordered[0].rt / 1000) * 1000 - 1000 : 0;
    let nextClose = Math.ceil(first / CLOSE_CLOCK) * CLOSE_CLOCK;
    let nextSched = Math.ceil(first / SCHEDULE_CLOCK) * SCHEDULE_CLOCK;
    const advance = (target) => {
        for (;;) {
            const t = Math.min(nextClose, nextSched);
            if (t > target) return;
            if (t === nextClose) {
                for (const [symbol, c] of Array.from(active)) {
                    if (t - offset >= c.time * 1000 + MINUTE + GRACE) close(symbol, c, t, 'clock');
                }
                nextClose += CLOSE_CLOCK;
            }
            if (t === nextSched) {
                scheduleStep(t);
                nextSched += SCHEDULE_CLOCK;
            }
        }
    };

    for (const tk of ordered) {
        advance(tk.rt);
        const symbol = tk.sym;
        const ltp = Number(tk.ltp);
        lastLtp.set(symbol, ltp);
        const et = stampMs(tk.et);
        const bucketMs = Math.floor((et || tk.rt) / MINUTE) * MINUTE;
        const bucket = bucketMs / 1000;
        // volume: growth of the cumulative volume
        let inc = 0;
        if (tk.v != null) {
            const prev = cumVol.get(symbol);
            if (prev === undefined) cumVol.set(symbol, Number(tk.v));
            else if (Number(tk.v) > prev) { inc = Number(tk.v) - prev; cumVol.set(symbol, Number(tk.v)); }
        }
        if (et) {
            const off = tk.rt - et;
            if (Math.abs(off) < 3_600_000) {
                if (!offsetSeen || off < offset) offset = off;
                else offset += (off - offset) * 0.1;
                offsetSeen = true;
            }
        }
        const cur = active.get(symbol);
        const fin = lastFinal.get(symbol);
        if (fin != null && bucket <= fin && (!cur || bucket < cur.time)) continue; // late tick: dropped
        if (!cur) {
            const c = { symbol, time: bucket, open: ltp, high: ltp, low: ltp, close: ltp, volume: inc };
            active.set(symbol, c);
            onCandleEvent(symbol, { ...c }, true, tk.rt);
        } else if (bucket === cur.time) {
            cur.high = Math.max(cur.high, ltp);
            cur.low = Math.min(cur.low, ltp);
            cur.close = ltp;
            cur.volume += inc;
            onCandleEvent(symbol, { ...cur }, true, tk.rt);
        } else if (bucket > cur.time) {
            close(symbol, cur, tk.rt, 'tick');
            const c = { symbol, time: bucket, open: ltp, high: ltp, low: ltp, close: ltp, volume: inc };
            active.set(symbol, c);
            onCandleEvent(symbol, { ...c }, true, tk.rt);
        }
    }
    return { candles, legs, advance };
}

export function compare(result, ticks, rules, untilMs) {
    const { candles, legs, advance } = derive(ticks, rules);
    advance(untilMs ?? result.stats?.untilMs ?? Infinity);
    const report = { candleChecks: 0, candleMismatches: [], orderChecks: 0, orderMismatches: [], skippedRules: [] };

    const replayCandles = new Map(result.candles.map((c) => [`${c.symbol}:${c.time}`, c]));
    for (const c of candles) {
        report.candleChecks += 1;
        const r = replayCandles.get(`${c.symbol}:${c.time}`);
        const want = { open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume, color: colour(c), closedBy: c.closedBy };
        if (!r) { report.candleMismatches.push({ symbol: c.symbol, ist: istClock(c.time * 1000).slice(0, 5), problem: 'missing in replay', want }); continue; }
        const got = { open: r.open, high: r.high, low: r.low, close: r.close, volume: r.volume, color: r.color, closedBy: r.closedBy };
        const diff = Object.keys(want).filter((k) => (typeof want[k] === 'number' ? Math.abs(want[k] - got[k]) > 1e-6 : want[k] !== got[k]));
        if (diff.length) report.candleMismatches.push({ symbol: c.symbol, ist: istClock(c.time * 1000).slice(0, 5), diff, want, got });
        replayCandles.delete(`${c.symbol}:${c.time}`);
    }
    for (const r of replayCandles.values()) report.candleMismatches.push({ symbol: r.symbol, ist: r.ist, problem: 'extra candle in replay' });

    const expected = [];
    for (const leg of legs) {
        const why = supported(leg.rule);
        if (why.length) { report.skippedRules.push({ id: leg.rule.id, why }); continue; }
        for (const o of leg.orders) expected.push({ ...o, symbol: leg.symbol, rule: leg.rule.id });
    }
    // Per instrument, in order: same side, same time (to the ms of simulated time), same price.
    const checkedSymbols = new Set(legs.filter((l) => !supported(l.rule).length).map((l) => l.symbol));
    for (const symbol of checkedSymbols) {
        const want = expected.filter((o) => o.symbol === symbol);
        const got = result.orders.filter((o) => o.symbol === symbol);
        const n = Math.max(want.length, got.length);
        for (let i = 0; i < n; i += 1) {
            const e = want[i];
            const g = got[i];
            report.orderChecks += 1;
            const same = e && g && e.side === g.side && e.at === g.at && Math.abs(Number(e.price) - Number(g.price)) < 1e-6;
            if (!same) report.orderMismatches.push({ symbol, index: i, expected: e ? { ...e, atIst: istClock(e.at) } : null, replay: g ? { ...g, atIst: istClock(g.at) } : null });
        }
    }
    report.expectedOrders = expected.map((o) => ({ ...o, atIst: istClock(o.at) }));
    return report;
}

async function main() {
    const opt = parseArgs(process.argv);
    if (!opt.ticks.length || !opt.rules || !opt.result) {
        console.error('usage: node scripts/verifyReplay.js --ticks <file.jsonl> [--ticks ...] --rules <rules.json> --result <result.json>');
        process.exit(2);
    }
    const ticks = [];
    for (const f of opt.ticks) ticks.push(...await readTicks(f));
    const rawRules = JSON.parse(await readFile(opt.rules, 'utf8'));
    const rules = Array.isArray(rawRules) ? rawRules : rawRules.rules;
    const result = JSON.parse(await readFile(opt.result, 'utf8'));
    // Order of ticks with equal receive time follows the order of the files, as in the replay.
    const report = compare(result, ticks, rules);
    console.log(`candles: ${report.candleChecks} checked, ${report.candleMismatches.length} mismatched`);
    console.log(`orders:  ${report.orderChecks} checked, ${report.orderMismatches.length} mismatched (side, symbol, time to the ms, price)`);
    if (report.skippedRules.length) console.log('rules not checked:', JSON.stringify(report.skippedRules));
    for (const m of report.candleMismatches.slice(0, 20)) console.log('CANDLE', JSON.stringify(m));
    for (const m of report.orderMismatches.slice(0, 20)) console.log('ORDER ', JSON.stringify(m));
    if (opt.json) {
        const { writeFile } = await import('node:fs/promises');
        await writeFile(opt.json, JSON.stringify(report, null, 2));
    }
    process.exit(report.candleMismatches.length || report.orderMismatches.length ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    await main();
}
