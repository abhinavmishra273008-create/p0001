#!/usr/bin/env node
// Replay recorded ticks through the live automation path in PAPER mode (never the broker).
//
//   node scripts/replayTicks.js --ticks .data/ticks/NIFTY22DEC2625750CE-2026-12-16.jsonl \
//        [--ticks <more files>] --rules <rules.json> [--settings <indicator-settings.json>] \
//        [--seed <candle-history cache.json> ...] [--from 09:15] [--until 15:31] --out <dir>
//
// --rules    a JSON array of rules, or an algo-rules.json file ({ rules: [...] })
// --settings indicator settings incl. "risk" (default: built-in defaults, risk off)
// --seed     cached 1-minute candles of earlier days (indicator warm-up), as the chart loads them
// Writes to --out: candles.csv, transitions.csv, decisions.jsonl, orders.csv, result.json, report.txt
import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { readTickFile } from '../src/stream/tickRecorder.js';
import { runReplay, istClock } from '../src/automation/replayEngine.js';
import { AlgoRuleStore } from '../src/accounts/algoRuleStore.js';
import { confirmLogLine, CONFIRM_MODE } from '../src/accounts/signalManager.js';

function parseArgs(argv) {
    const out = { ticks: [], seed: [] };
    for (let i = 2; i < argv.length; i += 1) {
        const a = argv[i];
        if (!a.startsWith('--')) continue;
        const key = a.slice(2);
        const value = argv[i + 1];
        i += 1;
        if (key === 'ticks' || key === 'seed') out[key].push(value);
        else out[key] = value;
    }
    return out;
}

const istDateOf = (ms) => new Date(ms + 19_800_000).toISOString().slice(0, 10);
function istMsOn(date, hhmm) {
    const [h, m] = String(hhmm).split(':').map(Number);
    return Date.parse(`${date}T00:00:00Z`) + ((h * 60 + m) - 330) * 60_000;
}

function csv(rows, columns) {
    const esc = (v) => {
        const s = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    return `${columns.join(',')}\n${rows.map((r) => columns.map((c) => esc(r[c])).join(',')).join('\n')}\n`;
}

export async function replayFiles({ tickFiles, rules, settings = {}, seedFiles = [], from = null, until = null, outDir }) {
    const ticks = [];
    for (const file of tickFiles) ticks.push(...await readTickFile(file));
    if (!ticks.length) throw new Error('No ticks in the given files');
    const day = istDateOf(Math.min(...ticks.map((t) => Number(t.rt))));
    const seedHistory = {};
    for (const file of seedFiles) {
        const record = JSON.parse(await readFile(file, 'utf8'));
        const bars = (record.candles || []).filter((c) => istDateOf(c.time * 1000) < day);
        if (record.symbol && bars.length) seedHistory[record.symbol] = bars;
    }
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'tick-replay-'));
    try {
        const result = await runReplay({
            ticks,
            rules,
            settings,
            workDir,
            seedHistory,
            fromMs: from ? istMsOn(day, from) : null,
            untilMs: until ? istMsOn(day, until) : null
        });
        if (outDir) await writeOutputs(result, outDir, { day, tickFiles, synthetic: tickFiles.some((f) => /SYNTHETIC/i.test(f)) });
        return result;
    } finally {
        await rm(workDir, { recursive: true, force: true });
    }
}

async function writeOutputs(result, outDir, { day, tickFiles, synthetic }) {
    await mkdir(outDir, { recursive: true });
    const candles = result.candles.map((c) => ({ ...c, closedAtIst: istClock(c.closedAt) }));
    await writeFile(path.join(outDir, 'candles.csv'), csv(candles, ['symbol', 'ist', 'open', 'high', 'low', 'close', 'volume', 'color', 'closedBy', 'closedAtIst']));
    const transitions = result.transitions.map((t) => ({ ...t, atIst: istClock(t.at) }));
    await writeFile(path.join(outDir, 'transitions.csv'), csv(transitions, ['atIst', 'legKey', 'from', 'to', 'reason']));
    await writeFile(path.join(outDir, 'decisions.jsonl'), result.decisions.map((d) => JSON.stringify({ atIst: istClock(d.at), ...d })).join('\n') + '\n');
    const orders = result.orders.map((o) => ({ ...o, atIst: istClock(o.at) }));
    await writeFile(path.join(outDir, 'orders.csv'), csv(orders, ['atIst', 'side', 'symbol', 'price', 'quantity', 'status']));
    await writeFile(path.join(outDir, 'result.json'), JSON.stringify(result));
    const lines = [];
    lines.push(`Tick replay ${day} (PAPER)${synthetic ? ' - SYNTHETIC TICKS, NOT MARKET DATA' : ''}`);
    lines.push(`files: ${tickFiles.join(', ')}`);
    lines.push(`ticks fed ${result.stats.ticks}, candles ${result.candles.length}, transitions ${result.transitions.length}, decisions ${result.decisions.length}, orders ${result.orders.length}, candle mismatches ${result.mismatches.length}`);
    const colours = result.candles.reduce((m, c) => ({ ...m, [c.color]: (m[c.color] || 0) + 1 }), {});
    lines.push(`candle colours: ${JSON.stringify(colours)}`);
    const placed = result.decisions.filter((d) => d.action === 'ENTRY' || d.action === 'EXIT');
    const tickLat = placed.filter((d) => d.eventKind === 'tick' && d.latencyMs != null).map((d) => d.latencyMs);
    const closeLag = placed.filter((d) => d.eventKind === 'close' && d.afterBoundaryMs != null).map((d) => d.afterBoundaryMs);
    if (tickLat.length) lines.push(`tick orders: ${tickLat.length}, tick arrival -> order call max ${Math.max(...tickLat)} ms (simulated clock; processing time is not simulated)`);
    const proc = placed.filter((d) => d.processingMs != null).map((d) => d.processingMs).sort((a, b) => a - b);
    if (proc.length) lines.push(`real processing time, event handling start -> order call: median ${proc[Math.floor(proc.length / 2)]} ms, max ${proc[proc.length - 1]} ms`);
    if (closeLag.length) lines.push(`close orders: ${closeLag.length}, minute boundary -> order call min ${Math.min(...closeLag)} ms, max ${Math.max(...closeLag)} ms (250 ms grace + feed delay, 100 ms clock)`);
    const cs = result.stats.confirm;
    if (cs?.evals) {
        lines.push(`indicator + candle confirm checks: ${cs.evals}, real time per check p50 ${cs.p50Ms} ms, p99 ${cs.p99Ms} ms, max ${cs.maxMs} ms (budget ${cs.budgetMs} ms, over ${cs.overBudget}); tracker builds ${cs.rebuilds}; close-time mismatches vs full recompute ${cs.mismatches}`);
    }
    lines.push('');
    lines.push('Entry / exit decisions:');
    for (const d of result.decisions.filter((x) => x.action === 'ENTRY' || x.action === 'EXIT')) {
        if (d.trigger?.mode === CONFIRM_MODE) {
            lines.push(`  ${confirmLogLine(d)} [${d.eventKind}]`);
            continue;
        }
        const c = d.candle ? `candle ${istClock(d.candle.time * 1000).slice(0, 5)} O${d.candle.open} H${d.candle.high} L${d.candle.low} C${d.candle.close}` : 'no candle (clock)';
        lines.push(`  ${istClock(d.at)} ${d.action.padEnd(5)} ${d.legKey} ${d.symbol} @${d.price} ${d.reason} [${d.eventKind}] ${c} -> ${d.result}`);
    }
    const skips = result.decisions.filter((x) => x.action === 'SKIP' || x.action === 'BLOCKED');
    lines.push('');
    const byReason = skips.reduce((m, d) => ({ ...m, [d.reason]: (m[d.reason] || 0) + 1 }), {});
    lines.push(`Skipped / blocked signals: ${skips.length} ${JSON.stringify(byReason)} (first 200; all in decisions.jsonl)`);
    for (const d of skips.slice(0, 200)) {
        if (d.trigger?.mode === CONFIRM_MODE) {
            lines.push(`  ${confirmLogLine({ ...d, action: `NO_${d.trigger.side}` })} [${d.action}]`);
            continue;
        }
        lines.push(`  ${istClock(d.at)} ${d.action} ${d.legKey} ${d.reason}${d.filters ? ` ${JSON.stringify(d.filters)}` : ''}`);
    }
    await writeFile(path.join(outDir, 'report.txt'), lines.join('\n') + '\n');
}

async function main() {
    const opt = parseArgs(process.argv);
    if (!opt.ticks.length || !opt.rules || !opt.out) {
        console.error('usage: node scripts/replayTicks.js --ticks <file.jsonl> [--ticks ...] --rules <rules.json> [--settings <file>] [--seed <cache.json> ...] [--from HH:MM] [--until HH:MM] --out <dir>');
        process.exit(2);
    }
    const rawRules = JSON.parse(await readFile(opt.rules, 'utf8'));
    // A saved algo-rules.json is read by the real rule store (read-only), so its version
    // migration applies exactly as when the server loads it.
    const rules = Array.isArray(rawRules)
        ? rawRules
        : (rawRules.version != null ? await new AlgoRuleStore(path.resolve(opt.rules)).list() : (rawRules.rules || []));
    const settings = opt.settings ? JSON.parse(await readFile(opt.settings, 'utf8')) : {};
    const result = await replayFiles({
        tickFiles: opt.ticks, rules, settings: settings.settings || settings, seedFiles: opt.seed,
        from: opt.from || null, until: opt.until || null, outDir: opt.out
    });
    console.log(`PAPER replay done: ${result.candles.length} candles, ${result.orders.length} orders, ${result.mismatches.length} candle mismatches -> ${opt.out}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    await main();
}
