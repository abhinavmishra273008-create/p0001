// Both algos want the same contract. The code lets only one algo hold it. Does the other one wait, does the screen say why,
// and may it buy after the first one has sold?
//   Contract A: Algo 1 buys first, Algo 2 gets its green candle later.   Contract B: Algo 2 first, then Algo 1.
//   node bothalgos.mjs   (~3 min)
import fs from 'node:fs';
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const A = 'NIFTY12JAN2725000CE', B = 'NIFTY12JAN2725100CE';
const t = await boot({ name: process.env.RUN || 'func4', api: 18084, web: 15177, fake: 19084, start: '09:59:20', title: 'bothalgos', beforeBackend: async (x) => { await x.price('Nifty 50', 25800); for (const k of [A, B]) await x.price(k, 100); } });
const { page, s } = t;
const w = { stop: '10:30', square: '10:35', max: 1 };
const option = (strike) => ({ type: 'CE', expiry: '12JAN2027', mode: 'EXACT_STRIKE', strike });
const open1 = async (sym) => Object.values((await t.algo1()).activeEntries).some((e) => e.symbol === sym);
const open2 = async (sym) => Object.values((await t.algo2()).activeEntries).some((e) => e.symbol === sym);
const net = async (sym) => (await t.get('/api/account/snapshot')).positions.data.filter((p) => p.tradingsymbol === sym).reduce((a, p) => a + Number(p.netqty), 0);
const text = () => page.locator('body').innerText();
/** Lines of the screen that could tell the user why nothing was bought. */
const why = async () => (await text()).split('\n').map((l) => l.trim()).filter((l) => /block|other (algo|strategy)|already (held|hold|open)|is held by|holds this|same contract/i.test(l) && !/halt blocks/i.test(l) && l.length < 200).slice(0, 4);
const blocked = () => fs.readFileSync(`${s.logs}/backend.log`, 'utf8').split('\n').filter((l) => /OTHER_STRATEGY_HOLDS|ENTRY BLOCKED/.test(l)).length;
const sold = async (sym, ms = 20_000) => t.wait(async () => (await net(sym)) === 0, ms, 200);

await t.balance(1_000_000); await S.go(page, 'automation');
for (const [k, start] of [[25000, '10:01'], [25100, '10:02']]) t.log('SAVE', await U.algo1Rule(page, { ...w, start, entry: { mode: 'IMMEDIATE' }, exit: { mode: 'NONE' }, option: option(k) }));
await U.master(page, 'Automation', true); await S.go(page, 'ha-hold');
for (const k of [25000, 25100]) t.log('SAVE', await U.algo2Rule(page, { ...w, start: '10:01', squareOn: true, delaySec: 0, stopPts: false, c2c: false, option: option(k) }));
await U.master(page, 'HA Hold', true);

// A: Algo 1 has it since 10:01:00; the candle turns green at 10:01:10, so Algo 2 wants it too. B: only Algo 2 wants it now.
await t.until(t.at('10:01:10')); for (const k of [A, B]) await t.price(k, 100.5); await S.sleep(6000);
const a1 = { algo1Open: await open1(A), algo2Open: await open2(A), held: await net(A), blockedInTheLog: blocked(), stateOfAlgo2: Object.values((await t.algo2()).ruleStates)[0], onScreen: await why() }; const picA = await t.shot('algo2-blocked');
const row = page.locator('tr', { hasText: B }).filter({ has: page.getByRole('button', { name: 'Exit', exact: true }) });

// B: Algo 2 has it; Algo 1 may start at 10:02:00
await t.until(t.at('10:02:07')); await S.go(page, 'automation'); await S.sleep(1500); const n0 = blocked();
const b1 = { algo2Open: await open2(B), algo1Open: await open1(B), held: await net(B), blockedInTheLog: n0, stateOfAlgo1: Object.values((await t.algo1()).ruleStates)[1], onScreen: await why() }; const picB = await t.shot('algo1-blocked');

// Algo 2 sells B: now Algo 1 may buy it
await S.go(page, 'ha-hold'); await S.sleep(1000); await row.getByRole('button', { name: 'Exit', exact: true }).click(); await S.sleep(500);
const b2 = await t.wait(() => open1(B), 15_000, 200); const heldB = await net(B);
// Algo 1's trade in A is closed on the Positions page: now Algo 2 may buy it
await S.go(page, 'positions'); await S.sleep(1500); await page.locator('tr', { hasText: A }).getByRole('button', { name: 'Square Off' }).click(); await sold(A, 5000);
await t.second(2); await t.price(A, 100); await t.second(8); await t.price(A, 101); const a2 = await t.wait(() => open2(A), 15_000, 200); const heldA = await net(A);
t.check('X-both-algos', 'Both algos want the same contract', 'one trade only; the other algo may buy after the first one has sold',
    { 'Algo 1 first': { ...a1, algo2BuysAfterAlgo1Sold: !!a2, heldThen: heldA }, 'Algo 2 first': { ...b1, algo1BuysAfterAlgo2Sold: !!b2, heldThen: heldB } },
    a1.algo1Open && !a1.algo2Open && a1.held === 65 && b1.algo2Open && !b1.algo1Open && b1.held === 65 && !!a2 && !!b2, picA);
t.check('X-blocked-text', 'The screen says why the second algo does not buy', 'a text on the screen (Algo 1 or Algo 2 page)', { algo2Page: a1.onScreen, algo1Page: b1.onScreen, algo2State: a1.stateOfAlgo2, algo1State: b1.stateOfAlgo1 }, a1.onScreen.length > 0 && b1.onScreen.length > 0, picB);
await t.finish();
