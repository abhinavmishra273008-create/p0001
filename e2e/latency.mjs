// Condition matched -> order sent, for every order of every run (from the app's own execution-timelines.jsonl).   node latency.mjs [evidence2]
import fs from 'node:fs';
const E = `C:/Users/pp/p001-e2e-run/${process.argv[2] || 'evidence'}`;
const sum = (v) => { v = v.filter(Number.isFinite).sort((a, b) => a - b); return v.length ? { orders: v.length, median: Math.round(v[v.length >> 1]), p95: Math.round(v[Math.floor(v.length * 0.95)]), worst: Math.round(v.at(-1)) } : { orders: 0 }; };
const out = {};
for (const run of fs.readdirSync(E)) {
    const f = `${E}/${run}/execution-timelines.jsonl`; if (!fs.existsSync(f)) continue;
    const rows = fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.conditionMatchedAt && x.orderSentAt);
    const ms = (x) => x.orderSentAt - x.conditionMatchedAt;
    out[run] = { all: sum(rows.map(ms)), entries: sum(rows.filter((x) => x.side === 'BUY').map(ms)), exits: sum(rows.filter((x) => x.side === 'SELL').map(ms)), over1s: rows.filter((x) => ms(x) > 1000).length };
}
fs.writeFileSync(`${E}/latency.json`, JSON.stringify(out, null, 1));
for (const [k, v] of Object.entries(out)) console.log(k.padEnd(12), JSON.stringify(v));
