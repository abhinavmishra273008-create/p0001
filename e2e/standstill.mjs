// How long did the backend stand still in each run? The test copies write a sample every 30 seconds (preload.mjs).
// Older runs: a sample that comes late shows how long no timer, no web request and no tick was handled (a lower limit).
// Newer runs: the longest standstill of each 30 seconds is measured directly, with the load of the whole computer.
//   node standstill.mjs   -> evidence/standstill.json
import fs from 'node:fs';
const R = 'C:/Users/pp/p001-e2e-run', E = `${R}/evidence`;
const ist = (ms) => new Date(ms + 19_800_000).toISOString().slice(11, 19);
const mid = (l) => { const s = [...l].sort((a, b) => a - b); return s[s.length >> 1]; };
const dirs = fs.readdirSync(E).filter((x) => x !== 'soak').map((run) => [run, `${E}/${run}/logs`]); dirs.push(['soak', `${R}/soak/logs`]);
const out = {};
for (const [run, d] of dirs) {
    if (!fs.existsSync(`${d}/memory.jsonl`)) continue;
    const rows = fs.readFileSync(`${d}/memory.jsonl`, 'utf8').trim().split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const direct = rows.some((r) => r.maxPauseMs != null);
    const w = direct ? rows.map((r) => ({ sec: +(r.maxPauseMs / 1000).toFixed(1), from: ist(r.t - r.ms), to: ist(r.t), corePct: r.corePct, pcBusyPct: r.pcBusyPct, pcFreeMB: r.pcFreeMB }))
        : rows.slice(1).map((r, i) => ({ sec: +((r.t - rows[i].t) / 1000 - 30).toFixed(1), from: ist(rows[i].t), to: ist(r.t), same: r.pid === rows[i].pid })).filter((x) => x.same).map(({ same, ...x }) => x);
    for (let i = w.length - 1; i >= 0; i -= 1) if (w[i].sec > 600) w.splice(i, 1); // the computer itself was asleep
    if (!w.length) continue;
    const over = w.filter((x) => x.sec > 1).sort((a, b) => b.sec - a.sec);
    out[run] = { minutes: +(w.reduce((a, x) => a + (direct ? 30 : 30 + x.sec), 0) / 60).toFixed(0), measured: direct ? 'directly' : 'from late samples', longestSec: Math.max(0, ...w.map((x) => x.sec)), over5s: over.filter((x) => x.sec > 5).length, over1s: over.length,
        ...(direct ? { typicalSec: mid(w.map((x) => x.sec)), computerBusyPct: mid(w.map((x) => x.pcBusyPct)), computerFreeMB: mid(w.map((x) => x.pcFreeMB)) } : {}), list: over.slice(0, 40) };
}
fs.writeFileSync(`${E}/standstill.json`, JSON.stringify(out, null, 1));
for (const [run, w] of Object.entries(out).sort((a, b) => b[1].longestSec - a[1].longestSec)) console.log(run.padEnd(12), String(w.minutes).padStart(4), 'min, longest', String(w.longestSec).padStart(6), 's, over 5 s:', w.over5s, 'over 1 s:', w.over1s, w.computerFreeMB != null ? `(free ${w.computerFreeMB} MB, busy ${w.computerBusyPct} %)` : '', w.list.slice(0, 3).map((x) => `${x.from}-${x.to} ${x.sec} s`).join('; '));
