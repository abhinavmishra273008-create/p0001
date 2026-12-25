// B5: which price is used when a trade is closed while the price feed is down?
//   Three trades are bought at about 100, the price goes to 110, then the feed is cut (10:02:20, for 70 s). The market falls to 80; the app cannot see it.
//   Contract 1 (Algo 1) and contract 3 (Algo 2): their square-off time (10:03) comes while the feed is down.
//   Contract 2 (Algo 1): the user presses Exit All at 10:03:12.
//   (Seen for real in the first six-hour run: the computer slept for 3 hours and both algos sold at a price from before the sleep.)
//   node stalefeed.mjs   (~5 min)
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const A = 'NIFTY12JAN2725000CE', B = 'NIFTY12JAN2725100CE', C = 'NIFTY12JAN2725200CE', ALL = [A, B, C];
const t = await boot({ name: process.env.RUN || 'func4', api: 18084, web: 15177, fake: 19084, start: '09:59:20', title: 'stalefeed', beforeBackend: async (x) => { await x.price('Nifty 50', 25800); for (const k of ALL) await x.price(k, 100); } });
const { page, s } = t;
await t.balance(1_000_000); await S.go(page, 'automation');
const option = (strike) => ({ type: 'CE', expiry: '12JAN2027', mode: 'EXACT_STRIKE', strike });
for (const [k, sq] of [[25000, '10:03'], [25100, '15:00']]) t.log('SAVE', await U.algo1Rule(page, { start: '10:01', stop: '10:02', square: sq, max: 1, entry: { mode: 'IMMEDIATE' }, exit: { mode: 'NONE' }, option: option(k) }));
await U.master(page, 'Automation', true);
await S.go(page, 'ha-hold');
t.log('SAVE', await U.algo2Rule(page, { start: '10:01', stop: '10:02', square: '10:03', squareOn: false, max: 1, delaySec: 0, stopPts: false, option: option(25200) }));
await U.master(page, 'HA Hold', true);
await t.until(t.at('10:01:10')); await t.price(C, 100.5); // its candle turns green: Algo 2 buys
const cost = async () => Object.fromEntries([...Object.values((await t.algo1()).activeEntries), ...Object.values((await t.algo2()).activeEntries)].map((e) => [e.symbol, e.entryPrice]));
await t.wait(async () => Object.keys(await cost()).length === 3, 45_000, 500); const bought = await cost(); t.log('open', bought);
await t.until(t.at('10:02:05')); for (const k of ALL) await t.price(k, 110); // the last price the app sees

await t.until(t.at('10:02:20')); await S.admin(s, 'drop', { ms: 70_000 });
for (const k of ALL) await S.admin(s, 'price', { key: t.key(k), price: 80 }); // the market falls, the app cannot see it
await t.until(t.at('10:03:05')); const picC = await t.shot('feed-down-algo2'); const status = await t.get('/api/recorder/status').catch(() => ({}));
await S.go(page, 'automation'); const picA = await t.shot('feed-down-square-off');
const sold = async (sym) => [...(await t.algo1()).tradeLog, ...(await t.algo2()).tradeLog].filter((r) => r.symbol === sym && r.side === 'SELL').map((r) => ({ price: r.fillPrice, reason: r.exitReason || r.reason, at: t.ist(r.fillAt || r.at || r.time).slice(0, 12) }));
const orders = async (sym) => (await t.get('/api/trade/orders')).data.filter((o) => o.tradingsymbol === sym && o.transactiontype === 'SELL').map((o) => ({ status: o.status, limit: o.price, soldAt: o.averageprice }));
const a = { boughtAt: bought[A], sold: await sold(A), order: await orders(A) }, c = { boughtAt: bought[C], sold: await sold(C), order: await orders(C) };
await t.until(t.at('10:03:12')); await page.getByRole('button', { name: /^Exit All/ }).click(); await S.sleep(4000);
const picB = await t.shot('feed-down-exit-all'); const b = { boughtAt: bought[B], sold: await sold(B), order: await orders(B) };
await t.until(t.at('10:03:45')); await S.sleep(3000); // the feed is back: 80
const later = Object.fromEntries(await Promise.all(ALL.map(async (k) => [k, await sold(k)]))); const pnl = (await t.get('/api/risk/status')).dayPnl;
const near = (l) => l.length === 0 || l.every((x) => Math.abs(x.price - 80) <= 1);
const facts = (x, sym) => ({ ...x, lastPriceSeen: 110, marketPrice: 80, recorderStatus: status.displayStatus, afterTheFeedIsBack: later[sym] });
const RIGHT = 'the exit is booked at the real price of that moment (about 80), or it waits for a fresh price';
t.check('X-stale-squareoff', 'Algo 1: square-off time comes while the feed is down', RIGHT, facts(a, A), near(a.sold) && near(later[A]), picA);
t.check('X-stale-algo2', 'Algo 2: square-off time comes while the feed is down', RIGHT, facts(c, C), near(c.sold) && near(later[C]), picC);
t.check('X-stale-exitall', 'Exit All while the feed is down', RIGHT, { ...facts(b, B), dayPnlShown: pnl }, near(b.sold) && near(later[B]), picB);

// Is the "Net P&L" of the table under the Algo 1 chart really after charges?
await U.openRule(page, '25100').catch(() => {}); await S.sleep(2500);
const table = page.locator('table', { hasText: 'Exit Reason' }).first(); const cell = await table.locator('tbody tr').first().locator('td').last().innerText({ timeout: 5000 }).catch(() => 'no table');
const onScreen = (await page.locator('strong', { hasText: /^NIFTY12JAN27\d+CE$/ }).first().innerText({ timeout: 2000 }).catch(() => '')).trim();
const sell = (await t.algo1()).tradeLog.filter((r) => r.symbol === onScreen && r.side === 'SELL').at(-1); const shown = Number(cell.replace(/[^\d.-]/g, ''));
t.check('X-net-label', 'Algo 1: column "Net P&L" of the table under the chart', 'the result after charges, as the backend has it', { contract: onScreen, shown: cell, backendAfterCharges: sell?.netPnl, backendCharges: sell?.charges }, sell && /\d/.test(cell) ? Math.abs(shown - sell.netPnl) < 0.02 : null, await t.shot('net-label'));
await t.finish();
