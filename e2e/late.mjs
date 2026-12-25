// Section B1 (late end): an end time after 15:40. The end of the recording: sessionday.mjs.
//   node late.mjs   (~20 min, browser closed while waiting)
import fs from 'node:fs';
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const L2 = 'NIFTY12JAN2726000CE', L1 = 'NIFTY12JAN2726050CE';
const t0 = Date.parse('2026-12-24T09:15:00+05:30');
const wave = Array.from({ length: 410 }, () => [100, 102, 99, 99.5, 1000]);
const t = await boot({ name: process.env.RUN || 'func4', api: 18084, web: 15177, fake: 19084, start: '15:27:00', title: 'late', hash: 'ha-hold', beforeBackend: async (x) => { for (const k of [L2, L1]) await S.admin(x.s, 'bars', { key: x.key(k), segments: [{ t0, bars: wave }] }); } });
const { page } = t;
await t.balance(1_000_000); await S.go(page, 'ha-hold');
// an end time after 15:40 must be refused; then the latest possible one
const w2 = { symbol: L2, start: '15:28', max: 60, delaySec: 0, c2c: [0, 0] }, no2 = await U.algo2Rule(page, { ...w2, stop: '15:45', square: '15:50' }); const p2 = await t.shot('refused-algo2');
t.log('algo2', await U.algo2Rule(page, { stop: '15:38', square: '15:40' }, { edit: true }));
await U.master(page, 'HA Hold', true);
await S.go(page, 'automation');
const no1 = await U.algo1Rule(page, { symbol: L1, start: '15:28', stop: '15:45', square: '15:50', entry: { mode: 'CANDLE_GREEN_TICK' }, exit: { mode: 'CANDLE_RED_TICK_START' } });
t.check('B1-late-algo2', 'Algo 2: end time 15:45', 'refused with the reason', no2, /ERROR.*latest possible time is 15:40/.test(no2), p2);
t.check('B1-late-algo1', 'Algo 1: end time 15:45', 'refused with the reason', no1, /ERROR.*latest possible time is 15:40/.test(no1), await t.shot('refused-algo1'));
t.log('algo1', await U.algo1Rule(page, { stop: '15:38', square: '15:40' }, { edit: true }));
await U.master(page, 'Automation', true);
await t.until(t.at('15:46:10'));
const b2 = (await t.algo2()).tradeLog.filter((r) => r.side === 'BUY').map((r) => r.fillAt), b1 = (await t.algo1()).tradeLog.filter((r) => r.side === 'BUY').map((r) => r.fillAt);
const after = (a, x) => a.filter((q) => q >= t.at(x)).length;
t.check('B1-late-trades', 'Algo 2 with end time 15:38, ticks keep coming: trades until then, none later', 'no trades after 15:38', { total: b2.length, after15_30: after(b2, '15:30'), after15_40: after(b2, '15:40'), last: b2.length && t.ist(b2.at(-1)) }, b2.length > 0 && after(b2, '15:38') === 0, 'late.log');
t.check('A3-late-trades', 'Algo 1 with end time 15:38: the same', 'no trades after 15:38', { total: b1.length, after15_30: after(b1, '15:30'), after15_40: after(b1, '15:40'), last: b1.length && t.ist(b1.at(-1)) }, b1.length > 0 && after(b1, '15:38') === 0, 'late.log');
await S.go(page, 'ha-hold'); await t.shot('end');
await t.finish();
