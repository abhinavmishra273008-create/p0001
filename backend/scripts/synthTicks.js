#!/usr/bin/env node
// SYNTHETIC tick generator, for exercising the replay when no recorded day exists yet.
// It is NOT market data: it turns cached 1-minute candles into a plausible tick path per
// minute (open -> low/high -> high/low -> close) with cumulative volume, a fixed feed delay,
// some next-minute ticks that arrive before the clock close (candle closed by tick) and some
// late ticks for an already-closed minute (which must be dropped). The first line of the
// file says it is synthetic; every tick carries "syn": 1.
//
//   node scripts/synthTicks.js --candles .cache/candle-history/NFO_58666_ONE_MINUTE.json \
//        --date 2026-12-16 --out <file.jsonl> [--latency 40] [--late-every 50]
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function args(argv) {
    const out = {};
    for (let i = 2; i < argv.length; i += 1) {
        const a = argv[i];
        if (!a.startsWith('--')) continue;
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) out[key] = true;
        else { out[key] = next; i += 1; }
    }
    return out;
}

const istDate = (sec) => new Date((sec + 19_800) * 1000).toISOString().slice(0, 10);
const round = (n) => Math.round(n * 100) / 100;

export function synthesizeTicks(record, { date, latencyMs = 40, lateEvery = 50 } = {}) {
    const bars = (record.candles || []).filter((c) => istDate(c.time) === date).sort((a, b) => a.time - b.time);
    const meta = { sym: record.symbol, tok: String(record.symboltoken), ex: record.exchange, xt: record.exchange === 'NFO' ? 2 : 1 };
    const ticks = [];
    let cum = 1_000; // day volume before the first bar (any baseline works: volume is a delta)
    bars.forEach((bar, index) => {
        const t0 = bar.time * 1000;
        const green = bar.close >= bar.open;
        const path = green
            ? [[300, bar.open], [15_000, bar.low], [35_000, bar.high], [58_700, bar.close]]
            : [[300, bar.open], [15_000, bar.high], [35_000, bar.low], [58_700, bar.close]];
        // Every other minute the first tick comes 0.1 s in, before the 250 ms close grace ends,
        // so the previous candle is closed by that tick instead of the clock.
        if (index % 2 === 1) path[0][0] = 100;
        const vol = Math.max(0, Number(bar.volume) || 0);
        const shares = [0.4, 0.2, 0.2, 0.2];
        path.forEach(([offset, price], k) => {
            cum += Math.round(vol * shares[k]);
            const et = t0 + offset;
            ticks.push({ rt: et + latencyMs, et, ltp: round(price), v: cum, ...meta, syn: 1 });
        });
        // A late tick for this minute arriving after it closed (must not change the candle).
        if (lateEvery > 0 && index % lateEvery === lateEvery - 1) {
            const et = t0 + 59_800;
            ticks.push({ rt: t0 + 60_900, et, ltp: round(bar.high + 5), v: cum, ...meta, syn: 1, late: 1 });
        }
    });
    ticks.sort((a, b) => a.rt - b.rt);
    return { ticks, bars };
}

async function main() {
    const opt = args(process.argv);
    if (!opt.candles || !opt.date || !opt.out) {
        console.error('usage: node scripts/synthTicks.js --candles <cache.json> --date YYYY-MM-DD --out <file.jsonl> [--latency 40] [--late-every 50]');
        process.exit(2);
    }
    const record = JSON.parse(await readFile(opt.candles, 'utf8'));
    const { ticks, bars } = synthesizeTicks(record, {
        date: opt.date,
        latencyMs: Number(opt.latency ?? 40),
        lateEvery: Number(opt['late-every'] ?? 50)
    });
    const header = { synthetic: true, note: 'SYNTHETIC ticks generated from cached 1-minute candles; not market data', source: path.basename(opt.candles), date: opt.date, bars: bars.length, ticks: ticks.length };
    await mkdir(path.dirname(path.resolve(opt.out)), { recursive: true });
    await writeFile(opt.out, `${JSON.stringify(header)}\n${ticks.map((t) => JSON.stringify(t)).join('\n')}\n`, 'utf8');
    console.log(`SYNTHETIC: ${ticks.length} ticks for ${bars.length} bars of ${record.symbol} on ${opt.date} -> ${opt.out}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    await main();
}
