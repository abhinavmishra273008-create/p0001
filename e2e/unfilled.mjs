// What happens when an exit order is accepted but NOT filled (best bid more than 1 % under the last price, or the price
// ran away)? Found by b1.mjs B9d. Rules are typed in the browser, prices and the bid are set at the fake exchange.
//   node unfilled.mjs   (~6 min)
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const X = (k) => `NIFTY12JAN27${k}CE`;
const [TGT, STP, RED, SLO, ENT] = [26000, 26050, 26100, 26150, 26200].map(X);
const t = await boot({ name: process.env.RUN || 'func2', api: 18082, web: 15175, fake: 19082, start: '10:01:10', title: 'unfilled', hash: 'ha-hold', beforeBackend: async (x) => { for (const k of [TGT, STP, RED, SLO, ENT]) await x.price(k, 100); } });
const { page } = t;
const P = (sym, p) => t.price(sym, p);
const bid = (sym, pct) => S.admin(t.s, 'quote', { key: t.key(sym), bidPct: pct, askPct: 0 });
const net = async (sym) => (await t.get('/api/account/snapshot')).positions.data.filter((p) => p.tradingsymbol === sym).reduce((a, p) => a + Number(p.netqty), 0);
const orders = async (sym, side) => (await t.get('/api/trade/orders')).data.filter((o) => o.tradingsymbol === sym && (!side || o.transactiontype === side)).map((o) => ({ side: o.transactiontype, status: o.status, limit: o.limitPrice, avg: o.averageprice }));
const log2 = async (sym, side) => (await t.algo2()).tradeLog.filter((r) => r.symbol === sym && r.side === side);
const log1 = async (sym, side) => (await t.algo1()).tradeLog.filter((r) => r.symbol === sym && r.side === side);
const open = async (sym) => [...Object.values((await t.algo1()).activeEntries || {}), ...Object.values((await t.algo2()).activeEntries || {})].some((e) => e.symbol === sym);

await t.balance(1_000_000); await S.go(page, 'ha-hold');
const w = { start: '10:02', stop: '10:20', square: '10:25', max: 20, delaySec: 0 };
t.log('TGT', await U.algo2Rule(page, { ...w, symbol: TGT, target: 5 }));
t.log('STP', await U.algo2Rule(page, { ...w, symbol: STP, stopPts: 5 }));
t.log('ENT', await U.algo2Rule(page, { ...w, symbol: ENT, start: '10:05' }));
await U.master(page, 'HA Hold', true); await S.go(page, 'automation');
t.log('RED', await U.algo1Rule(page, { ...w, symbol: RED, entry: { mode: 'CANDLE_GREEN_TICK' }, exit: { mode: 'CANDLE_RED_TICK_START' } }));
t.log('SLO', await U.algo1Rule(page, { ...w, symbol: SLO, entry: { mode: 'IMMEDIATE' }, exit: { mode: 'NONE' }, max: 1 }));
await U.master(page, 'Automation', true);
t.log('SL 10', await U.riskRules(page, { sl: 10 }));

await t.until(t.at('10:02:03'));
for (const k of [TGT, STP, RED]) await P(k, 100.5);
await S.sleep(2500);
const held = {}; for (const k of [TGT, STP, RED, SLO]) held[k] = [await open(k), await net(k)];
t.log('trades open (app, paper account quantity)', held);
// best bid 3 % under the last price, as in a thin option; asks stay tight
for (const k of [TGT, STP, RED, SLO]) await bid(k, 3);

/** After an exit trigger: what the app says, and what the paper broker really has. */
const facts = async (sym, log) => { const s = (await log(sym, 'SELL')).at(-1); return { appSaysOpen: await open(sym), appSoldAt: s?.fillPrice, appNetPnl: s?.netPnl ?? s?.pnl, reason: s?.exitReason || s?.reason, sellOrder: (await orders(sym, 'SELL'))[0], stillHeldQty: await net(sym) }; };
const row = async (id, name, sym, trigger, log) => {
    await P(sym, trigger); await S.sleep(3000); const f = await facts(sym, log);
    const filled = f.sellOrder?.status === 'complete';
    t.check(id, `${name}: exit when the best bid is 3 % under the last price`, 'trade closed only when the sell is really filled; otherwise it stays open on screen and is sent again', f, filled ? f.stillHeldQty === 0 && f.appSoldAt === f.sellOrder.avg : f.appSaysOpen === true, `${t.s.name}/logs/unfilled-${id}.png`);
};
await S.go(page, 'ha-hold');
await row('U1', 'Algo 2 Profit Target', TGT, 106, log2); await t.shot('U1');
await row('U2', 'Algo 2 Initial Stop', STP, 95, log2); await t.shot('U2');
await S.go(page, 'automation');
await row('U3', 'Algo 1 red-candle exit', RED, 99, log1); await t.shot('U3');
await row('U4', 'Stop Loss (risk rules)', SLO, 90, log1); await t.shot('U4');

// spread back to normal (RED: still wide), and the price keeps falling: who limits the loss now?
for (const k of [TGT, STP, SLO]) await bid(k, 0);
await P(STP, 50); await S.sleep(6000);
const real = async (sym) => { const done = (await orders(sym)).filter((q) => q.status === 'complete'); const cash = done.reduce((a, q) => a + (q.side === 'SELL' ? 1 : -1) * q.avg * 65, 0); const left = await net(sym); return { sold: done.filter((q) => q.side === 'SELL').map((q) => q.avg), heldQty: left, grossPnl: +(cash + left * 50).toFixed(2) }; };
const r5 = await real(STP), last2 = (await log2(STP, 'SELL')).at(-1);
await S.go(page, 'ha-hold'); await S.sleep(1500); const f5 = await t.shot('U5-ha-hold');
t.check('U5', 'After U2 the price falls on to 50; the Stop Loss rule (10 points) is on', 'position sold; the loss shown for the trade is the real one', { appSoldAt: last2?.fillPrice, appNetPnl: last2?.netPnl, real: r5 }, r5.heldQty === 0 && Math.abs((last2?.netPnl ?? 0) - r5.grossPnl) < 120, f5);
await S.go(page, 'automation');
t.log('SL off', await U.riskRules(page, { sl: false }));
for (const p of [80, 65, 50]) { await P(RED, p); await S.sleep(1200); }
const r5b = await real(RED), last1 = (await log1(RED, 'SELL')).at(-1);
await S.go(page, 'positions'); await S.sleep(1500); const f5b = await t.shot('U5b-positions');
t.check('U5b', 'After U3 the price falls on to 50; the Stop Loss rule is off', 'position sold near the exit price 99', { appSaysOpen: await open(RED), appSoldAt: last1?.fillPrice, appNetPnl: last1?.netPnl ?? last1?.pnl, real: r5b }, r5b.heldQty === 0 && r5b.sold[0] > 95, f5b);
await S.go(page, 'orders'); await S.sleep(1500); await t.shot('U5-orders');
const cancel = await page.getByRole('button', { name: /cancel/i }).count();
t.check('U6', 'Can a resting order be cancelled on screen?', 'a Cancel button in the Order Book', { cancelButtons: cancel, resting: (await t.get('/api/trade/orders')).data.filter((o) => o.status === 'trigger pending').length }, (await t.get('/api/trade/orders')).data.some((o) => o.status === 'trigger pending') ? cancel > 0 : null, `${t.s.name}/logs/unfilled-U5-orders.png`);

// Exit All, then the price comes back above the resting limits
await bid(RED, 0);
await S.go(page, 'automation'); await S.sleep(1500);
const btn = page.getByRole('button', { name: /^Exit All/ }); const label = (await btn.count()) ? await btn.first().innerText() : 'no Exit All button';
const before = {}; for (const k of [TGT, STP, RED, SLO]) before[k] = await net(k);
if (await btn.count()) { await btn.first().click(); await S.sleep(5000); }
const after = {}; for (const k of [TGT, STP, RED, SLO]) after[k] = await net(k);
t.check('U7', 'Exit All while those sells are resting', 'every position sold', { button: label, heldBefore: before, heldAfter: after }, Object.values(after).every((q) => q === 0), await t.shot('U7'));
for (const k of [TGT, STP, RED, SLO]) await P(k, 112);
await S.sleep(3000);
const end = {}; for (const k of [TGT, STP, RED, SLO]) end[k] = await net(k);
await S.go(page, 'positions'); await S.sleep(1500); const f8 = await t.shot('U8-positions');
t.check('U8', 'Then the price rises over the old limits', 'all quantities 0 (nothing sold twice)', { quantity: end, sells: { [TGT]: await orders(TGT, 'SELL'), [STP]: await orders(STP, 'SELL') } }, Object.values(end).every((q) => q === 0), f8);

// entry: the green tick, and 1 ms later the price is 3.5 % higher (fast market)
await S.go(page, 'ha-hold');
if (await page.getByRole('button', { name: 'Resume Algo 2' }).count()) await page.getByRole('button', { name: 'Resume Algo 2' }).click();
await t.until(t.at('10:05:00')); await t.second(3);
await Promise.all([P(ENT, 100.5), P(ENT, 104)]); await S.sleep(3000);
const e = Object.values((await t.algo2()).activeEntries).find((q) => q.symbol === ENT);
const o = await orders(ENT, 'BUY'); const q = await net(ENT); const f9 = await t.shot('U9');
t.check('U9', 'Entry when the price jumps 3.5 % right after the green tick', 'app shows a trade only if the buy is filled, at the filled price', { appTrade: e ? { cost: e.initialPoint, confirmed: e.fillConfirmed } : null, order: o[0], heldQty: q }, e ? q === 65 && o[0]?.avg === e.initialPoint : q === 0, f9);
await t.finish();
