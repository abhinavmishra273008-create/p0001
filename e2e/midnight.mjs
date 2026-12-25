// "Per day" rules across midnight with the backend left running: max trades, SL counter, day P&L and Universal Exit.
// Everything is typed in the browser.   node midnight.mjs  (~7 min)
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const C = 'NIFTY12JAN2726000CE';
const t = await boot({ name: process.env.RUN || 'func4', api: 18084, web: 15177, fake: 19084, start: '23:56:20', title: 'midnight', beforeBackend: async (x) => { await x.price(C, 100); } });
const { page } = t;
const pos = async () => Object.values((await t.algo1()).activeEntries || {}).find((e) => e.symbol === C) || null;
const rows = async () => (await t.algo1()).tradeLog.filter((r) => r.symbol === C);
const state = async () => { const a = await t.algo1(), r = await t.get('/api/risk/status'), k = await t.get('/api/account/snapshot'); return { tradesToday: Object.values(a.entriesToday || {}).reduce((x, y) => x + y, 0), slHits: r.consecutiveSlHits, riskDayPnl: Math.round(r.dayPnl), accountDayPnl: Math.round(k.netDayPnl), halted: r.halted }; };
const midnight = t.at('23:59') + 60_000;

await t.balance(1_000_000);
await S.go(page, 'automation');
t.log('risk', await U.riskRules(page, { sl: 15, ue: { mode: '₹', loss: 2000, profit: 0 } }));
t.log('rule', await U.algo1Rule(page, { symbol: C, start: '00:00', stop: '15:30', square: '15:35', entry: { mode: 'IMMEDIATE' }, exit: { mode: 'NONE' }, max: 1 }));
await U.master(page, 'Automation', true);
await S.go(page, 'terminal'); t.log('first trade, by hand', await U.ticket(page, { sym: C })); const held = async () => (await t.get('/api/account/snapshot')).positions.data.filter((p) => p.tradingsymbol === C).reduce((a, p) => a + Number(p.netqty), 0); const bought = await held(); await S.go(page, 'automation');
await t.price(C, 84); await t.wait(async () => (await held()) === 0, 5000); await S.sleep(2500);
const before = await state(); t.log('before midnight', before); await t.shot('before-midnight');
await S.sleep(500); t.log('risk: stop loss off', await U.riskRules(page, { sl: false, ue: { mode: '₹', loss: 2000, profit: 0 } }));
await t.price(C, 100); await t.until(midnight - 4000);
const heldBefore = !!(await pos());

// ---- the new day
const e2 = await t.wait(async () => { const p = await pos(); return p && t.now() > midnight ? p : null; }, 20_000, 200);
await S.sleep(2500); const after = await state(); t.log('after midnight', after); const proof = await t.shot('after-midnight');
t.check('A3-midnight-trades', 'Rule from 00:00 with max 1 trade per day, saved at 23:56; a trade by hand before midnight', 'the rule buys nothing before midnight, and one trade on the new day', { boughtByHand: bought, secondTradeBeforeMidnight: heldBefore, newTradeAt: e2 && t.ist(e2.enteredAt), tradesToday: after.tradesToday }, !heldBefore && !!e2 && after.tradesToday === 1, proof);
t.check('A3-midnight-sl', 'Counter of Stop Loss hits on the new day', '1 before midnight, 0 after', { before: before.slHits, after: after.slHits }, before.slHits === 1 && after.slHits === 0, proof);
t.check('A3-midnight-pnl', 'Day P&L on the new day (backend left running overnight)', 'starts again: only the new trade counts (about -70 with charges)', { before: { risk: before.riskDayPnl, account: before.accountDayPnl }, after: { risk: after.riskDayPnl, account: after.accountDayPnl } }, after.riskDayPnl > -300 && after.accountDayPnl > -300, proof);
if (e2) { // a loss of about ₹1,000 today is inside the ₹2,000 limit
    await t.price(C, 85); await S.sleep(4500); const open = !!(await pos()); const last = (await rows()).at(-1); const st = await state(); t.log('after a loss of about 1,000 on the new day', st);
    t.check('A3-midnight-ue', 'Universal Exit limit ₹2,000: loss of about ₹1,000 on the new day', 'trade stays open (yesterday\'s loss does not count)', { stillOpen: open, lastRow: [last.side, last.exitReason || last.reason], ...st }, open, await t.shot('universal-exit-new-day'));
}
await t.finish();
