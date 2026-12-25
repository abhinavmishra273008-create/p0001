// Two rules of the same algo buy the same contract. When one rule sells its 65 pieces, the other rule must still have its own
// 65: still open on the screen, still watched by the risk rules, and closed by Exit All.
//   Contract A: two Algo 1 rules, one with a square-off time of 10:03.   Contract B: two Algo 2 rules, one closed with its Exit button.
//   node twinrules.mjs   (~4 min)
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const A = 'NIFTY12JAN2725000CE', B = 'NIFTY12JAN2725100CE';
const t = await boot({ name: process.env.RUN || 'func4', api: 18084, web: 15177, fake: 19084, start: '09:59:05', title: 'twinrules', beforeBackend: async (x) => { await x.price('Nifty 50', 25800); for (const k of [A, B]) await x.price(k, 100); } });
const { page } = t;
const w = { stop: '10:30', max: 1, start: '10:01' };
const option = (strike) => ({ type: 'CE', expiry: '12JAN2027', mode: 'EXACT_STRIKE', strike });
const open = async (algo, sym) => Object.values((await t[algo]()).activeEntries).filter((e) => e.symbol === sym).length;
const net = async (sym) => (await t.get('/api/account/snapshot')).positions.data.filter((p) => p.tradingsymbol === sym).reduce((a, p) => a + Number(p.netqty), 0);
const watched = async (sym) => (await t.get('/api/risk/status')).positions.filter((p) => p.symbol === sym).reduce((a, p) => a + Number(p.quantity), 0);
const state = async (algo, sym) => ({ held: await net(sym), openTrades: await open(algo, sym), watchedByRiskRules: await watched(sym) });

await t.balance(1_000_000); await S.go(page, 'automation');
for (const square of ['10:40', '10:03']) t.log('SAVE', await U.algo1Rule(page, { ...w, stop: square === '10:03' ? '10:02' : w.stop, square, entry: { mode: 'IMMEDIATE' }, exit: { mode: 'NONE' }, option: option(25000) }));
await U.master(page, 'Automation', true); await S.go(page, 'ha-hold');
for (let i = 0; i < 2; i += 1) t.log('SAVE', await U.algo2Rule(page, { ...w, square: '10:40', squareOn: true, delaySec: 0, stopPts: false, c2c: false, option: option(25100) }));
await U.master(page, 'HA Hold', true);

// 10:01 both Algo 1 rules buy A; the candle of B turns green, both Algo 2 rules buy B
await t.until(t.at('10:01:10')); await t.price(B, 100.5);
await t.wait(async () => (await net(A)) === 130 && (await net(B)) === 130, 20_000, 300);
const both = { A: await state('algo1', A), B: await state('algo2', B) }; t.log('both rules in', both); const pic0 = await t.shot('both-in');

// One Algo 2 trade is closed with its Exit button
await page.locator('tr', { hasText: B }).getByRole('button', { name: 'Exit', exact: true }).first().click();
await t.wait(async () => (await net(B)) === 65, 10_000, 200); await S.sleep(1500);
const oneB = await state('algo2', B); const picB = await t.shot('one-algo2-trade-closed');
t.check('X-twin-algo2', 'Algo 2: two rules hold the same contract, one is closed', '65 still held, 1 trade still open, 65 watched', { before: both.B, after: oneB }, both.B.held === 130 && both.B.openTrades === 2 && oneB.held === 65 && oneB.openTrades === 1 && oneB.watchedByRiskRules === 65, picB);

// 10:03 the second Algo 1 rule reaches its square-off time
await t.until(t.at('10:03:01')); await t.wait(async () => (await net(A)) === 65, 10_000, 200); await S.sleep(1500); await S.go(page, 'automation'); await S.sleep(1000);
const oneA = await state('algo1', A); const picA = await t.shot('one-algo1-trade-closed');
t.check('X-twin-algo1', 'Algo 1: two rules hold the same contract, one is closed', '65 still held, 1 trade still open, 65 watched', { before: both.A, after: oneA }, both.A.held === 130 && both.A.openTrades === 2 && oneA.held === 65 && oneA.openTrades === 1 && oneA.watchedByRiskRules === 65, picA);

// Exit All must close what is left
await page.getByRole('button', { name: /Exit All/i }).first().click(); await S.sleep(4000);
const end = { A: await state('algo1', A), B: await state('algo2', B) }; await S.go(page, 'positions'); await S.sleep(1500); const picE = await t.shot('after-exit-all');
t.check('X-twin-exit-all', 'Exit All after that', 'nothing held', end, end.A.held === 0 && end.B.held === 0, picE, { pic0 });
await t.finish();
