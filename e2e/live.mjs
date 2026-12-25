// Real trading mode in the browser against a pretended Angel One with its own order book (fakeBroker.mjs, FAKE_LIVE=1).
// Nothing can reach the real broker (preload.mjs blocks every outside connection).
//   node live.mjs   (PART=1: by hand and Algo 1; PART=2: Algo 2, restart; both parts can run side by side on two copies)
import fs from 'node:fs';
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const N = (strike, type = 'CE') => `NIFTY12JAN27${strike}${type}`;
const M = N(25000), A = [N(25100), N(25100, 'PE')], B = [N(25200), N(25200, 'PE')], D = N(25400), F = N(25500), G = N(25600);
const DEL = 'SBIN-EQ';
const all = [DEL, M, ...A, ...B, D, F, G];
const t = await boot({ name: process.env.RUN || 'repair', start: '10:05:10', title: 'live', env: { ENABLE_TRADING: 'true', FAKE_LIVE: '1', MAX_ORDER_QTY: '1800', MAX_ORDER_VALUE: '500000' },
    beforeBackend: async (x) => { await x.price('Nifty 50', 25800); for (const k of all) await x.price(k, 100); } });
const { page, s } = t;
const btn = (n) => page.getByRole('button', { name: n, exact: true });
const broker = () => S.admin(s, 'orders');
const held = async (sym) => { return (await broker()).positions.filter((x) => x.tradingsymbol === sym).reduce((n, p) => n + Number(p.netqty), 0); };
const of = async (sym, side) => (await broker()).orders.filter((o) => o.tradingsymbol === sym && (!side || o.transactiontype === side));
const short = (o) => o && `${o.transactiontype} ${o.quantity} ${o.ordertype} ${o.price} -> ${o.status} ${o.filledshares} @ ${o.averageprice}`;
const watched = async () => (await t.get('/api/risk/status')).positions.map((p) => p.symbol).sort();
const mode = async () => (await t.get('/api/broker/mode')).mode;
const open1 = async () => Object.values((await t.algo1()).activeEntries), open2 = async () => Object.values((await t.algo2()).activeEntries);
const plan = (...next) => S.admin(s, 'plan', { next });
const toReal = async () => { await page.getByRole('button', { name: /Switch to Real Trade/ }).click(); await page.locator('#live-confirm-title').waitFor(); const pic = await t.shot('confirm'); await page.locator('.modal-card button', { hasNotText: 'Cancel' }).last().click(); return pic; };
const ticket = async ({ side = 'BUY', sym, type = 'MARKET', price, product = 'INTRADAY' }) => {
    await S.go(page, 'terminal'); await btn(side).first().click(); await page.getByPlaceholder('Search any stock, IPO, or F&O...').fill(sym); await S.sleep(900);
    const sug = page.locator('div.z-30 button', { hasText: sym }).first(); if (await sug.count()) await sug.click(); await S.sleep(900);
    await page.locator('select', { has: page.locator('option[value=LIMIT]') }).first().selectOption(type);
    await page.locator('select', { has: page.locator('option[value=DELIVERY]') }).first().selectOption(product);
    if (price) await page.locator('input[type=number][step="0.05"][min="0"]').first().fill(String(price));
    await page.locator('form button[type=submit]', { hasText: /PAPER|REAL/ }).click(); await S.sleep(300);
    await page.getByRole('button', { name: /^Confirm (BUY|SELL)$/ }).click(); await S.sleep(1800);
    return page.locator('div.mb-4.rounded-lg.p-3').first().innerText().catch(() => '');
};
const w = { stop: '10:40', square: '10:45', max: 1 };
const option = (strike, type = 'BOTH') => ({ type, expiry: '12JAN2027', mode: 'EXACT_STRIKE', strike });
const hold = { ...w, start: '10:00', squareOn: true, delaySec: 0, stopPts: 20, target: 10, c2c: false };

// ---- the switch
const m0 = await mode();
await page.getByRole('button', { name: /Switch to Real Trade/ }).click(); await btn('Cancel').last().click(); const m1 = await mode();
const pic = await toReal(); await t.wait(async () => (await mode()) === 'LIVE', 15_000); await S.sleep(3000);
t.check('L1', 'Real button, with its confirm window', 'starts in Paper; Cancel keeps Paper; Confirm switches to Real', { atStart: m0, afterCancel: m1, afterConfirm: await mode(), picture: pic }, m0 === 'PAPER' && m1 === 'PAPER' && await mode() === 'LIVE', await t.shot('L1'));

let msg, o;
if (process.env.PART !== '2') {
// ---- by hand
msg = await ticket({ sym: M }); [o] = await of(M);
t.check('L2', 'BUY Market by hand', 'reaches the broker once, as LIMIT 101; filled at 100.05; the message says so; watched', { msg, order: short(o), sent: (await of(M)).length, held: await held(M), watched: await watched() }, o?.ordertype === 'LIMIT' && Number(o.price) === 101 && o.averageprice === 100.05 && /100\.05/.test(msg) && await held(M) === 65 && (await watched()).includes(M), await t.shot('L2'));
msg = await ticket({ sym: M, type: 'LIMIT', price: 90 }); o = (await of(M, 'BUY'))[1]; const was = o?.status; const cancel = await S.api(s, page, `/api/trade/orders/${o?.orderid}/cancel`, {}); o = (await of(M, 'BUY'))[1];
t.check('L3', 'BUY Limit 90, then cancel', 'waits at the broker, then cancelled there', { msg, was, now: o?.status, cancel }, was === 'open' && o.status === 'cancelled' && await held(M) === 65, 'live.log');
await plan('reject'); msg = await ticket({ sym: G }); await S.sleep(1500); const picR = await t.shot('L4');
t.check('L4', 'The broker refuses an order (no margin)', 'the reason is on the screen; nothing held or watched', { msg, order: short((await of(G))[0]), watched: await watched() }, /Margin/i.test(msg) && !(await watched()).includes(G), picR);
await page.getByRole('button', { name: /Switch to Paper Trade/ }).click(); await S.sleep(2500);
t.check('L5', 'Switch to Paper while a real position is open', 'refused', { mode: await mode(), text: (await page.locator('body').innerText()).split('\n').find((l) => /Cannot switch/.test(l)) }, await mode() === 'LIVE', await t.shot('L5'));
await S.go(page, 'positions'); await S.sleep(1500); await page.locator('tr', { hasText: M }).getByRole('button', { name: 'Square Off' }).click(); await S.sleep(500);
const yes = page.getByRole('button', { name: /^Confirm/ }); if (await yes.count()) await yes.first().click();
await t.wait(async () => (await held(M)) === 0, 8000, 200); await S.sleep(1000); o = (await of(M, 'SELL'))[0];
t.check('L6', 'Square Off in the positions table', 'one LIMIT sell, nothing held, not watched', { order: short(o), sells: (await of(M, 'SELL')).length, held: await held(M), watched: await watched() }, o?.ordertype === 'LIMIT' && (await of(M, 'SELL')).length === 1 && await held(M) === 0 && !(await watched()).includes(M), await t.shot('L6'));

// ---- Algo 1, CE + PE, and the Stop Loss of the risk rules
await S.go(page, 'automation'); t.log('risk', await U.riskRules(page, { sl: 5 }));
const s1 = await U.algo1Rule(page, { ...w, start: '10:00', entry: { mode: 'IMMEDIATE' }, exit: { mode: 'NONE' }, option: option(25100) }); await U.master(page, 'Automation', true);
const in1 = await t.wait(async () => (await held(A[0])) === 65 && (await held(A[1])) === 65, 15_000, 200); await S.sleep(1000);
t.check('L7', 'Algo 1, CE + PE bought at the start time', '65 of each, LIMIT, cost = the price really filled', { s1, orders: [short((await of(A[0]))[0]), short((await of(A[1]))[0])], cost: (await open1()).map((e) => e.fillPrice ?? e.entryPrice), watched: await watched() }, in1 && (await open1()).length === 2 && (await open1()).every((e) => (e.fillPrice ?? e.entryPrice) === 100.05), await t.shot('L7'));
let at = await t.price(A[0], 95); await t.wait(async () => (await held(A[0])) === 0, 8000, 50); const took = t.now() - at; await S.sleep(1500);
t.check('L8', 'Stop Loss 5 on the CE', 'the CE is sold once, the PE stays', { sells: (await of(A[0], 'SELL')).map(short), held: [await held(A[0]), await held(A[1])], ms: took }, (await of(A[0], 'SELL')).length === 1 && await held(A[0]) === 0 && await held(A[1]) === 65, await t.shot('L8'));
await plan('lost'); await t.price(A[1], 95); await S.sleep(2000); for (let i = 1; i < 8; i += 1) { await t.price(A[1], 95 - i / 10); await S.sleep(700); }
t.check('L9', 'Stop Loss on the PE: sold, but the answer of the broker gets lost', 'never sold twice; the trade ends', { sells: (await of(A[1], 'SELL')).map(short), held: await held(A[1]), open: (await open1()).length, watched: await watched() }, (await of(A[1], 'SELL')).length === 1 && await held(A[1]) === 0 && (await open1()).length === 0, await t.shot('L9'));
t.log('risk', await U.riskRules(page, { sl: false }));

msg = await ticket({ sym: DEL, product: 'DELIVERY' }); await S.go(page, 'positions'); await S.sleep(1500); await page.locator('tr', { hasText: DEL }).getByRole('button', { name: 'Square Off' }).click(); await S.sleep(2500);
{ const left = (await broker()).positions.filter((p) => p.tradingsymbol === DEL).map((p) => [p.producttype, p.netqty]);
t.check('L6b', 'Square Off of a delivery position', 'sold as DELIVERY; no new intraday position', { msg, orders: (await of(DEL)).map((x) => `${x.producttype} ${short(x)}`), left }, left.length === 1 && left[0][0] === 'DELIVERY' && left[0][1] === '0', await t.shot('L6b')); }
}
if (process.env.PART !== '1') {
// ---- Algo 2, CE + PE
await S.go(page, 'ha-hold'); const s2 = await U.algo2Rule(page, { ...hold, option: option(25200) }); await U.master(page, 'HA Hold', true);
await t.second(2); for (const b of B) await t.price(b, 101);
const in2 = await t.wait(async () => (await held(B[0])) === 65 && (await held(B[1])) === 65, 12_000, 200); await S.sleep(1000);
t.check('L10', 'Algo 2, CE + PE, green candle', '65 of each at 101.05', { s2, orders: [short((await of(B[0]))[0]), short((await of(B[1]))[0])], cost: (await open2()).map((e) => e.fillPrice) }, in2 && (await open2()).every((e) => e.fillPrice === 101.05), await t.shot('L10'));
await t.price(B[0], 112); await t.wait(async () => (await held(B[0])) === 0, 8000, 50); await S.sleep(1500); const row = (await t.algo2()).tradeLog.find((r) => r.side === 'SELL') || {};
t.check('L11', 'Algo 2 profit target on the CE', 'sold once at 111.95; the PE stays', { sells: (await of(B[0], 'SELL')).map(short), booked: [row.fillPrice, row.exitReason], held: [await held(B[0]), await held(B[1])] }, (await of(B[0], 'SELL')).length === 1 && row.fillPrice === 111.95 && await held(B[1]) === 65, await t.shot('L11'));
await plan('part'); const s3 = await U.algo2Rule(page, { ...hold, lots: 2, option: option(25400, 'CE') });
await t.second(2); await t.price(D, 101); await t.wait(async () => (await of(D)).some((x) => x.status === 'cancelled'), 15_000, 200); await S.sleep(1500); o = (await of(D, 'BUY'))[0];
const eD = (await open2()).find((e) => e.symbol === D);
t.check('L12', 'Algo 2 buys 130, the broker fills only 65', 'the rest is cancelled; the trade has 65', { s3, order: short(o), trade: eD && [eD.quantity, eD.fillPrice], held: await held(D) }, o?.status === 'cancelled' && eD?.quantity === 65 && await held(D) === 65, await t.shot('L12'));

// ---- the program stops while real trades are open
await S.sleep(1500); const before = { held: [await held(B[1]), await held(D)], orders: (await broker()).orders.length };
await t.restartBackend(1000); await S.sleep(8000); await page.reload(); await S.sleep(4000);
const back = { mode: await mode(), watched: await watched(), algo2: (await open2()).map((e) => [e.symbol, e.quantity]), risk: (await t.get('/api/risk/status')).unwatched, newOrders: (await broker()).orders.length - before.orders };
const words = (await page.locator('body').innerText()).split('\n').filter((l) => /real|unwatched|not watched|last run/i.test(l)).slice(0, 8); const picX = await t.shot('L13');
await t.price(D, 75); await S.sleep(4000);
t.check('L13', 'The backend is killed with two real trades open and started again; then the stop of one is reached', 'the trades go on being watched and the stop sells', { before, back, words, soldAtTheStop: await held(D) === 0, orders: (await of(D)).map(short) }, await held(D) === 0, picX);
if (await mode() === 'PAPER') { await toReal(); await S.sleep(8000); }
t.check('L14', 'After that, in Real mode', 'the stop has sold the 65 once; the other trade is watched', { mode: await mode(), held: [await held(B[1]), await held(D)], watched: await watched(), algo2: (await open2()).map((e) => [e.symbol, e.quantity]), orders: (await of(D)).map(short) }, await held(D) === 0 && (await of(D, 'SELL')).length === 1 && (await watched()).includes(B[1]), await t.shot('L14'));

}
// ---- Exit All, back to Paper
const screen = async () => /Real trading active/.test(await page.locator('body').innerText()) ? 'LIVE' : 'PAPER';
msg = await ticket({ sym: F }); await S.go(page, 'automation'); await S.sleep(1000); await page.getByRole('button', { name: /^Exit All/ }).click();
const flat = await t.wait(async () => (await broker()).positions.every((p) => Number(p.netqty) === 0), 12_000, 200); await S.sleep(2000);
t.check('L15', 'Exit All with an algo trade and one by hand', 'the broker holds nothing; nothing watched; algos paused', { flat: Boolean(flat), notFlat: (await broker()).positions.filter((p) => Number(p.netqty)).map((p) => [p.tradingsymbol, p.netqty]), watched: await watched(), paused: [(await t.algo1()).entriesPaused, (await t.algo2()).entriesPaused] }, flat && !(await watched()).length && (await t.algo1()).entriesPaused && (await t.algo2()).entriesPaused, await t.shot('L15'));
await page.getByRole('button', { name: /Switch to Paper Trade/ }).click(); await S.sleep(3000);
t.check('L16', 'Back to Paper', 'Paper', await mode(), await mode() === 'PAPER', await t.shot('L16'));

if (process.env.PART !== '1') {
    // Killed with a real trade open that is then closed at the broker, outside the app.
    await S.sleep(500); await toReal(); await S.sleep(3000); msg = await ticket({ sym: M }); const had = await held(M);
    t.be.kill(); await S.sleep(500); await S.admin(s, 'close', { sym: M }); await t.restartBackend(200); await S.sleep(8000);
    await t.until(t.now() + 32_000); // the page is not loaded again: it asks for the mode every 30 s
    t.check('L16b', 'Killed with a real trade open that was closed at the broker meanwhile', 'starts in Paper, nothing watched, the open page shows Paper', { msg, had, mode: await mode(), screen: await screen(), watched: await watched(), sells: (await of(M, 'SELL')).length }, had === 65 && await mode() === 'PAPER' && await screen() === 'PAPER' && !(await watched()).length && !(await of(M, 'SELL')).length, await t.shot('L16b'));
}
const { orders } = await broker();
const wrong = orders.filter((x) => x.ordertype !== 'LIMIT' || x.variety !== 'NORMAL' || x.duration !== 'DAY' || (x.exchange === 'NFO' && Number(x.quantity) % 65) || !(Number(x.price) > 0) || Math.abs(x.price * 20 - Math.round(x.price * 20)) > 1e-6);
t.check('L17', 'Every order the broker got', 'LIMIT, NORMAL, DAY, whole lots, price in steps of 0.05', { orders: orders.length, wrong: wrong.map(short), example: orders[0] }, orders.length >= 7 && !wrong.length, 'orders.jsonl');
const errors = fs.readFileSync(`${s.logs}/backend.log`, 'utf8').split('\n').filter((l) => /uncaughtException|unhandledRejection|TypeError|ReferenceError/.test(l));
t.check('L18', 'Program errors in the backend log', 'none', errors.slice(0, 5), errors.length === 0, 'backend.log');
await t.finish();
