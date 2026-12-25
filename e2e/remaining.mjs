// The last open defects of Round 1 (screens, first candle, gap after a restart), each through the real screens.
//   sh e2e/setup.sh repair 18090 15190; node remaining.mjs   (~5 min)
import fs from 'node:fs';
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const M = 'NIFTY12JAN2725000CE', B = 'NIFTY12JAN2725200CE', Q = 'NIFTY12JAN2725300CE';
const t = await boot({ name: process.env.RUN || 'repair', api: 18090, web: 15190, fake: 19090, start: '10:05:20', title: 'remaining', beforeBackend: async (x) => { await x.price('Nifty 50', 25800); for (const k of [M, B, Q]) await x.price(k, 100); } });
const { page, s } = t;
const btn = (n) => page.getByRole('button', { name: n, exact: true });
const text = () => page.locator('body').innerText();
const snap = () => t.get('/api/account/snapshot');
const net = async (sym) => (await snap()).positions.data.filter((p) => p.tradingsymbol === sym).reduce((a, p) => a + Number(p.netqty), 0);
const orders = async () => (await t.get('/api/trade/orders')).data;
const errorText = async () => (await page.locator('p.text-rose-300').first().innerText({ timeout: 3000 }).catch(() => ''));
const okText = async () => (await page.locator('p.text-emerald-300').first().innerText({ timeout: 3000 }).catch(() => ''));
const ticket = async ({ side = 'BUY', sym, type = 'MARKET', price }) => {
    await btn(side).first().click(); await page.getByPlaceholder('Search any stock, IPO, or F&O...').fill(sym); await S.sleep(900);
    const sug = page.locator('div.z-30 button', { hasText: sym }).first(); if (await sug.count()) await sug.click(); await S.sleep(900);
    await page.locator('select', { has: page.locator('option[value=LIMIT]') }).first().selectOption(type);
    if (price) await page.locator('input[type=number][step="0.05"][min="0"]').first().fill(String(price));
    await page.locator('form button[type=submit]', { hasText: /PAPER|REAL/ }).click(); await S.sleep(300);
    await page.getByRole('button', { name: /^Confirm (BUY|SELL)$/ }).click(); await S.sleep(1200);
};

// ---- L2 balance banner
await t.balance(1_000_000); const banner = (await text()).match(/[^\n]*10,00,000[^\n]*/g) || [];
await S.go(page, 'terminal'); const top = await page.locator('main').innerText();
t.check('L2', 'Save Paper Balance 10,00,000', 'the banner at the top shows it without a refresh', { inBanner: top.split('\n').filter((l) => /10,00,000/.test(l)), banner }, /10,00,000/.test(top.split('\n').slice(0, 12).join('\n')), await t.shot('L2'));

// ---- Cancel button, L4
await ticket({ sym: M, type: 'LIMIT', price: 90 }); await S.go(page, 'orders'); await S.sleep(3500);
const pic = await t.shot('cancel-before'); page.dialogs.length = 0; await btn('Cancel order').first().click(); await S.sleep(2500);
const o = (await orders())[0];
t.check('L4-cancel', 'Order book: "Cancel order" on a waiting order', 'asks, cancels, says so; the button is gone', { asked: page.dialogs, status: o.status, message: await okText(), buttons: await btn('Cancel order').count(), before: pic }, page.dialogs.length === 1 && o.status === 'cancelled' && await btn('Cancel order').count() === 0, await t.shot('cancel-after'));

// ---- L4 square off asks, M17 short position and names
await S.go(page, 'terminal'); await ticket({ sym: M }); await ticket({ side: 'SELL', sym: Q }); await S.go(page, 'positions'); await S.sleep(1500);
const rowOf = async (sym) => (await page.locator('tr', { hasText: sym }).first().innerText()).replace(/\s+/g, ' ');
const rows = { long: await rowOf(M), short: await rowOf(Q).catch(() => 'no row') };
t.check('M17', 'Positions page: 65 bought of one contract, 65 sold of another', 'the short one shows -65, the price it was sold at and SHORT; strike and expiry are right', rows, /25,000/.test(rows.long) && /12JAN2027/.test(rows.long) && /-65/.test(rows.short) && /99\.95/.test(rows.short) && /SHORT/.test(rows.short), await t.shot('M17'));
page.dialogs.length = 0; await page.locator('tr', { hasText: Q }).getByRole('button', { name: 'Square Off' }).click(); await S.sleep(2500);
t.check('L4-square', 'Square Off on the short position', 'asks first; then buys back', { asked: page.dialogs, held: await net(Q) }, page.dialogs.length === 1 && await net(Q) === 0, await t.shot('L4-square'));

// ---- M7 day P&L of the risk panel, L3
await S.go(page, 'automation'); await S.sleep(3500); const account = await snap();
const card = (await page.locator('div', { hasText: /^Live Day P&L/ }).last().innerText()).replace(/\s+/g, ' ');
t.check('M7', 'Risk panel "Live Day P&L" with Universal Exit off, after closed trades', 'the same as the account snapshot', { card, netDayPnl: account.netDayPnl, dayPnl: account.dayPnl }, Math.abs(Number(card.replace(/[^\d.-]/g, '')) - account.netDayPnl) < 0.02, await t.shot('M7'));
const ctc = page.locator('div.space-y-1\\.5').filter({ hasText: 'Cost-to-Cost (pts)' }); await ctc.locator('input:not([type=checkbox])').nth(0).fill('5'); await ctc.locator('input:not([type=checkbox])').nth(1).fill('8'); await S.sleep(300);
const hint = (await ctc.innerText()).split('\n').at(-1); await btn('Save & Apply Risk Rules').click(); await S.sleep(1200); const refused = await errorText();
t.check('L3', 'Cost-to-Cost: move stop to 8, activate at 5', 'the hint says it cannot be saved, and so does the backend', { hint, refused }, /cannot be saved/.test(hint) && /Move stop to.*less than/.test(refused), await t.shot('L3'));
await ctc.locator('input:not([type=checkbox])').nth(0).fill('10'); await ctc.locator('input:not([type=checkbox])').nth(1).fill('0'); await btn('Save & Apply Risk Rules').click(); await S.sleep(1200);

const m2 = await U.algo1Rule(page, { symbol: Q, start: '11:00', stop: '10:00', square: '09:30' });
t.check('B1-order-algo1', 'Algo 1: start 11:00, stop 10:00, square-off 09:30', 'refused with a clear message', m2, /ERROR.*must be before/.test(m2), await t.shot('order-algo1'));

// ---- M11 Algo 1, L5 text
const option = (strike) => ({ type: 'BOTH', expiry: '12JAN2027', mode: 'EXACT_STRIKE', strike }); const late = { start: '14:00', stop: '14:30', square: '15:00', max: 1 };
const s1 = await U.algo1Rule(page, { ...late, option: option(25100) }); const both = (await text()).split('\n').find((l) => /^CE \+ PE:/.test(l));
await U.algo1Rule(page, { option: { }, entry: { mode: 'IMMEDIATE' } }, { edit: true }); const atStart = (await text()).split('\n').find((l) => /^CE \+ PE:/.test(l));
t.check('L5-text', 'Text of a CE + PE rule', '"at the start time" only for that entry mode', { greenCandle: both, startTime: atStart }, /when its entry rule fires/.test(both) && /at the start time/.test(atStart), await t.shot('L5-text'));
await S.field(page, 'Lots (1 lot', 'input').fill('7'); const masterBtn = page.getByRole('button', { name: /^Automation (ON|OFF)/ }); if ((await masterBtn.innerText()).includes(' ON')) { await masterBtn.click(); await S.sleep(1200); }
const kept = await S.field(page, 'Lots (1 lot', 'input').inputValue(); await masterBtn.click(); await S.sleep(1500); const st1 = await t.algo1(); const no1 = await errorText();
t.check('M11-algo1', 'Algo 1: 7 lots typed, not saved; main switch OFF, then ON', 'the typed value stays; ON is refused with the reason; the saved rule is unchanged', { s1, kept, no1, on: st1.masterEnabled, savedLots: st1.rules.map((r) => r.lots) }, kept === '7' && /not saved/.test(no1) && !st1.masterEnabled && st1.rules.every((r) => r.lots === 1), await t.shot('M11-algo1'));

// ---- Algo 2: a stop must be chosen, M11, H6 first candle, M4 colours
await S.go(page, 'ha-hold'); const live = { start: '10:00', stop: '10:40', square: '10:45', max: 3, delaySec: 0, c2c: false };
const noStop = await U.algo2Rule(page, { ...live, stopPts: null, option: { ...option(25200), type: 'CE' } });
t.check('M4-stop', 'Algo 2 rule without a chosen stop', 'refused: choose a stop', { noStop, rules: (await t.algo2()).rules.length }, /Choose a stop/.test(noStop), await t.shot('M4-stop'));
await t.second(20); const s2 = await U.algo2Rule(page, { stopPts: 40 }, { edit: true }); const c2cSaved = (await t.algo2()).settings.risk;
await S.field(page, 'Lots').fill('9'); await page.getByRole('button', { name: /^HA Hold (ON|OFF)/ }).click().catch(() => {}); await S.sleep(1200); if ((await t.algo2()).masterEnabled === false) { await page.getByRole('button', { name: /^HA Hold OFF/ }).click(); await S.sleep(1200); }
const no2 = await errorText(); const st2 = await t.algo2(); await btn('▶ Enter Now (Manual Start)').click(); await S.sleep(1200); const no3 = await errorText();
t.check('M11-algo2', 'Algo 2: 9 lots typed, not saved; main switch ON; Enter Now', 'both refused; the saved rule keeps 1 lot; nothing bought', { s2, no2, no3, on: st2.masterEnabled, lots: st2.rules.map((r) => r.lots), held: await net(B) }, /not saved/.test(no2) && /not saved/.test(no3) && !st2.masterEnabled && st2.rules.every((r) => r.lots === 1) && await net(B) === 0, await t.shot('M11-algo2'));
await page.locator('button.text-left', { hasText: '25200' }).first().click(); await S.sleep(800);
if (new Date(t.now()).getUTCSeconds() > 40) await t.second(5);
// a new contract in the middle of the minute: restart, so that the first ticks come now
await t.second(20); await t.restartBackend(500); await S.sleep(3000); await page.reload(); await S.sleep(2500); await U.master(page, 'HA Hold', true);
await t.price(B, 103); await S.sleep(3000); const early = await net(B); const at = t.ist(); const why = fs.readFileSync(`${s.logs}/backend.log`, 'utf8').split('\n').filter((l) => /did not see this candle from its start/.test(l)).length;
await t.second(1); await t.price(B, 104); await S.sleep(300); await t.price(B, 105); const got = await t.wait(() => net(B).then((n) => n === 65), 8000, 200); const e = Object.values((await t.algo2()).activeEntries)[0];
t.check('H6-entry', 'Algo 2: the first ticks after the start come in the middle of a minute and go up', 'no buy on that half candle; it buys on the next one', { checkedAt: at, heldThen: early, logged: why, heldNow: await net(B), fill: e?.fillPrice, at: t.ist() }, early === 0 && why > 0 && got, await t.shot('H6-entry'));
await S.sleep(5500); const fixed = fs.readFileSync(`${s.logs}/backend.log`, 'utf8').split('\n').filter((l) => /completed with the candles of the broker/.test(l)).length; const cacheFile = `${s.app}/backend/.cache/candles/${B}-ONE_MINUTE.json`;
const bars = JSON.parse(fs.readFileSync(cacheFile, 'utf8')).candles.slice(-3);
t.check('H6-candle', 'The half candle after the broker\'s candles came', 'no saved candle is marked as incomplete any more', { fixed, bars: bars.map((b) => [new Date(b.time * 1000 + 19_800_000).toISOString().slice(11, 16), b.open, b.high, b.low, b.close, b.volume, b.partial ?? null]) }, fixed > 0 && bars.every((b) => !b.partial), 'log');
const badge = () => page.locator('span.rounded-full', { hasText: /GREEN|RED|AT COST|WAITING/ }).first().innerText();
await t.price(B, 108); await S.sleep(1500); const green = await badge(); const g = await t.shot('M4-green'); await t.price(B, 92); await S.sleep(1500); const red = await badge();
t.check('M4-colours', 'Algo 2 chart with an open trade: price above, then below the cost', 'GREEN, then RED; Heikin-Ashi candles', { cost: e?.fillPrice, at108: green, at92: red, legend: (await text()).split('\n').find((l) => /Heikin-Ashi · green/.test(l)), green: g }, /GREEN/.test(green) && /RED/.test(red), await t.shot('M4-red'));
await btn('✕').first().click(); await S.sleep(800); const del = await errorText(); page.dialogs.length = 0;
t.check('L11', 'Delete an Algo 2 rule with an open trade', 'says at once that the trade must be closed first', { del, rules: (await t.algo2()).rules.length }, /open trade.*Close the trade first/.test(del), await t.shot('L11'));
await btn('Exit').first().click(); await t.wait(() => net(B).then((n) => n === 0), 6000, 200); const asked = [...page.dialogs]; await U.master(page, 'HA Hold', false); page.dialogs.length = 0; await btn('✕').first().click(); await S.sleep(1200);
t.check('L4-delete', 'Exit a trade by hand, then delete its rule', 'both ask first', { exitAsked: asked, deleteAsked: page.dialogs, rules: (await t.algo2()).rules.length }, asked.length === 1 && page.dialogs.length === 1 && (await t.algo2()).rules.length === 0, await t.shot('L4-delete'));

// ---- M5 two charts
await S.go(page, 'options'); await S.sleep(3000); await btn('CE + PE Charts').click(); await S.sleep(4000); const heads = await page.locator('h3', { hasText: /(CE|PE)$/ }).allInnerTexts();
t.check('M5', 'Option Chain: charts', 'call and put of the same strike side by side', { heads, canvases: await page.locator('canvas').count() }, heads.length === 2 && heads[0].endsWith('CE') && heads[1].endsWith('PE') && heads[0].slice(0, -2) === heads[1].slice(0, -2), await t.shot('M5'));

// ---- M15 kept awake (the recording itself: session.mjs, sessionday.mjs, dayreplay.mjs)
const awake = (await t.get('/api/recorder/status')).keepAwake;
t.check('M15', 'The computer while the market is open', 'the backend asks Windows not to sleep', awake, awake?.wanted && awake.awake, 'log');
const errors = fs.readFileSync(`${s.logs}/backend.log`, 'utf8').split('\n').filter((l) => /uncaughtException|unhandledRejection|TypeError|ReferenceError|CANDLE MISMATCH/.test(l));
t.check('Z', 'Program errors and candle differences in the backend log', 'none', errors.slice(0, 5), errors.length === 0, 'log');
await t.finish();
