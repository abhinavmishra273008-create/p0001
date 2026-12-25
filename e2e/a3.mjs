// Sections A3-A5: every Algo 1 rule, filter and indicator setting, typed into the real form one at a time.
// Each rule trades its own option contract, whose candles are scripted (cases.mjs). About 53 minutes, because
// rules act on real one-minute candles.   env: ONLY=<regex>  RUN=<copy name>  TRIAL=1 (forms only, ~2 min)
import fs from 'node:fs';
import * as S from './stack.mjs';
import * as U from './ui.mjs';
import { SET2, T } from './cases.mjs';

const TRIAL = process.env.TRIAL;
const s = S.paths(process.env.RUN || 'func', { api: +(process.env.API || 18081), web: +(process.env.WEB || 15174), fake: +(process.env.FAKE || 19081) });
const off = S.offsetAt(process.env.START || '09:48');
const now = () => Date.now() + off;
const ist = (ms = now()) => new Date(ms + 19_800_000).toISOString().slice(11, 23);
const out = { cases: [], saves: [], settingsSaved: {}, notes: [] };
const log = (m) => { const l = `${ist()} ${m}`; console.log(l); out.notes.push(l); fs.writeFileSync(`${s.logs}/a3.json`, JSON.stringify(out)); };
const until = async (ms) => { while (now() < ms) await S.sleep(Math.min(2000, Math.max(20, ms - now()))); };
const quiet = async () => { while (now() % 60_000 > 55_000 || now() % 60_000 < 4_000) await S.sleep(100); }; // never save next to a candle close

const cases = JSON.parse(fs.readFileSync('C:/Users/pp/p001-e2e-run/a3/cases.json', 'utf8')).filter((c) => new RegExp(process.env.ONLY || '.').test(c.rule.id));
const contracts = JSON.parse(fs.readFileSync(`${s.app}/backend/.cache/instruments.json`, 'utf8'))
    .filter((i) => i.name === 'NIFTY' && ['05JAN2027', '12JAN2027'].includes(i.expiry) && i.strike >= 24500 && i.strike <= 27000 && /[CP]E$/.test(i.symbol))
    .sort((a, b) => a.expiry.localeCompare(b.expiry) || a.strike - b.strike || a.symbol.localeCompare(b.symbol));
cases.forEach((c, i) => { c.symbol = contracts[i * 2 + (i % 2)].symbol; c.token = contracts[i * 2 + (i % 2)].token; out.cases.push({ rule: c.rule, symbol: c.symbol, token: c.token }); });

const fake = S.startFake(s, off);
await S.sleep(2500);
for (const c of cases) await S.admin(s, 'bars', { key: `2:${c.token}`, segments: c.segments });
const be = await S.startBackend(s, off);
out.backendPid = be.pid;
await S.startWeb(s);
let browser, page, token;
const open = async () => {
    browser = await S.launchBrowser();
    page = await S.openApp(s, await browser.newContext({ viewport: { width: 1500, height: 1000 } }), off, 'automation');
    page.on('dialog', (d) => d.accept());
    token = await page.evaluate(() => localStorage.getItem('dash_auth_token'));
};
const get = (p) => fetch(`http://localhost:${s.api}${p}`, { headers: { Authorization: `Bearer ${token}` } }).then((x) => x.json()).catch((e) => ({ error: String(e) }));
const trades = new Map();
const poll = async () => { for (const t of (await get('/api/algo/status')).tradeLog || []) trades.set(`${t.tradeId}|${t.side}`, t); fs.writeFileSync(`${s.logs}/a3-trades.json`, JSON.stringify([...trades.values()])); };

await open();
await S.go(page, 'profile');
await page.fill('#paperCoins', '10000000');
await page.getByRole('button', { name: 'Save Paper Balance' }).click();
await S.sleep(1500);
await S.go(page, 'automation');
log(`start; backend pid ${be.pid}; risk settings ${JSON.stringify((await get('/api/risk/status')).settings)}`);
for (const [i, c] of cases.entries()) {
    const r = { ...c.rule, symbol: c.symbol, start: '10:06', stop: '10:36', square: '10:39' };
    const msg = await U.algo1Rule(page, r).catch((e) => `EXCEPTION: ${e.message.slice(0, 300)}`);
    log(`rule ${i + 1}/${cases.length} ${c.rule.id} on ${c.symbol}: ${msg}`);
    if (i === 0) await U.master(page, 'Automation', true);
}
out.stored = (await get('/api/algo/status')).rules;
await S.shot(s, page, 'a3-rules-added');
log(`master on, ${out.stored.length} rules stored`);
if (!TRIAL) await browser.close();

if (!TRIAL) while (now() < T.set - 45_000) { await poll(); await S.sleep(15_000); }
if (!TRIAL) { await open(); await until(T.set); }
out.settingsBefore = await get('/api/indicators/settings');
for (const ind of Object.keys(U.SETTING_FIELDS)) {
    const c = cases.find((x) => x.rule.id === `FILTER ${ind}`) || cases.find((x) => x.rule.uses?.includes(ind));
    if (!c) continue;
    await U.openRule(page, c.symbol);
    await quiet();
    const from = now();
    const msg = await U.indicatorSettings(page, ind, SET2[ind]).catch((e) => `EXCEPTION: ${e.message.slice(0, 300)}`);
    out.settingsSaved[ind] = { from, to: now(), msg };
    log(`settings ${ind} ${JSON.stringify(SET2[ind])}: ${msg}`);
    await S.shot(s, page, `a3-settings-${ind}`);
}
out.settingsAfter = await get('/api/indicators/settings');
if (!TRIAL) { while (now() < T.live) { await poll(); await S.sleep(Math.min(15_000, Math.max(50, T.live - now()))); } }
await quiet();
{ const from = now(); const msg = await U.indicatorSettings(page, null, null, { live: true }).catch((e) => `EXCEPTION: ${e.message.slice(0, 300)}`); out.settingsSaved.live = { from, to: now(), msg }; log(`act on the live candle: ${msg}`); }
await S.shot(s, page, 'a3-settings-live');
out.settingsLive = await get('/api/indicators/settings');
if (!TRIAL) await browser.close();
if (!TRIAL) while (now() < T.square + 75_000) { await poll(); await S.sleep(15_000); }
if (!TRIAL) await open();
await poll();
out.final = await get('/api/algo/status');
out.metrics = await get('/api/execution/metrics');
out.orders = (await get('/api/trade/orders')).data; // what the paper broker really did: status and fill of every order
out.snapshot = await get('/api/account/snapshot');
log(`collected ${trades.size} trade rows; backend still pid ${be.pid}, exit code ${be.exitCode}`);
for (const [i, c] of cases.entries()) {
    await U.openRule(page, c.symbol).catch(() => {});
    await S.sleep(1800);
    await page.getByRole('heading', { name: /Automation Chart|Live chart/i }).first().scrollIntoViewIfNeeded({ timeout: 1000 }).catch(() => {});
    await page.screenshot({ path: `${s.logs}/a3-${String(i + 1).padStart(2, '0')}.png` }).catch(() => {});
}
await S.go(page, 'orders').catch((e) => log(`order history page: ${e.message.slice(0, 120)}`)); await S.sleep(3000); await S.shot(s, page, 'a3-trade-log'); // the app's own order list with times
log('A3 DONE');
await browser.close(); be.kill(); fake.kill();
process.exit(0);
