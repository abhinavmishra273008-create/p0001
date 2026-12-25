// The app after the big rework: starts, trades by hand and with both algos, survives a restart, and Exit All closes everything.
//   sh e2e/setup.sh repair 18090 15190; node restart.mjs   (~2 min)
import fs from 'node:fs';
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const M = 'NIFTY12JAN2725000CE', A = 'NIFTY12JAN2725100CE', B = 'NIFTY12JAN2725200CE', C = 'NIFTY12JAN2725300CE';
const t = await boot({ name: process.env.RUN || 'repair', api: 18090, web: 15190, fake: 19090, start: '10:05:10', title: 'restart', beforeBackend: async (x) => { await x.price('Nifty 50', 25800); for (const k of [M, A, B, C]) await x.price(k, 100); } });
const { page, s } = t;
const btn = (n) => page.getByRole('button', { name: n, exact: true });
const snap = () => t.get('/api/account/snapshot');
const net = async (sym) => (await snap()).positions.data.filter((p) => p.tradingsymbol === sym).reduce((a, p) => a + Number(p.netqty), 0);
const orders = async () => (await t.get('/api/trade/orders')).data;
const post = async (p, b = {}) => S.api(s, page, p, b);
const ticket = async ({ side = 'BUY', sym, type = 'MARKET', price }) => {
    await btn(side).first().click(); await page.getByPlaceholder('Search any stock, IPO, or F&O...').fill(sym); await S.sleep(900);
    const sug = page.locator('div.z-30 button', { hasText: sym }).first(); if (await sug.count()) await sug.click(); await S.sleep(900);
    await page.locator('select', { has: page.locator('option[value=LIMIT]') }).first().selectOption(type);
    if (price) await page.locator('input[type=number][step="0.05"][min="0"]').first().fill(String(price));
    await page.locator('form button[type=submit]', { hasText: /PAPER|REAL/ }).click(); await S.sleep(300);
    await page.getByRole('button', { name: /^Confirm (BUY|SELL)$/ }).click(); await S.sleep(1200);
    return page.locator('div.mb-4.rounded-lg.p-3').first().innerText().catch(() => '');
};

await t.balance(1_000_000); await S.go(page, 'terminal');
let msg = await ticket({ sym: M }); let o = (await orders())[0];
t.check('R1', 'BUY Market by hand', 'filled at the ask 100.05; the message says so; risk watches it', { msg, status: o.status, fill: o.averageprice, held: await net(M), watched: (await t.get('/api/risk/status')).positions.map((p) => [p.symbol, p.quantity, p.entryPrice]) }, o.status === 'complete' && o.averageprice === 100.05 && /100\.05/.test(msg) && await net(M) === 65, await t.shot('R1'));
msg = await ticket({ sym: M, type: 'LIMIT', price: 90 }); o = (await orders())[0]; const waiting = o.status; const picL = await t.shot('R2');
const cancel = await post(`/api/trade/orders/${o.orderid}/cancel`); const after = (await orders())[0];
t.check('R2', 'BUY Limit 90 with the price at 100, then cancel it (API)', 'the message says it waits; cancelled; still 65 held', { msg, waiting, cancel, after: after.status, held: await net(M) }, /not filled yet/.test(msg) && waiting !== 'complete' && cancel.ok && after.status === 'cancelled' && await net(M) === 65, picL);
msg = await ticket({ sym: C, type: 'LIMIT', price: 80 }); // goes on waiting over the restart

// both algos, one contract each
await S.go(page, 'automation'); const w = { stop: '10:40', square: '10:45', max: 1 };
const option = (strike) => ({ type: 'CE', expiry: '12JAN2027', mode: 'EXACT_STRIKE', strike });
const s1 = await U.algo1Rule(page, { ...w, start: '10:00', entry: { mode: 'IMMEDIATE' }, exit: { mode: 'NONE' }, option: option(25100) }); await U.master(page, 'Automation', true);
const in1 = await t.wait(async () => (await net(A)) === 65, 15_000, 200); const pic1 = await t.shot('R3');
t.check('R3', 'Algo 1 rule "buy at start time"', 'saved; buys 65', { s1, held: await net(A) }, s1.startsWith('OK') && in1, pic1);
await S.go(page, 'ha-hold');
const s2 = await U.algo2Rule(page, { ...w, start: '10:00', squareOn: true, delaySec: 0, stopPts: 20, target: 10, c2c: false, option: option(25200) }); await U.master(page, 'HA Hold', true);
await t.second(2); // it buys from the first candle that the app sees from its start
await t.price(B, 101); const in2 = await t.wait(async () => (await net(B)) === 65, 10_000, 200); const e2 = Object.values((await t.algo2()).activeEntries)[0]; const pic2 = await t.shot('R4');
t.check('R4', 'Algo 2 rule, green candle', 'saved; buys 65; target = fill + 10', { s2, held: await net(B), fill: e2?.fillPrice }, s2.startsWith('OK') && in2 && e2?.fillPrice === 101.05, pic2);

// restart: hard stop, as when the computer loses power
await S.sleep(1500); const before = await snap(); const old = { orders: (await orders()).length, coins: before.coins, start: before.startingCoins, held: [await net(M), await net(A), await net(B)] };
await t.restartBackend(1000); await S.sleep(4000); await page.reload(); await S.sleep(3000);
const now = await snap(); const risk = await t.get('/api/risk/status'); const a1 = await t.algo1(), a2 = await t.algo2();
const fresh = { orders: (await orders()).length, coins: now.coins, start: now.startingCoins, held: [await net(M), await net(A), await net(B)] };
const trades = { algo1: Object.values(a1.activeEntries).map((e) => e.symbol), algo2: Object.values(a2.activeEntries).map((e) => e.symbol), watched: risk.positions.map((p) => p.symbol).sort(), unwatched: risk.unwatched?.length };
await S.go(page, 'positions'); await S.sleep(1000);
t.check('R5', 'The backend is killed and started again', 'same orders, money and positions; both algos still have their trade; all three are watched', { old, fresh, trades }, JSON.stringify(old) === JSON.stringify(fresh) && trades.algo1[0] === A && trades.algo2[0] === B && trades.watched.join() === [M, A, B].sort().join() && !trades.unwatched, await t.shot('R5'));
await t.price(B, 112); const hit = await t.wait(async () => (await net(B)) === 0, 10_000, 200); const row = (await t.algo2()).tradeLog.find((r) => r.side === 'SELL') || {};
t.check('R6', 'Algo 2 target after the restart', 'sold at the bid 111.95, reason PROFIT_TARGET_HIT', { held: await net(B), price: row.fillPrice, reason: row.exitReason }, hit && row.fillPrice === 111.95 && row.exitReason === 'PROFIT_TARGET_HIT', await (S.go(page, 'ha-hold').then(() => t.shot('R6'))));
await t.price(C, 79); const late = await t.wait(async () => (await net(C)) === 65, 8000, 200);
t.check('R7', 'Limit order from before the restart, the price gets there', 'filled and watched', { held: await net(C), watched: (await t.get('/api/risk/status')).positions.some((p) => p.symbol === C) }, late && (await t.get('/api/risk/status')).positions.some((p) => p.symbol === C), 'log');

await S.go(page, 'automation'); await S.sleep(1000); await page.getByRole('button', { name: /^Exit All/ }).click();
const flat = await t.wait(async () => (await net(M)) + (await net(A)) + (await net(C)) === 0, 12_000, 200); await S.sleep(1500); const pic8 = await t.shot('R8');
const end = { message: (await page.locator('body').innerText()).split('\n').find((l) => /^Closed:/.test(l)), positions: (await t.get('/api/risk/status')).positions.length, paused: [(await t.algo1()).entriesPaused, (await t.algo2()).entriesPaused] };
t.check('R8', 'Exit All', 'all sold; the message names them; both algos paused', { flat: Boolean(flat), ...end }, flat && end.positions === 0 && end.paused[0] && end.paused[1] && Boolean(end.message), pic8);

const table = (await page.locator('table', { hasText: 'Initial (Entry)' }).first().innerText()).replace(/\s+/g, ' ');
t.check('R8b', 'Trade list under the chart of Algo 1', 'one row: bought at 100.05, sold at 99.95', table, /1 [\d:]+ @ ₹100\.05 [\d:]+ @ ₹99\.95 -0\.10/.test(table) && !/ 2 [\d:—]/.test(table), pic8);

const errors = fs.readFileSync(`${s.logs}/backend.log`, 'utf8').split('\n').filter((l) => /uncaughtException|unhandledRejection|TypeError|ReferenceError/.test(l));
t.check('R10', 'Program errors in the backend log', 'none', errors.slice(0, 5), errors.length === 0, 'log');
await t.finish();
