// The long standstill seen in dual.mjs: three CE+PE rules picked by strike step are ON, six CE+PE trades are open, then the
// rules are switched OFF one by one. How long does the backend stand still, and with what?   node freeze.mjs   (~5 min)
// ELEVEN=1: the exact steps of the pair test in which it stood still for 2.5 minutes: 11 rules in four groups, one tab.   (~7 min)
import fs from 'node:fs';
import http from 'node:http';
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const t = await boot({ name: process.env.RUN || 'func4', api: 18084, web: 15177, fake: 19084, start: '10:00:20', title: 'freeze', hash: 'options', beforeBackend: async (x) => { await x.price('Nifty 50', 25800); } });
const { page, s } = t;

// ---- profiler of my own test backend (see busy.mjs)
process._debugProcess(t.be.pid);
const list = await t.wait(() => new Promise((res) => { http.get('http://127.0.0.1:9229/json/list', (r) => { let b = ''; r.on('data', (d) => { b += d; }).on('end', () => res(JSON.parse(b))); }).on('error', () => res(null)); }), 30_000, 500);
const ws = new WebSocket(list[0].webSocketDebuggerUrl); const waiting = new Map(); let n = 0;
ws.onmessage = (m) => { const d = JSON.parse(m.data); waiting.get(d.id)?.(d.result || d.error); waiting.delete(d.id); };
await new Promise((r) => { ws.onopen = r; });
const send = (method, params = {}) => new Promise((r) => { n += 1; waiting.set(n, r); ws.send(JSON.stringify({ id: n, method, params })); });
await send('Profiler.enable'); await send('Profiler.setSamplingInterval', { interval: 2000 });
/** Share of all samples in which one of these functions was running or waiting for a callee. */
const share = (profile, re) => { const nodes = new Map(profile.nodes.map((x) => [x.id, x])), parent = new Map(); for (const x of profile.nodes) for (const c of x.children || []) parent.set(c, x.id); let k = 0; for (const id of profile.samples) for (let i = id; i; i = parent.get(i)) if (re.test(nodes.get(i).callFrame.functionName)) { k += 1; break; } return Math.round((1000 * k) / profile.samples.length) / 10; };
/** The functions that used the most time themselves, and the call paths that led to the strike search. */
const top = (profile) => { const nodes = new Map(profile.nodes.map((x) => [x.id, x])), self = new Map(); for (const id of profile.samples) { const f = nodes.get(id).callFrame; const k = `${f.functionName || '(anonymous)'} ${f.url.split('/').slice(-2).join('/')}:${f.lineNumber + 1}`; self.set(k, (self.get(k) || 0) + 1); } return [...self].sort((a, b) => b[1] - a[1]).slice(0, 14).map(([k, v]) => `${((100 * v) / profile.samples.length).toFixed(1)} % ${k}`); };
const callers = (profile, re) => { const nodes = new Map(profile.nodes.map((x) => [x.id, x])), parent = new Map(); for (const x of profile.nodes) for (const c of x.children || []) parent.set(c, x.id); const m = new Map(); for (const id of profile.samples) { const path = []; for (let i = id; i; i = parent.get(i)) path.push(nodes.get(i).callFrame.functionName); const at = path.findIndex((x) => re.test(x)); if (at < 0) continue; const k = path.slice(at, at + 7).join(' < '); m.set(k, (m.get(k) || 0) + 1); } return [...m].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${((100 * v) / profile.samples.length).toFixed(1)} % ${k}`); };

const health = []; let polling = true, since = null;
const poll = (async () => { while (polling) { const at = t.now(); since = Date.now(); const ok = await fetch(`http://localhost:${s.api}/api/health`, { signal: AbortSignal.timeout(280_000) }).then((r) => r.ok).catch((e) => String(e.cause?.code || e.name)); health.push({ at, ms: Date.now() - since, ok }); since = null; await S.sleep(200); } })();
const worst = (from) => Math.max(0, ...health.filter((x) => x.at + x.ms >= from).map((x) => x.ms), since ? Date.now() - since : 0);

const now = { entry: { mode: 'IMMEDIATE' }, exit: { mode: 'NONE' }, stop: '10:40', square: '10:45', max: 1 };
const minuteIn = (sec) => t.ist(Math.ceil((t.now() + sec * 1000) / 60_000) * 60_000).slice(0, 5);
await t.balance(50_000_000); await S.go(page, 'options'); await S.sleep(4000); const p2 = await t.open('automation');
const add = async (steps, start) => { for (const m of steps) t.log('rule', m, await U.algo1Rule(p2, { ...now, start, option: { type: 'BOTH', expiry: '05JAN2027', mode: 'ATM_OFFSET', moneyness: m } })); };
/** Click the ON/OFF button of every rule that is ON, one after the other, as a user would. */
const allOff = async () => { const b = p2.locator('button[title^="Switch this rule"]'); const k = await b.count(); for (let i = 0; i < k; i += 1) { if (!/ON/.test(await b.nth(i).innerText().catch(() => ''))) continue; await b.nth(i).click({ timeout: 5000 }).catch(() => {}); await S.sleep(900); } };
const steps = []; const round = async (label, names, whole = false) => {
    let from = t.now(); if (whole) await send('Profiler.start'); // whole: measured from the first Save on, not only while switching OFF
    const start = minuteIn(whole ? 20 : 25); await add(names, start); if (!steps.length) await U.master(p2, 'Automation', true); await t.until(t.at(start) + 6000);
    if (!whole) { from = t.now(); await send('Profiler.start'); } await allOff(); await S.sleep(whole ? 3000 : 12_000);
    const limit = Date.now() + 200_000; while (since && Date.now() - since > 1500 && Date.now() < limit) await S.sleep(500); // still standing still
    const { profile } = await send('Profiler.stop'); const stillFrozen = !!since && Date.now() - since > 1500;
    const r = { label, longestPauseSec: +(worst(from) / 1000).toFixed(1), endedByItself: !stillFrozen, strikeSearchPercent: share(profile, /^(resolveStrikeForRule|resolveBothStrikesForRule|getOptionExpiries|getOptionsByUnderlyingAndExpiry|resolveOptionContract)$/), top: top(profile), callers: callers(profile, /^resolveStrikeForRule$/) };
    steps.push(r); t.log('MEASURE', { ...r, top: r.top.slice(0, 5), callers: r.callers.slice(0, 3) }); return stillFrozen;
};
if (process.env.ELEVEN) {
    await page.close(); // one tab, as in the pair test
    for (const [i, names] of [['ATM', 'ITM5', 'ITM4'], ['ITM3', 'ITM2', 'ITM1'], ['OTM1', 'OTM2', 'OTM3'], ['OTM4', 'OTM5']].entries()) if (await round(`${names.length} rules saved, traded and switched OFF (${i * 3} CE+PE trades open before)`, names, true)) break;
} else {
    const frozen = await round('3 rules ON, 3 CE+PE trades open', ['ATM', 'ITM5', 'ITM4']);
    if (!frozen) await round('3 more rules ON, 6 CE+PE trades open', ['ITM3', 'ITM2', 'ITM1']);
}
const picture = await t.shot('screen', p2).catch(() => null);
polling = false; await Promise.race([poll, S.sleep(5000)]);
const contracts = await Promise.race([t.get('/api/recorder/status').then((r) => r.contracts?.length).catch(() => null), S.sleep(8000)]);
fs.writeFileSync(`${s.logs}/freeze.json`, JSON.stringify({ contracts, steps, health }, null, 1));
t.check(process.env.ELEVEN ? 'A3-freeze-11' : 'A3-freeze', process.env.ELEVEN ? '11 CE+PE rules (strike step) in groups of three: saved, traded, switched OFF, next group' : 'Three CE+PE rules (strike step) ON and their trades open; then the rules are switched OFF one by one. Twice.', 'every pause of the backend below 1 second', { contracts, rounds: steps.map((x) => ({ [x.label]: `${x.longestPauseSec} s`, endedByItself: x.endedByItself, strikeSearch: `${x.strikeSearchPercent} %` })) }, steps.every((x) => x.longestPauseSec < 1), picture, 'freeze.json');
ws.close();
await t.finish();
