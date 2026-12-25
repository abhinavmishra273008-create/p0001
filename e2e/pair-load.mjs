// The everyday setup: option chain open, one CE+PE rule in Algo 1 and one in Algo 2, both picked by strike step (as in soak.mjs).
// How long does the backend stand still, and what is it busy with?   node pair-load.mjs   (~3 min)
import fs from 'node:fs';
import http from 'node:http';
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const t = await boot({ name: process.env.RUN || 'func4', api: 18084, web: 15177, fake: 19084, start: '10:00:20', title: 'pair', hash: 'options', beforeBackend: async (x) => { await x.price('Nifty 50', 25800); } });
const { page, s } = t;

// ---- profiler of my own test backend (see busy.mjs)
process._debugProcess(t.be.pid);
const list = await t.wait(() => new Promise((res) => { http.get('http://127.0.0.1:9229/json/list', (r) => { let b = ''; r.on('data', (d) => { b += d; }).on('end', () => res(JSON.parse(b))); }).on('error', () => res(null)); }), 30_000, 500);
const ws = new WebSocket(list[0].webSocketDebuggerUrl); const waiting = new Map(); let n = 0;
ws.onmessage = (m) => { const d = JSON.parse(m.data); waiting.get(d.id)?.(d.result || d.error); waiting.delete(d.id); };
await new Promise((r) => { ws.onopen = r; });
const send = (method, params = {}) => new Promise((r) => { n += 1; waiting.set(n, r); ws.send(JSON.stringify({ id: n, method, params })); });
const cpu = async () => { const { result } = await send('Runtime.evaluate', { expression: '(() => { const c = process.cpuUsage(); return [(c.user + c.system) / 1000, performance.now()].join(); })()' }); return result.value.split(',').map(Number); };
await send('Profiler.enable'); await send('Profiler.setSamplingInterval', { interval: 1000 });
/** Share of all samples in which one of these functions was running or waiting for a callee. */
const share = (profile, re) => { const nodes = new Map(profile.nodes.map((x) => [x.id, x])), parent = new Map(); for (const x of profile.nodes) for (const c of x.children || []) parent.set(c, x.id); let k = 0; for (const id of profile.samples) for (let i = id; i; i = parent.get(i)) if (re.test(nodes.get(i).callFrame.functionName)) { k += 1; break; } return Math.round((1000 * k) / profile.samples.length) / 10; };

const health = []; let polling = true;
const poll = (async () => { while (polling) { const at = t.now(), p = performance.now(); await fetch(`http://localhost:${s.api}/api/health`).then((r) => r.text()).catch(() => null); health.push({ at, ms: Math.round(performance.now() - p) }); await S.sleep(200); } })();
const measure = async (label, ms) => {
    const from = t.now(), [c0, p0] = await cpu(); await send('Profiler.start'); await S.sleep(ms); const { profile } = await send('Profiler.stop'); const [c1, p1] = await cpu();
    const h = health.filter((x) => x.at >= from).map((x) => x.ms).sort((a, b) => a - b);
    const r = { label, cpuPercentOfOneCore: Math.round((100 * (c1 - c0)) / (p1 - p0)), strikeLookupPercent: share(profile, /^(resolveStrikeForRule|resolveBothStrikesForRule|getOptionExpiries|getOptionsByUnderlyingAndExpiry|resolveOptionContract)$/), idlePercent: share(profile, /^\(idle\)$/), answerMedianMs: h[h.length >> 1], answerWorstMs: h.at(-1), pausesOver500ms: h.filter((x) => x > 500).length };
    t.log('MEASURE', r); return r;
};

await S.sleep(4000); const out = [];
out.push(await measure('option chain open, no rule', 15_000));
const p2 = await t.open('automation'); const p3 = await t.open('ha-hold');
await U.algo1Rule(p2, { start: '09:20', stop: '15:00', max: 40, entry: { mode: 'CANDLE_GREEN_CLOSE' }, exit: { mode: 'CANDLE_RED_CLOSE' }, option: { type: 'BOTH', expiry: '29DEC2026', mode: 'ATM_OFFSET', moneyness: 'ATM' } });
await U.master(p2, 'Automation', true); await S.sleep(3000);
out.push(await measure('+ one CE+PE rule in Algo 1', 20_000));
t.log('algo 2 rule', await U.algo2Rule(p3, { start: '09:20', stop: '15:00', max: 30, delaySec: 60, option: { type: 'BOTH', expiry: '29DEC2026', mode: 'ATM_OFFSET', moneyness: 'OTM2' }, c2c: [0, 0] }));
await U.master(p3, 'HA Hold', true); await S.sleep(3000);
out.push(await measure('+ one CE+PE rule in Algo 2', 40_000));
const contracts = (await t.get('/api/recorder/status')).contracts?.length; const picture = await t.shot('screens', p2);
polling = false; await poll;
fs.writeFileSync(`${s.logs}/pair.json`, JSON.stringify({ contracts, out, health }, null, 1));
const last = out.at(-1);
t.check('A3-two-rules', 'Everyday setup: option chain open, one CE+PE rule in Algo 1 and one in Algo 2', 'every pause of the backend below 1 second', { contracts, longestPauseMs: out.map((x) => x.answerWorstMs), cpuPercentOfOneCore: out.map((x) => x.cpuPercentOfOneCore), shareSpentOnStrikeSearch: out.map((x) => `${x.strikeLookupPercent} %`) }, last.answerWorstMs < 1000, picture, 'pair.json');
ws.close();
await t.finish();
