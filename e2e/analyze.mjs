// Compares ticks the fake broker sent with ticks saved by the recorder, per contract.
//   node analyze.mjs <run name> [untilMs]
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const ist = (ms) => new Date(ms + 19_800_000).toISOString().slice(11, 19);
const lines = (f) => readline.createInterface({ input: fs.createReadStream(f), crlfDelay: Infinity });

export async function analyze(run, { from = 0, until = Infinity } = {}) {
    const app = `C:/Users/pp/p001-e2e-run/${run}/app/backend`;
    const logs = `C:/Users/pp/p001-e2e-run/${run}/logs`;
    const inst = new Map(JSON.parse(fs.readFileSync(`${app}/.cache/instruments.json`, 'utf8')).map((i) => [`${i.exchangeType}:${i.token}`, i.symbol]));
    const sent = new Map(); // key -> Map(seq -> [ltp*100, sentMs])
    for await (const l of lines(`${logs}/sent.csv`)) {
        const [key, seq, ltp, , ms] = l.split(',');
        if (!ms || +ms < from || +ms > until) continue;
        if (!sent.has(key)) sent.set(key, new Map());
        sent.get(key).set(+seq, [Math.round(ltp * 100), +ms]);
    }
    const dir = `${app}/.data/ticks`;
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')) : [];
    const saved = new Map();
    const gaps = [], trades = [];
    let bytes = 0;
    for (const f of files) {
        bytes += fs.statSync(path.join(dir, f)).size;
        for await (const l of lines(path.join(dir, f))) {
            if (!l) continue;
            let r;
            try { r = JSON.parse(l); } catch { gaps.push({ type: 'TORN_LINE', file: f }); continue; }
            if (r.type === 'GAP') { gaps.push(r); continue; }
            if (r.type === 'TRADE' || r.type === 'EXIT') { trades.push(r); continue; }
            const key = `${r.xt}:${r.tok}`;
            if (!saved.has(key)) saved.set(key, { seen: new Map(), dup: 0, ooo: 0, last: 0, first: r.rt, end: r.rt });
            const s = saved.get(key);
            if (r.rt > until) continue;
            if (s.seen.has(r.seq)) s.dup += 1; else s.seen.set(r.seq, [Math.round(r.ltp * 100), r.rt]);
            if (r.seq < s.last) s.ooo += 1;
            s.last = Math.max(s.last, r.seq); s.end = Math.max(s.end, r.rt);
        }
    }
    const rows = [];
    const missingAt = [];
    let maxLag = 0;
    for (const [key, sm] of sent) {
        const sv = saved.get(key);
        let missing = 0, wrongPrice = 0;
        for (const [seq, [p, ms]] of sm) {
            const got = sv?.seen.get(seq);
            if (!got) { missing += 1; missingAt.push(ms); continue; }
            if (got[0] !== p) wrongPrice += 1;
            maxLag = Math.max(maxLag, got[1] - ms);
        }
        rows.push({ sym: inst.get(key) || key, sent: sm.size, saved: sv?.seen.size || 0, missing, dup: sv?.dup || 0, outOfOrder: sv?.ooo || 0, wrongPrice });
    }
    // group missing ticks into time blocks (30 s apart = new block)
    missingAt.sort((a, b) => a - b);
    const blocks = [];
    for (const ms of missingAt) {
        const b = blocks.at(-1);
        if (b && ms - b.to < 30_000) { b.to = ms; b.n += 1; } else blocks.push({ from: ms, to: ms, n: 1 });
    }
    const total = rows.reduce((a, r) => { for (const k of ['sent', 'saved', 'missing', 'dup', 'outOfOrder', 'wrongPrice']) a[k] = (a[k] || 0) + r[k]; return a; }, {});
    return {
        total, contracts: rows.length, files: files.length, diskBytes: bytes, maxLagMs: maxLag,
        missingBlocks: blocks.map((b) => ({ ist: `${ist(b.from)}-${ist(b.to)}`, ticks: b.n })),
        gapLines: gaps.length,
        gapSummary: Object.values(gaps.reduce((a, g) => { const k = `${g.reason || g.type}@${g.fromMs ? ist(g.fromMs) : ''}`; (a[k] ||= { k, n: 0, sec: Math.round((g.durationMs || 0) / 1000) }).n += 1; return a; }, {})),
        trades: trades.length, rows
    };
}

if (process.argv[1]?.endsWith('analyze.mjs')) {
    const r = await analyze(process.argv[2]);
    console.log(JSON.stringify({ ...r, rows: undefined }, null, 1));
    console.table(r.rows);
}
