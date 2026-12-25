// A buy that does not fill at once but a few seconds later: the price runs away right after the green tick and comes back.
// Is it counted once everywhere, and do Stop Loss, the rule's own exit and Exit All sell the quantity that is really held?
//   node latefill.mjs   (~3 min)
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const X = (k) => `NIFTY12JAN27${k}CE`;
const [SLO, RED, ALL] = [26000, 26050, 26100].map(X), HA = [26150, 26200, 26250, 26300, 26350, 26400].map(X); // Algo 2 often sees only the second price: six tries
const LIST = [SLO, RED, ALL, ...HA];
const t = await boot({ name: process.env.RUN || 'func4', api: 18084, web: 15177, fake: 19084, start: '10:00:50', title: 'latefill', hash: 'ha-hold', beforeBackend: async (x) => { for (const k of LIST) await x.price(k, 100); } });
const { page } = t;
const P = (sym, p) => t.price(sym, p);
const net = async (sym) => (await t.get('/api/account/snapshot')).positions.data.filter((p) => p.tradingsymbol === sym).reduce((a, p) => a + Number(p.netqty), 0);
const orders = async (sym, side) => (await t.get('/api/trade/orders')).data.filter((o) => o.tradingsymbol === sym && o.transactiontype === side).map((o) => ({ status: o.status, quantity: +o.quantity, limit: o.limitPrice, avg: o.averageprice }));
/** Quantity in the list the risk rules and Exit All work with. */
const risk = async (sym) => (await t.get('/api/risk/status')).positions.filter((p) => p.symbol === sym).reduce((a, p) => a + Number(p.quantity), 0);
const facts = async (sym) => ({ held: await net(sym), riskRulesCount: await risk(sym), buy: (await orders(sym, 'BUY'))[0], sells: await orders(sym, 'SELL') });

await t.balance(1_000_000); await S.go(page, 'ha-hold');
const w = { start: '10:02', stop: '10:20', square: '10:25', max: 1, delaySec: 0 };
for (const k of HA) t.log('HA', await U.algo2Rule(page, { ...w, symbol: k }));
await U.master(page, 'HA Hold', true); await S.go(page, 'automation');
t.log('SLO', await U.algo1Rule(page, { ...w, symbol: SLO, entry: { mode: 'CANDLE_GREEN_TICK' }, exit: { mode: 'NONE' } }));
t.log('ALL', await U.algo1Rule(page, { ...w, symbol: ALL, entry: { mode: 'CANDLE_GREEN_TICK' }, exit: { mode: 'NONE' } }));
t.log('RED', await U.algo1Rule(page, { ...w, symbol: RED, entry: { mode: 'CANDLE_GREEN_TICK' }, exit: { mode: 'CANDLE_RED_TICK_START' } }));
await U.master(page, 'Automation', true);
t.log('SL 10', await U.riskRules(page, { sl: 10 }));

// the green tick, with the best ask 3.5 % higher: the buy waits in the book
await t.until(t.at('10:02:03'));
const ask = (k, pct) => S.admin(t.s, 'quote', { key: t.key(k), bidPct: 0, askPct: pct });
for (const k of LIST) { await ask(k, 3.5); await P(k, 100.5); }
await S.sleep(2500);
const late = []; for (const k of LIST) { const f = await facts(k); if (f.buy?.status !== 'complete' && f.held === 0) late.push(k); }
const two = HA.find((k) => late.includes(k)), USED = [SLO, RED, ALL, ...(two ? [two] : [])];
t.log('buy orders waiting', late);
// the price comes back: the buys fill
for (const k of LIST) { await ask(k, 0); await P(k, 101); }
await S.sleep(2500);
const full = {}; for (const k of USED) full[k === two ? `Algo 2 ${k}` : k] = await facts(k);
t.check('U10', 'A buy that fills 3 seconds late (Algo 1 and Algo 2)', 'counted once: 65 held, and 65 in the list of the risk rules', full, late.includes(SLO) && !!two && Object.values(full).every((x) => x.held === 65 && x.riskRulesCount === 65), await t.shot('U10'));

await P(SLO, 90); await S.sleep(3500);
const sl = await facts(SLO); await S.go(page, 'positions'); await S.sleep(1500);
t.check('U11', 'Then the Stop Loss (10 points) fires', '65 sold, nothing left', sl, sl.held === 0 && sl.sells.length === 1 && sl.sells[0].quantity === 65, await t.shot('U11-positions'));
/** The cells of a contract's row in the Positions table, by column title. */
const cells = async (sym) => { const table = page.locator('table').first(); const names = (await table.locator('th').allInnerTexts()).map((x) => x.trim()); const tr = table.locator('tbody tr', { hasText: sym }).first(); if (!(await tr.count())) return null; const v = await tr.locator('td').allInnerTexts(); return Object.fromEntries(names.map((n, i) => [n, (v[i] || '').replace(/\s+/g, ' ').trim()])); };
const short = await cells(SLO);
t.check('X-positions-short', 'Positions table: a short position', sl.held < 0 ? `shown as short (${sl.held})` : 'no short position to look at', short, sl.held < 0 ? /-|short|sell/i.test(short?.Quantity || '') : null, `${t.s.name}/logs/latefill-U11-positions.png`);
const ha = await cells(HA[0]);
t.check('X-positions-algo2', 'Positions table: a trade of Algo 2', `strike 26,150, type CE, expiry 12JAN2027 (${HA[0]})`, ha, ha?.Type === 'CE' && /26,150/.test(ha?.Strike || '') && /12JAN2027/.test(ha?.Expiry || ''), `${t.s.name}/logs/latefill-U11-positions.png`);

await P(RED, 99); await S.sleep(3000);
const red = await facts(RED);
t.check('U12', 'The same with the exit of the rule itself (red candle)', '65 sold, nothing left', red, red.held === 0 && red.sells.length === 1 && red.sells[0].quantity === 65, await t.shot('U12-positions'));

await S.go(page, 'automation'); await S.sleep(1500);
const btn = page.getByRole('button', { name: /^Exit All/ }).first(); const label = (await btn.count()) ? await btn.innerText() : 'no Exit All button';
if (await btn.count()) { await btn.click(); await S.sleep(4000); }
const all = { 'Algo 1': await facts(ALL), ...(two ? { 'Algo 2': await facts(two) } : {}) }; await S.go(page, 'positions'); await S.sleep(1500);
t.check('U13', 'The same with Exit All (one Algo 1 trade, one Algo 2 trade)', '65 sold of each, nothing left', { button: label, ...all }, Object.values(all).every((x) => x.held === 0 && x.sells.length === 1 && x.sells[0].quantity === 65), await t.shot('U13-positions'));
await S.go(page, 'orders'); await S.sleep(1500); await t.shot('orders');
await t.finish();
