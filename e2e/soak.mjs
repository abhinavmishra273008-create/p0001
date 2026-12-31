// Section C: real-time recorder soak. Market clock starts at 09:08 IST, runs at normal speed to 15:46 IST.
import fs from 'node:fs';
import * as S from './stack.mjs';
import { analyze } from './analyze.mjs';

const s = S.paths('soak', { api: 18080, web: 15173, fake: 19080 });
const START = process.env.SOAK_START || '09:08';
const off = S.offsetAt(START);
const now = () => Date.now() + off;
const ist = (ms = now()) => new Date(ms + 19_800_000).toISOString().slice(11, 19);
const at = (hhmm) => Date.parse(`2026-12-24T${hhmm}:00+05:30`);
const log = (msg, extra) => { const l = JSON.stringify({ ist: ist(), wall: new Date().toISOString(), msg, ...extra }); console.log(l); fs.appendFileSync(`${s.logs}/soak.jsonl`, l + '\n'); };
const waitUntil = async (hhmm) => { while (now() < at(hhmm)) await S.sleep(Math.min(5000, Math.max(50, at(hhmm) - now()))); };
const step = async (name, fn) => { try { const r = await fn(); log(`OK ${name}`, r && typeof r === 'object' ? r : {}); } catch (e) { log(`ERROR ${name}`, { error: String(e.message || e).slice(0, 400) }); } };

let last = Date.now();
setInterval(() => { const t = Date.now(); if (t - last > 20_000) log('HOST PAUSE (sleep?)', { ms: t - last }); last = t; }, 5_000);

const fake = S.startFake(s, off);
await S.sleep(3000);
let be = await S.startBackend(s, off);
await S.startWeb(s);
const browser = await S.launchBrowser();
const ctx = await browser.newContext({ viewport: { width: 1700, height: 1000 } });
// Two tabs stay open: option chain, and automation with the CE and PE charts. The recorder page is opened for each picture only,
// because every open tab costs this computer about 100 MB and a quarter of a processor core.
const pages = {};
const openTabs = async () => {
    pages.chain = await S.openApp(s, ctx, off, 'options');
    pages.algo = await S.openApp(s, ctx, off, 'automation');
};
const recorderPicture = async (name) => {
    const p = await S.openApp(s, ctx, off, 'replay').catch((e) => { log('no recorder picture', { name, error: String(e.message || e).slice(0, 200) }); return null; });
    if (!p) for (const q of ctx.pages()) if (!Object.values(pages).includes(q)) await q.close().catch(() => {});
    if (p) { await S.sleep(3000); await S.shot(s, p, name); await p.close(); }
};
let token = null;
const rec = async () => {
    const r = await fetch(`http://localhost:${s.api}/api/recorder/status`, { headers: { Authorization: `Bearer ${token}` } }).then((x) => x.json());
    return { recording: r.recording, displayStatus: r.displayStatus, recordedTicks: r.recordedTicks, recordedTrades: r.recordedTrades, gapsLogged: r.gapsLogged, pinned: r.pinned?.length, errors: r.errors, buffered: r.buffered, lastTick: r.lastTickAt && ist(r.lastTickAt) };
};
const mem = () => { const l = fs.readFileSync(`${s.logs}/memory.jsonl`, 'utf8').trim().split('\n'); const m = JSON.parse(l.at(-1)); return { rssMB: Math.round(m.rss / 1048576), heapMB: Math.round(m.heapUsed / 1048576) }; };
// Trade logs / orders as the app reports them, kept for the recorded-vs-actual comparison.
const get = (p) => fetch(`http://localhost:${s.api}${p}`, { headers: { Authorization: `Bearer ${token}` } }).then((x) => x.json()).catch((e) => ({ error: String(e) }));
const dump = async (name) => fs.writeFileSync(`${s.logs}/state-${name}.json`, JSON.stringify({
    algo1: await get('/api/algo/status'), algo2: await get('/api/ha-hold/status'), trades: await get('/api/trade/trades'),
    orders: await get('/api/trade/orders'), risk: await get('/api/risk/status'), metrics: await get('/api/execution/metrics')
}, null, 1));
const checkpoint = (name) => step(`CHECKPOINT ${name}`, async () => {
    const a = await analyze('soak', { from: at('09:15'), until: now() - 15_000 });
    const { rows, ...sum } = a;
    fs.writeFileSync(`${s.logs}/checkpoint-${name}.json`, JSON.stringify(a, null, 1));
    await recorderPicture(`checkpoint-${name}`);
    await dump(name);
    const tabs = {};
    for (const [k, p] of Object.entries(pages)) if (!p.isClosed()) tabs[k] = Math.round(await p.evaluate(() => performance.memory.usedJSHeapSize) / 1048576);
    return { ...sum, memory: mem(), browserTabHeapMB: tabs, recorder: await rec() };
});

await step('open UI: option chain, automation (CE+PE charts)', async () => {
    await openTabs();
    token = await pages.chain.evaluate(() => localStorage.getItem('dash_auth_token'));
});
await step('UI: paper balance 10,00,000', async () => {
    await S.go(pages.chain, 'profile');
    await pages.chain.fill('#paperCoins', '1000000');
    await pages.chain.getByRole('button', { name: 'Save Paper Balance' }).click();
    await S.sleep(1500);
    await S.shot(s, pages.chain, 'setup-paper');
    await S.go(pages.chain, 'options');
});
await step('UI: Algo 1 CE+PE rule', async () => {
    const p = pages.algo;
    await p.getByRole('button', { name: 'Option Chain Strike (CE / PE)' }).click();
    await S.field(p, 'Start Algo Time').fill('09:20');
    await S.field(p, 'Stop New Entries').fill('15:00');
    await S.field(p, 'Max trades per day').fill('40');
    for (const n of [0, 1]) await p.locator('label').filter({ hasText: /^\s*When/ }).locator('select').nth(n).selectOption('CLOSE'); // entry and exit when the candle closes
    await p.getByRole('button', { name: 'Save & Enable Rule' }).click();
    await S.sleep(2500);
    const off2 = p.getByRole('button', { name: 'Automation OFF' });
    if (await off2.count()) { await off2.click(); await S.sleep(2000); }
    await S.shot(s, p, 'setup-algo1');
});
await step('UI: Algo 2 CE+PE rule (OTM2)', async () => {
    const p = await S.openApp(s, ctx, off, 'ha-hold');
    await p.getByRole('button', { name: 'Option Strike (CE / PE / BOTH)' }).click();
    await S.field(p, 'Step', 'select').selectOption('OTM2');
    await S.field(p, 'Start Time (IST)').fill('09:20');
    await S.field(p, 'Max Trades / Day').fill('30');
    await S.field(p, 'Re-entry Delay (s)').fill('60');
    await S.field(p, 'C2C (Cost-to-Cost)').check();
    await p.getByRole('button', { name: 'Save & Enable', exact: true }).click();
    await S.sleep(2500);
    const off2 = p.getByRole('button', { name: 'HA Hold OFF' });
    if (await off2.count()) { await off2.click(); await S.sleep(2000); }
    await S.shot(s, p, 'setup-algo2');
    await p.close();
});
log('setup done', { recorder: await rec().catch((e) => String(e)) });
if (process.env.SETUP_ONLY) { be.kill(); fake.kill(); await browser.close(); process.exit(0); }

await waitUntil('09:16'); await step('recording started at 09:15?', rec);
await waitUntil('09:45');
await step('close all browser tabs', async () => { for (const p of Object.values(pages)) await p.close(); return rec(); });
await waitUntil('09:55'); await step('still recording with no tab open', rec);
await step('reopen tabs', openTabs);
await waitUntil('10:15'); await checkpoint('1h');
await waitUntil('10:30');
await step('refresh all tabs', async () => { for (const p of Object.values(pages)) if (!p.isClosed()) await p.reload(); await S.sleep(8000); await S.shot(s, pages.algo, 'after-refresh'); await S.shot(s, pages.chain, 'after-refresh-chain'); return rec(); });
await waitUntil('11:15'); await checkpoint('2h');
await waitUntil('11:40');
await step('drop feed for 2 minutes', () => S.admin(s, 'drop', { ms: 120_000 }));
await waitUntil('11:41'); await step('status during drop', async () => { await recorderPicture('during-drop'); return rec(); });
await waitUntil('11:43'); await step('1 minute after feed came back', rec);
await waitUntil('11:46'); await step('4 minutes after feed came back', rec);
await waitUntil('12:30');
await step('kill backend, 20 s down, start again', async () => {
    await dump('before-restart');
    be.kill(); await S.sleep(20_000); be = await S.startBackend(s, off); return { downSec: 20 };
});
await S.sleep(60_000); await step('1 minute after backend restart (nobody touched the UI)', async () => { await S.shot(s, pages.algo, 'after-restart'); return rec(); });
await waitUntil('13:15'); await checkpoint('4h');
await waitUntil('14:15'); await checkpoint('5h');
await waitUntil('15:15'); await checkpoint('6h');
await waitUntil('15:29'); await step('status 15:29', rec);
await waitUntil('15:33'); await step('status 15:33', rec);
await waitUntil('15:39'); await step('status 15:39', rec);
await waitUntil('15:46'); await checkpoint('end');
await browser.close(); be.kill(); fake.kill();
log('SOAK DONE');
process.exit(0);
