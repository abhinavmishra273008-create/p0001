// "Nearest Active Expiry": does a rule move to the next expiry by itself once the old one is over?
//   Day 1 (Thu 24 Dec): three rules are saved in the browser with "Nearest Active Expiry"; all trade the 29 Dec contracts.
//   Day 2 (Wed 30 Dec): the app is started again; 29 Dec is over and gone from the symbol list. Now "nearest" is 5 Jan.
//   node expiry.mjs   (~8 min)
import fs from 'node:fs';
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const OLD = '29DEC2026', NEXT = '05JAN2027', con = (e, x) => `NIFTY${e.slice(0, 5)}${e.slice(7)}25800${x}`;
const common = { name: process.env.RUN || 'func4', api: 18084, web: 15177, fake: 19084 };
const window_ = { start: '09:45', stop: '10:00', square: '10:01', max: 1 };
const prices = (e) => async (x) => { await x.price('Nifty 50', 25800); for (const c of ['CE', 'PE']) await x.price(con(e, c), 100); };
const shown = (page, label) => S.field(page, label, 'select').evaluate((e) => e.options[e.selectedIndex]?.text || '(empty)').catch((e) => String(e).slice(0, 80));
/** Every buy of today, per rule. */
const buys = async (t) => {
    const from = t.at('00:00'), out = {};
    for (const r of [...(await t.algo1()).tradeLog, ...(await t.algo2()).tradeLog]) if (r.side === 'BUY' && Number(r.fillAt || r.at || r.time) >= from) (out[r.ruleId] = out[r.ruleId] || []).push(r.symbol);
    return out;
};
const stored = (t) => Object.fromEntries(['algo-rules.json', 'algo-rules-haHold.json'].flatMap((f) => JSON.parse(fs.readFileSync(`${t.s.app}/backend/.cache/${f}`, 'utf8')).rules.map((r) => [r.id, r.strikeSelection?.expiry])));

// ---- day 1
const a = await boot({ ...common, start: '09:57:20', title: 'expiry-day1', beforeBackend: prices(OLD) });
await a.balance(1_000_000); await S.go(a.page, 'automation');
const form = {}; const pics = {};
const add1 = (t, key, option) => U.algo1Rule(t.page, { ...window_, entry: { mode: 'IMMEDIATE' }, exit: { mode: 'NONE' }, option }, { before: async () => { form[key] = { before: await shown(t.page, 'Expiry Date') }; } });
a.log('SAVE step', await add1(a, 'step', { type: 'CE', mode: 'ATM_OFFSET', moneyness: 'ATM' })); await S.sleep(1500);
form.step.after = await shown(a.page, 'Expiry Date'); pics.step = await a.shot('form-after-saving');
const step = (await a.algo1()).rules.at(-1).id;
a.log('SAVE delta', await add1(a, 'delta', { type: 'CE', mode: 'DELTA', delta: 0.3 })); const delta = (await a.algo1()).rules.at(-1).id;
await U.master(a.page, 'Automation', true); await S.go(a.page, 'ha-hold');
a.log('SAVE algo2', await U.algo2Rule(a.page, { ...window_, squareOn: true, delaySec: 0, stopPts: false, option: { type: 'PE', mode: 'ATM_OFFSET', moneyness: 'ATM' } }, { before: async () => { form.algo2 = { before: await shown(a.page, 'Expiry') }; } })); await S.sleep(1500);
form.algo2.after = await shown(a.page, 'Expiry'); const ha = (await a.algo2()).rules.at(-1).id;
await U.master(a.page, 'HA Hold', true);
// in the next minute: the app does not buy on a candle that it did not see from its start
const green = async (t, e) => { await t.second(2); await t.price(con(e, 'PE'), 100.5); };
await green(a, OLD);
await a.wait(async () => Object.keys(await buys(a)).length === 3, 50_000, 500);
const day1 = await buys(a); const saved = stored(a); a.log('day 1', { form, saved, day1 }); await a.shot('algo2');
await a.until(a.at('10:01:06')); a.log('open after square-off', Object.keys({ ...(await a.algo1()).activeEntries, ...(await a.algo2()).activeEntries }));
await a.browser.close(); a.be.kill(); a.fake.kill(); a.webServer.close(); await S.sleep(4000);

// ---- day 2: the broker's list no longer has the contracts that are over
const file = `${a.s.app}/backend/.cache/instruments.json`; const time = (e) => Date.parse(`${e.slice(0, 2)} ${e.slice(2, 5)} ${e.slice(5)}`);
fs.writeFileSync(file, JSON.stringify(a.instruments.filter((i) => !i.expiry || !(time(i.expiry) < time('29DEC2026') + 1))));
const t = await boot({ ...common, day: '2026-12-30', start: '09:56:00', title: 'expiry', beforeBackend: prices(NEXT) });
const { page } = t; await S.sleep(3000);
t.log('master switches', { algo1: (await t.algo1()).masterEnabled, algo2: (await t.algo2()).masterEnabled });
await U.master(page, 'Automation', true); await S.go(page, 'ha-hold'); await U.master(page, 'HA Hold', true);
await green(t, NEXT); await S.sleep(20_000);
const day2 = await buys(t), s1 = await t.algo1(), s2 = await t.algo2();
const card = (i) => page.locator('button.text-left', { hasText: 'NIFTY' }).nth(i).innerText().then((x) => x.replace(/\n+/g, ' / ')).catch(() => '');
const said = async () => (await page.locator('p.text-rose-300, p.text-amber-300, div.text-rose-300').allInnerTexts()).join(' | ').slice(0, 200) || 'no message';
pics.algo2 = await t.shot('algo2'); const card2 = await card(0), said2 = await said();
await S.go(page, 'automation'); await S.sleep(1500); const card1 = await card(0), said1 = await said();
const fact = (id, s, cardText, msg) => ({ day1: day1[id], day2: day2[id] || 'no trade', savedExpiry: saved[id], state: s.ruleStates[id], contractInUse: Object.values(s.legContracts?.[id] || {}).map((x) => x?.symbol).filter(Boolean)[0], card: cardText, message: msg });
const next = (id) => !!day2[id]?.every((x) => x.startsWith(`NIFTY${NEXT.slice(0, 5)}`));
const RIGHT = `day 1 trades ${OLD}, day 2 trades ${NEXT} without touching the rule`;
t.log('backend about the expiry', fs.readFileSync(`${t.s.logs}/backend.log`, 'utf8').split('\n').filter((l) => /expir/i.test(l)).slice(-5).map((l) => l.slice(0, 200)));

// open the rule on day 2, look at the form, press Save again
await page.locator('button.text-left', { hasText: 'NIFTY CE (ATM)' }).first().click(); await S.sleep(2500);
const look = { list: await shown(page, 'Expiry Date'), message: await said() }; pics.day2 = await t.shot('form-on-day-2');
t.check('X-expiry-step', 'Algo 1: rule with "Nearest Active Expiry" and strike ATM, after the expiry day', RIGHT, { ...fact(step, s1, card1, said1), listOnDay1BeforeSaving: form.step.before, listOnDay1AfterSaving: form.step.after, formOnDay2: look }, next(step), pics.day2);
t.check('X-expiry-delta', 'Algo 1: rule with "Nearest Active Expiry" and strike by delta, after the expiry day', RIGHT, fact(delta, s1, await card(1), said1), next(delta), await t.shot('delta'));
t.check('X-expiry-algo2', 'Algo 2: rule with "Nearest Active" and strike ATM, after the expiry day', RIGHT, { ...fact(ha, s2, card2, said2), listOnDay1BeforeSaving: form.algo2.before, listOnDay1AfterSaving: form.algo2.after }, next(ha), pics.algo2);
const again = await U.press(page, 'Save & Enable Rule', 'Saved:'); await S.sleep(7000); const d3 = await buys(t);
t.check('X-expiry-resave', 'The same Algo 1 rule: pressing "Save & Enable Rule" again on day 2', `the rule now trades ${NEXT}`, { app: again.slice(0, 160), day2: d3[step] || 'no trade', savedExpiry: stored(t)[step], listShows: await shown(page, 'Expiry Date') }, !!d3[step], await t.shot('saved-again'));
const fresh = await add1(t, 'fresh', { type: 'CE', mode: 'ATM_OFFSET', moneyness: 'ATM' }); await S.sleep(7000); const id = (await t.algo1()).rules.at(-1).id; const d4 = await buys(t);
t.log('control: a new rule with "Nearest Active Expiry" on day 2', { app: fresh.slice(0, 100), traded: d4[id] || 'no trade' });
if (!d4[id]) t.check('X-expiry-control', 'A new rule with "Nearest Active Expiry" on day 2', `trades ${NEXT} at once`, { app: fresh, traded: 'no trade' }, false);
await t.finish();
