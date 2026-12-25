// Section B1: Algo 2 trades only inside its time window.   node win.mjs  (~9 min)
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const X = (k, t = 'CE') => `NIFTY12JAN27${k}${t}`;
const [W1, W2, W3, W5, W6, W7] = [26000, 26050, 26100, 26150, 26200, 26250].map((k) => X(k));
const MAN = 26300;
const t0 = Date.parse('2026-12-24T09:15:00+05:30');
const wave = Array.from({ length: 80 }, () => [100, 102, 99, 99.5, 1000]); // up then down every minute: one trade a minute when allowed
const rise = Array.from({ length: 80 }, (_, i) => [100 + i, 101 + i, 100 + i, 101 + i, 1000]); // only goes up: a trade opened here stays open
const t = await boot({ name: process.env.RUN || 'func3', api: 18083, web: 15176, fake: 19083, start: '10:02:20', title: 'win', hash: 'ha-hold', beforeBackend: async (x) => {
    for (const [k, bars] of [[W1, wave], [W2, rise], [W3, rise]]) await S.admin(x.s, 'bars', { key: x.key(k), segments: [{ t0, bars }] });
    for (const k of [W5, W6, W7, X(MAN), X(MAN, 'PE')]) await x.price(k, 100);
} });
const { page } = t;
const rows = async (sym, side) => (await t.algo2()).tradeLog.filter((r) => r.symbol === sym && (!side || r.side === side));
const times = async (sym) => (await rows(sym)).map((r) => `${r.side} ${t.ist(r.orderSentAt ?? r.fillAt)}${r.exitReason ? ` ${r.exitReason}` : ''}`);
const buyTimes = async (sym) => (await rows(sym, 'BUY')).map((r) => r.orderSentAt ?? r.fillAt);
await t.balance(1_000_000); await S.go(page, 'ha-hold');
const w = { start: '10:05', stop: '10:08', square: '10:10', max: 20, delaySec: 0 };
const msgs = [];
msgs.push(await U.algo2Rule(page, { ...w, symbol: W1, c2c: [0, 0] }));
msgs.push(await U.algo2Rule(page, { ...w, symbol: W2, mode: 'CANDLE_GREEN_CLOSE' }));
msgs.push(await U.algo2Rule(page, { ...w, symbol: W3, squareOn: true }));
for (const k of [W5, W6, W7]) msgs.push(await U.algo2Rule(page, { ...w, symbol: k }));
msgs.push(await U.algo2Rule(page, { ...w, max: 1, option: { type: 'BOTH', expiry: '12JAN2027', mode: 'EXACT_STRIKE', strike: MAN } }));
await U.master(page, 'HA Hold', true);
t.log('saved', msgs);
// manual start button before the window
await S.sleep(1500);
const manual = async (when, leg) => {
    await page.getByRole('button', { name: `▶ Enter ${leg} Now` }).click(); await S.sleep(2500);
    const m = await page.locator('p.text-emerald-300, p.text-rose-300').first().innerText().catch(() => '');
    const r = await rows(X(MAN, leg), 'BUY'); const f = await t.shot(`manual-${when.replace(/\W+/g, '-')}`);
    t.check(`B1-manual ${when}`, `"▶ Enter ${leg} Now" ${when}`, 'refused outside the set window', { screen: m.slice(0, 140), orders: r.length, at: r.map((q) => t.ist(q.fillAt)) }, r.length === 0, f);
};
await manual('before start (window 10:05-10:08)', 'CE');
await t.until(t.at('10:04:57')); await t.price(W7, 100.5); // green just before the start
await t.until(t.at('10:05:00') - 100);
const early = {}; for (const k of [W1, W2, W3, W5, W6, W7]) early[k] = (await rows(k)).length;
t.check('B1a', 'Before start (10:05): green candles do not trade', '0 trades on 6 contracts, two of them green in 10:03 and 10:04', early, Object.values(early).every((n) => n === 0), 'win.log');
await t.until(t.at('10:05:03')); const tick7 = await t.price(W7, 101);
await S.sleep(2500);
const b1 = (await buyTimes(W1))[0], b7 = (await buyTimes(W7))[0];
t.check('B1b', 'At start: first green tick after 10:05:00 trades', 'first trades in the 10:05 candle', { rising: b1 && t.ist(b1), greenAt10_05_03: b7 && t.ist(b7), msAfterTick: b7 - tick7 }, b1 >= t.at('10:05') && b1 < t.at('10:05') + 6000 && b7 >= tick7 && b7 - tick7 < 1000, 'win.log');
await t.until(t.at('10:07:58')); const tick5 = await t.price(W5, 100.5);
await t.until(t.at('10:08:01.5')); await t.price(W6, 100.5);
await S.sleep(2500); const f1 = await t.shot('after-end');
const b5 = (await buyTimes(W5))[0];
t.check('B1c', 'Just before the end (10:07:58)', 'still trades', { at: b5 && t.ist(b5), ms: b5 - tick5 }, !!b5 && b5 < t.at('10:08'), f1);
t.check('B1d', 'At the end (green tick at 10:08:01)', 'no trade', { trades: (await rows(W6)).length, state: Object.entries((await t.algo2()).ruleStates).map(([, v]) => v) }, (await rows(W6)).length === 0, f1);
t.check('B1e', '"Square off open trades at end time" ticked', 'open trade closed at 10:08:00', await times(W3), (await rows(W3, 'SELL')).length === 1 && Math.abs((await rows(W3, 'SELL'))[0].orderSentAt - t.at('10:08')) < 2000, f1);
await manual('after end (window 10:05-10:08)', 'PE');
await page.reload(); await S.sleep(2500);
await t.until(t.at('10:10:04')); const f2 = await t.shot('after-square-off');
const w1 = await buyTimes(W1);
t.check('B1f', 'One trade a minute only inside 10:05-10:08', '3 trades: 10:05, 10:06, 10:07; none at 10:08 and 10:09', await times(W1), w1.length === 3 && w1.every((x) => x >= t.at('10:05') && x < t.at('10:08')), f2);
const w2 = await rows(W2);
t.check('B1g', 'Entry on candle close + Square-Off Time 10:10 (box unticked)', 'first close after the start buys at 10:06:00; closed once at 10:10:00', await times(W2), w2.length === 2 && Math.abs(w2[0].orderSentAt - t.at('10:06')) < 1500 && Math.abs(w2[1].orderSentAt - t.at('10:10')) < 2000 && /SQUARE/.test(w2[1].exitReason), f2);
t.check('B1h', 'After square-off nothing trades', '0 open, 0 new trades', { open: Object.keys((await t.algo2()).activeEntries).length, lastRow: t.ist((await t.algo2()).tradeLog.at(-1).fillAt) }, Object.keys((await t.algo2()).activeEntries).length === 0, f2);
// times after the market, and a wrong order of times
const late = async (id, where, save, stored) => { const m = await save(); const f = await t.shot(id); t.check(id, `${where}: Stop New Entries 15:45, Square-Off 15:50`, 'capped at 15:40 or refused with a clear message', { screen: m, stored: await stored() }, /ERROR/.test(m), f); };
await late('B1-late-algo2', 'Algo 2', () => U.algo2Rule(page, { symbol: X(26400), start: '10:05', stop: '15:45', square: '15:50', max: 5, delaySec: 0 }), async () => (await t.algo2()).rules.at(-1)?.schedule);
const m2 = await U.algo2Rule(page, { symbol: X(26450), start: '11:00', stop: '10:00', square: '15:00', max: 5, delaySec: 0 });
t.check('B1-order-algo2', 'Algo 2: start 11:00 after stop 10:00', 'refused with a clear message', m2, /ERROR/.test(m2), await t.shot('order-algo2'));
await S.go(page, 'automation');
await late('B1-late-algo1', 'Algo 1', () => U.algo1Rule(page, { symbol: X(26500), start: '10:05', stop: '15:45', square: '15:50' }), async () => (await t.algo1()).rules.at(-1)?.schedule);
const m3 = await U.algo1Rule(page, { symbol: X(26550), start: '11:00', stop: '10:00', square: '09:30' });
t.check('B1-order-algo1', 'Algo 1: start 11:00, stop 10:00, square-off 09:30', 'refused with a clear message', { screen: m3, stored: (await t.algo1()).rules.at(-1)?.schedule }, /ERROR/.test(m3), await t.shot('order-algo1'));
await t.finish();
