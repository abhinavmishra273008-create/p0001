// Does the backend keep answering while rules that pick their strikes by step (ATM, ITM1 ...) are added?
// Adds them one at a time through the UI, times every pause of the backend and profiles it.   node busy.mjs  (~4 min)
import fs from 'node:fs';
import http from 'node:http';
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const t = await boot({ name: process.env.RUN || 'func2', api: 18082, web: 15175, fake: 19082, start: '10:00:20', title: 'busy', beforeBackend: async (x) => { await x.price('Nifty 50', 25800); } });
const { page, s } = t;

// ---- profiler of my own test backend
process._debugProcess(t.be.pid);
const list = await t.wait(() => new Promise((res) => { http.get('http://127.0.0.1:9229/json/list', (r) => { let b = ''; r.on('data', (d) => { b += d; }).on('end', () => res(JSON.parse(b))); }).on('error', () => res(null)); }), 30_000, 500);
const ws = new WebSocket(list[0].webSocketDebuggerUrl); const waiting = new Map(); let n = 0;
ws.onmessage = (m) => { const d = JSON.parse(m.data); waiting.get(d.id)?.(d.result || d.error); waiting.delete(d.id); };
await new Promise((r) => { ws.onopen = r; });
const send = (method, params = {}) => new Promise((r) => { n += 1; waiting.set(n, r); ws.send(JSON.stringify({ id: n, method, params })); });
const cpu = async () => { const { result } = await send('Runtime.evaluate', { expression: '(() => { const c = process.cpuUsage(); return [(c.user + c.system) / 1000, performance.now()].join(); })()' }); return result.value.split(',').map(Number); };
await send('Profiler.enable'); await send('Profiler.setSamplingInterval', { interval: 1000 });

function top(profile) {
    const nodes = new Map(profile.nodes.map((x) => [x.id, x])), parent = new Map(), self = {}, all = {};
    for (const x of profile.nodes) for (const c of x.children || []) parent.set(c, x.id);
    const name = (id) => { const f = nodes.get(id).callFrame; return `${f.functionName || '(anon)'} ${f.url.split('/').slice(-2).join('/')}:${f.lineNumber + 1}`; };
    for (const id of profile.samples) {
        self[name(id)] = (self[name(id)] || 0) + 1; const seen = new Set();
        for (let i = id; i; i = parent.get(i)) { const k = name(i); if (!seen.has(k)) { seen.add(k); all[k] = (all[k] || 0) + 1; } }
    }
    const list = (o, k) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, k).map(([q, v]) => `${((100 * v) / profile.samples.length).toFixed(1)}% ${q}`);
    return { ownTime: list(self, 12), withCallees: list(all, 40) };
}

// ---- how long does a tiny request (/api/health) take? One after the other, all the time.
const health = []; let polling = true;
const poll = (async () => { while (polling) { const at = t.now(), p = performance.now(); await fetch(`http://localhost:${s.api}/api/health`).then((r) => r.text()).catch(() => null); health.push({ at, ms: Math.round(performance.now() - p) }); await S.sleep(200); } })();
const measure = async (label, ms) => { // CPU and answer times over `ms`
    const from = t.now(), [c0, p0] = await cpu(); await S.sleep(ms); const [c1, p1] = await cpu();
    const h = health.filter((x) => x.at >= from).map((x) => x.ms).sort((a, b) => a - b);
    const r = { label, cpuPercentOfOneCore: Math.round((100 * (c1 - c0)) / (p1 - p0)), answerMedianMs: h[h.length >> 1], answerWorstMs: h.at(-1), ticksInQueue: undefined }; delete r.ticksInQueue;
    t.log('MEASURE', r); return r;
};

const out = [];
const rule = (moneyness) => ({ entry: { mode: 'IMMEDIATE' }, exit: { mode: 'NONE' }, stop: '10:40', square: '10:45', max: 1, start: '10:20', option: { type: 'BOTH', expiry: '05JAN2027', mode: 'ATM_OFFSET', moneyness } });
await t.balance(50_000_000);
await S.go(page, 'automation');
await S.sleep(3000);
out.push(await measure('no rule', 5000));
const steps = ['ATM', 'ITM5', 'ITM4', 'ITM3', 'ITM2', 'ITM1', 'OTM1', 'OTM2', 'OTM3', 'OTM4', 'OTM5'];
const saves = []; const began = Date.now();
for (const [i, m] of steps.entries()) {
    const from = t.now(); await send('Profiler.start');
    const msg = await U.algo1Rule(page, rule(m)); const shown = t.now() - from;
    if (i === 0) await U.master(page, 'Automation', true);
    // wait until the backend answers quickly again (or a minute has passed)
    await t.wait(async () => { const p = performance.now(); await fetch(`http://localhost:${s.api}/api/health`).then((r) => r.text()).catch(() => null); return performance.now() - p < 250; }, 60_000, 1500);
    const { profile } = await send('Profiler.stop'); const pause = Math.max(...health.filter((x) => x.at >= from).map((x) => x.ms), 0);
    const row = { rules: i + 1, step: m, message: msg.slice(0, 60), messageAfterMs: shown, longestPauseMs: pause, busyForMs: t.now() - from }; saves.push(row); t.log('SAVED', row);
    if (pause > 1500) { const p = top(profile); fs.writeFileSync(`${s.logs}/busy-profile-${i + 1}.json`, JSON.stringify(p, null, 1)); fs.writeFileSync(`${s.logs}/busy-${i + 1}.cpuprofile`, JSON.stringify(profile)); t.log('OWN TIME', p.ownTime.slice(0, 6).join(' | ')); }
    out.push(await measure(`${i + 1} two-leg rules`, 5000));
    if (Date.now() - began > 200_000) { t.log('time is up, no more rules'); break; }
}
const picture = await t.shot('rules');
await send('Profiler.start'); await S.sleep(6000); const { profile } = await send('Profiler.stop'); const p = top(profile);
fs.writeFileSync(`${s.logs}/busy-profile-idle.json`, JSON.stringify(p, null, 1)); t.log('AT REST', p.ownTime.slice(0, 6).join(' | '));
await page.close(); await S.sleep(1500); out.push(await measure('same rules, browser tab closed', 6000));
polling = false; await poll;
const worst = Math.max(...saves.map((x) => x.longestPauseMs));
fs.writeFileSync(`${s.logs}/busy.json`, JSON.stringify({ saves, out, health }, null, 1));
t.check('A3-many-rules', 'Backend keeps working while two-leg rules are added one by one', 'every pause below 1 second (ticks and stop losses are handled by the same process)', { rulesAdded: saves.length, longestPauseMs: saves.map((x) => x.longestPauseMs), cpuPercent: out.map((x) => x.cpuPercentOfOneCore) }, worst < 1000, picture, 'busy.json');
ws.close();
await t.finish();
