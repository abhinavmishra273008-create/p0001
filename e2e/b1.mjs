// Section B2-B10 (Algo 2 behaviour) with pinned prices.  node b1.mjs   (~17 minutes of market time)
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const CE = 'NIFTY05JAN2725800CE', PE = 'NIFTY05JAN2725800PE', STOP = 'NIFTY05JAN2726000CE', TGT = 'NIFTY05JAN2726100CE', ONE = 'NIFTY05JAN2726200CE';
const BASE = { [CE]: 100, [PE]: 120, [STOP]: 80, [TGT]: 90, [ONE]: 70 };
const t = await boot({ name: process.env.RUN || 'func2', api: 18082, web: 15175, fake: 19082, start: '10:00:20', title: 'b1', hash: 'ha-hold',
    beforeBackend: async (x) => {
        // history close to the pinned price (small green and red candles in turn), so candles are large enough to read their colour
        const bars = (b, n) => Array.from({ length: n }, (_, i) => (i % 2 ? [b + 0.4, b + 0.7, b - 0.3, b, 650] : [b, b + 0.7, b - 0.3, b + 0.4, 650]));
        for (const [k, v] of Object.entries(BASE)) { await S.admin(x.s, 'bars', { key: x.key(k), segments: [{ t0: Date.parse('2026-12-23T09:15:00+05:30'), bars: bars(v, 375) }, { t0: Date.parse('2026-12-24T09:15:00+05:30'), bars: bars(v, 46) }] }); await x.price(k, v); }
    } });
const { page } = t;
const last = { ...BASE };
const P = async (sym, p) => { last[sym] = p; return t.price(sym, p); };
const entry = async (sym) => Object.values((await t.algo2()).activeEntries || {}).find((e) => e.symbol === sym) || null;
const rows = async (sym) => (await t.algo2()).tradeLog.filter((r) => r.symbol === sym);
const sells = async (sym) => (await rows(sym)).filter((r) => r.side === 'SELL');
const orders = async (sym, side) => (await t.get('/api/trade/orders')).data.filter((o) => (o.tradingsymbol || o.symbol) === sym && (o.transactiontype || o.side) === side);
/** What the paper account really holds of a contract. */
const held = async (sym) => (await t.get('/api/account/snapshot')).positions.data.filter((q) => q.tradingsymbol === sym).reduce((n, q) => n + +q.netqty, 0);
const open = (sym, ms = 4000) => t.wait(() => entry(sym), ms);
const closed = (sym, ms = 4000) => t.wait(async () => !(await entry(sym)), ms);
/** Raise a flat price by 0.5 so the current candle turns green: the entry signal. Returns the new entry. */
const enter = async (sym) => { await P(sym, Math.round((last[sym] + 0.5) * 20) / 20); return open(sym); };
const fresh = () => t.second(2); // the new candle has opened at the pinned price
const view = async (label) => { await page.getByRole('button', { name: label }).click(); await S.sleep(2500); };

/** Colours of the newest candles actually painted on a chart: 'g' green, 'r' red. which: 0 strategy chart, 1 original. */
const painted = (which) => page.evaluate((w) => {
    const orig = [...document.querySelectorAll('span')].find((e) => e.textContent.startsWith('Original Chart'));
    const right = orig.closest('div.rounded-lg');
    const box = w ? right : right.previousElementSibling;
    const cv = [...box.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height)[0];
    const { width: W, height: H } = cv, d = cv.getContext('2d').getImageData(0, 0, W, H).data;
    const near = (i, c) => Math.abs(d[i] - c[0]) < 10 && Math.abs(d[i + 1] - c[1]) < 10 && Math.abs(d[i + 2] - c[2]) < 10 && d[i + 3] > 200;
    // rows of the "Entry" label (a wide block of one colour) are no candles
    const label = new Set(); for (let y = 0; y < H; y += 1) { let run = 0; for (let x = 0; x < W; x += 1) { run = near((y * W + x) * 4, [16, 185, 129]) ? run + 1 : 0; if (run > 30) { label.add(y); break; } } }
    { const ys = [...label]; for (let i = 1; i < ys.length; i += 1) if (ys[i] - ys[i - 1] < 20) for (let y = ys[i - 1]; y < ys[i]; y += 1) label.add(y); } // and the rows of its letters
    let out = '', prev = '.';
    for (let x = 0; x < W; x += 1) {
        const best = { g: 0, r: 0 };
        for (const [k, c] of [['g', [16, 185, 129]], ['r', [239, 68, 68]]]) { let run = 0; for (let y = 0; y < H; y += 1) { if (label.has(y)) continue; if (near((y * W + x) * 4, c)) { run += 1; best[k] = Math.max(best[k], run); } else run = 0; } }
        const now = Math.max(best.g, best.r) < 4 ? '.' : best.g > best.r ? 'g' : 'r';
        if (now !== prev && now !== '.') out += now;
        prev = now;
    }
    return out.slice(-12);
}, which);
const badge = () => page.evaluate(() => [...document.querySelectorAll('span.rounded-full')].map((e) => e.textContent).filter((x) => /GREEN ·|RED|ORIGINAL ·|WAITING FOR ENTRY/.test(x)).join(' | '));

await t.balance(1_000_000);
await S.go(page, 'ha-hold');
const c2cAtFirst = await S.field(page, 'C2C (Cost-to-Cost)').isChecked();
const base = { start: '10:02', stop: '10:40', square: '10:45', delaySec: 20, max: 20 };
t.log('A', await U.algo2Rule(page, { ...base, option: { type: 'BOTH', expiry: '05JAN2027', mode: 'EXACT_STRIKE', strike: 25800 }, c2c: [0, 0] }));
t.log('B', await U.algo2Rule(page, { ...base, symbol: STOP, stopPts: 5 }));
t.log('C', await U.algo2Rule(page, { ...base, symbol: TGT, target: 5 }));
t.log('D', await U.algo2Rule(page, { ...base, symbol: ONE, max: 1, delaySec: 0 }));
await U.master(page, 'HA Hold', true);
const st = await t.algo2();
t.log('stored', st.rules.map((r) => ({ id: r.id, sym: r.tradingsymbol, k: r.strikeSelection, sch: r.schedule, max: r.maxEntriesPerDay, d: r.reentryDelaySec, ha: r.haHold })));
t.log('settings', st.settings);
await page.locator('button.text-left', { hasText: 'NIFTY' }).first().click();
await t.shot('0-setup');

// ---- 10:02 entries, C2C on (trigger 0, lock 0)
await t.until(t.at('10:02:02'));
await view('CALL (CE) + Original');
const before = await painted(1);
let e = await enter(CE);
await S.sleep(4000);
const pe = await enter(PE);
await S.sleep(3000);
const table = await page.locator('table').filter({ hasText: 'Entry (Initial)' }).innerText();
await t.shot('1-both-open');
const oCE = (await orders(CE, 'BUY'))[0], oPE = (await orders(PE, 'BUY'))[0];
t.check('B3', 'Initial cost = actual fill price, separate for CE and PE', 'CE 100.55, PE 120.55 (sent price + 0.05 ask) in the backend, the order book and on screen',
    { CE: e?.initialPoint, PE: pe?.initialPoint, orderBook: [oCE?.averageprice, oPE?.averageprice], screen: table.match(/₹\d+\.\d\d/g)?.slice(0, 5) },
    e?.initialPoint === 100.55 && pe?.initialPoint === 120.55 && +oCE?.averageprice === 100.55 && +oPE?.averageprice === 120.55 && table.includes('₹100.55') && table.includes('₹120.55'), 'b1-1-both-open.png');
t.check('B7a', 'C2C on: trade does not close at the moment of entry (price is 0.05 under cost right after the fill)', 'both trades still open 3-7 s after entry', { CE: !!(await entry(CE)), PE: !!(await entry(PE)) }, !!(await entry(CE)) && !!(await entry(PE)), 'b1-1-both-open.png');
await P(CE, 103); await S.sleep(2500);
const up = { algo2: await painted(0), original: await painted(1), badge: await badge(), values: (await page.locator('body').innerText()).split('\n').find((l) => /:00 HA /.test(l)) };
await t.shot('2-above-cost');
await P(PE, 118);
await view('PUT (PE) + Original'); await S.sleep(1500);
const down = { algo2: await painted(0), original: await painted(1), badge: await badge() };
await t.shot('3-below-cost');
// the next minute: CE falls but stays above its cost, PE rises but stays below its cost. The spec wants the colour from the cost, not from the candle.
await fresh(); await P(CE, 101); await P(PE, 118.8); await S.sleep(2500);
const downRising = { algo2: await painted(0), original: await painted(1), badge: await badge() };
await t.shot('3b-below-cost-rising-candle');
await view('CALL (CE) + Original'); await S.sleep(1500);
const upFalling = { algo2: await painted(0), original: await painted(1), badge: await badge() };
await t.shot('2b-above-cost-falling-candle');
t.check('B4a', 'Algo 2 chart is Heikin-Ashi', 'Heikin-Ashi candles', { values: up.values }, /HA [\d.]+ \//.test(up.values || ''), 'b1-2-above-cost.png');
t.check('B4b', 'Real price above cost: chart GREEN only', 'newest candle green, badge GREEN', up, up.algo2.endsWith('g') && /GREEN/.test(up.badge), 'b1-2-above-cost.png');
t.check('B4b2', 'Above cost while the candle itself falls (103 -> 101, cost 100.55)', 'Algo 2 chart GREEN, original chart red', upFalling, upFalling.algo2.endsWith('g') && upFalling.original.endsWith('r'), 'b1-2b-above-cost-falling-candle.png');
t.check('B4c', 'Real price below cost (120.55 -> 118): chart RED', 'newest candle red, badge RED', down, down.algo2.endsWith('r') && /RED/.test(down.badge), 'b1-3-below-cost.png');
t.check('B4c2', 'Below cost while the candle itself rises (118 -> 118.80, cost 120.55)', 'Algo 2 chart RED, original chart green', downRising, downRising.algo2.endsWith('r') && downRising.original.endsWith('g'), 'b1-3b-below-cost-rising-candle.png');
await P(CE, 100.6); await fresh(); // a new candle that opens just above the cost
await S.sleep(800);
const still = !!(await entry(CE));
let at = await P(CE, 100.55);
await closed(CE);
let s1 = (await sells(CE)).at(-1); const h1 = await held(CE);
t.check('B7b', 'C2C on (trigger 0, lock 0): above cost, then back to touch it', 'open at 100.60, closed at 100.55, fill 100.50 (bid)', { openAt100_60: still, reason: s1?.exitReason, fill: s1?.fillPrice, msAfterTick: s1?.orderSentAt - at, stillHeld: h1 }, still && s1?.exitReason === 'CTC_COST_EXIT' && s1.fillPrice === 100.5 && h1 === 0, 'b1.log');
const gross = Math.round((s1.fillPrice - e.initialPoint) * s1.quantity * 100) / 100;
t.check('B5a', 'P&L uses real fill prices', `gross ${gross} = (100.50 - 100.55) x ${s1.quantity}`, { gross: s1.grossPnl, charges: s1.charges, net: s1.netPnl }, Math.abs(s1.grossPnl - gross) < 0.011, 'b1.log');
await P(CE, 101); const n0 = (await rows(CE)).length, m0 = Math.floor(t.now() / 60_000); await S.sleep(4000);
t.check('B2a', 'No re-entry on the same candle as the exit (box unticked)', 'no new order although the candle is green', { newRows: (await rows(CE)).length - n0 }, (await rows(CE)).length === n0 && Math.floor(t.now() / 60_000) === m0, 'b1.log');

// ---- 10:03 re-entry, price jump through cost, then the re-entry delay
await fresh(); e = await enter(CE);
t.check('B2b', 'Re-entry on the next green candle', 'new trade at 101.55', { cost: e?.initialPoint }, e?.initialPoint === 101.55, 'b1.log');
await P(CE, 105); await S.sleep(1200);
await t.second(48);
await P(CE, 95); await closed(CE); await S.sleep(1500);
s1 = (await sells(CE)).at(-1);
const exit1 = s1.fillAt;
const h2 = await held(CE);
t.check('B9a', 'C2C exit when the price jumps past the level (105 -> 95, cost 101.55)', 'one exit at the market (94.95)', { sellsForTrade: (await sells(CE)).filter((x) => x.tradeId === e.tradeId).length, fill: s1.fillPrice, reason: s1.exitReason, stillHeld: h2 }, (await sells(CE)).filter((x) => x.tradeId === e.tradeId).length === 1 && s1.fillPrice === 94.95 && h2 === 0, 'b1.log');
await fresh(); await P(CE, 95.5);
e = await open(CE, 25_000);
t.check('B2c', 'Re-entry delay 20 s is respected', 'entry 20.0 to 21 s after the exit, not before', { secondsAfterExit: e && (e.enteredAt - exit1) / 1000 }, !!e && e.enteredAt - exit1 >= 20_000 && e.enteredAt - exit1 < 21_200, 'b1.log');

// ---- C2C trigger 10
await page.locator('button.text-left', { hasText: 'CE+PE' }).first().click();
t.log('C2C trigger 10', await U.algo2Rule(page, { c2c: [10, 0] }, { edit: true }));
e = await entry(CE);
await P(CE, 101); await S.sleep(1200); await P(CE, 95.55); await S.sleep(1500);
const openAfter5 = !!(await entry(CE));
await P(CE, 105.55); await S.sleep(1200); await P(CE, 95.6); await S.sleep(1200); const openAbove = !!(await entry(CE));
await P(CE, 95.55); await closed(CE);
s1 = (await sells(CE)).at(-1);
t.check('B7c', 'C2C with Trigger 10: +5.45 and back to cost', 'closes when it returns to cost', { closedAfterPlus5: !openAfter5, closedAfterPlus10: s1?.exitReason }, !openAfter5, 'b1.log');
// Trigger 10, Lock 4: a new trade; +10 moves the stop to cost + 4
t.log('C2C 10/4', await U.algo2Rule(page, { c2c: [10, 4] }, { edit: true })); await t.wait(async () => Date.now() - (await sells(CE)).at(-1).fillAt + t.off > 21_000, 30_000, 500); await fresh(); await enter(CE); e = await entry(CE);
const cost2 = e?.initialPoint; await P(CE, cost2 + 9.5); await S.sleep(1200); await P(CE, cost2 + 3); await S.sleep(1200); const open9 = !!(await entry(CE)); await P(CE, cost2 + 10); await S.sleep(1200); await P(CE, cost2 + 4.05); await S.sleep(1200); const above4 = !!(await entry(CE)); await P(CE, cost2 + 4); await closed(CE); s1 = (await sells(CE)).at(-1);
t.check('A3-C2C', 'C2C Trigger 10 / Lock 4 works as its label says', 'open at +3 after +9.5; after +10 it closes at cost + 4, once', { cost: cost2, openAfterPlus9_5: open9, openJustAboveLock: above4, reason: s1?.exitReason, fill: s1?.fillPrice }, open9 && above4 && s1?.exitReason === 'CTC_COST_EXIT' && Math.abs(s1.fillPrice - (cost2 + 3.95)) < 0.011, 'b1.log');

// ---- C2C as a new user has it (on, trigger 0, lock 0): PE is still open from 10:02
t.log('C2C default values', await U.algo2Rule(page, { c2c: [0, 0] }, { edit: true }));
await view('PUT (PE) + Original');
await P(PE, 126); await S.sleep(2000); await P(PE, 120.55); await S.sleep(2500);
t.check('B7d', 'Default settings (C2C ticked, 0 / 0): above cost, then back to touch it', 'C2C is ticked for a new user; the trade closes', { tickedAtFirst: c2cAtFirst, stillOpen: !!(await entry(PE)) }, c2cAtFirst && !(await entry(PE)), 'b1.log');
await S.sleep(20_000); await fresh(); await enter(PE); await P(PE, 90); await S.sleep(2500); // a new trade that only falls
const fall = { open: !!(await entry(PE)), algo2: await painted(0), original: await painted(1), badge: await badge() };
await t.shot('4-straight-fall');
await fresh(); await P(PE, 91); await S.sleep(2500); const fall2 = { algo2: await painted(0), original: await painted(1), badge: await badge() }; await t.shot('4b-straight-fall-next-candle');
t.check('B8a', 'Price far below cost: chart RED, also on the next candle, which rises 90 -> 91', 'RED on both', { fall, nextCandle: fall2 }, /RED/.test(fall.badge) && fall.algo2.endsWith('r') && fall2.algo2.endsWith('r'), 'b1-4b-straight-fall-next-candle.png');

// ---- initial stop / profit target / max trades
await fresh();
let [b, c, d] = [await enter(STOP), await enter(TGT), await enter(ONE)];
t.log('entries', { STOP: b?.initialPoint, TGT: c?.initialPoint, ONE: d?.initialPoint });
await S.sleep(1000);
await P(STOP, 75.6); await P(TGT, 95.5); await P(ONE, 40); await S.sleep(1500);
const kept = { stop: !!(await entry(STOP)), target: !!(await entry(TGT)) };
const [a1, a2] = [await P(STOP, 75.55), await P(TGT, 95.55)];
await closed(STOP); await closed(TGT);
let [x1, x2] = [(await sells(STOP)).at(-1), (await sells(TGT)).at(-1)];
const [h3, h4] = [await held(STOP), await held(TGT)];
t.check('B8b', 'Initial Stop 5 points (when ticked)', 'open at 75.60, closed at 75.55 once', { openAt75_60: kept.stop, reason: x1?.exitReason, fill: x1?.fillPrice, sells: (await sells(STOP)).length, ms: x1?.orderSentAt - a1, stillHeld: h3 }, kept.stop && x1?.exitReason === 'INITIAL_STOP' && x1.fillPrice === 75.5 && (await sells(STOP)).length === 1 && h3 === 0, 'b1.log');
t.check('B6a', 'Set profit (target 5 points) reached: that trade closes', 'open at 95.50, closed at 95.55, others stay open', { openAt95_50: kept.target, reason: x2?.exitReason, fill: x2?.fillPrice, sells: (await sells(TGT)).length, ms: x2?.orderSentAt - a2, stillHeld: h4, PEstillOpen: !!(await entry(PE)) }, h4 === 0 && kept.target && x2?.fillPrice === 95.5 && (await sells(TGT)).length === 1 && !!(await entry(PE)), 'b1.log');
t.check('B8c', 'Straight fall with no stop set (defaults): does the trade stay open?', 'report only', { cost: d?.initialPoint, price: 40, stillOpen: !!(await entry(ONE)), note: 'no stop by default; only the Square-Off time, Universal Exit or a manual exit ends it' }, !!(await entry(ONE)), 'b1.log');
await fresh();
[b, c] = [await enter(STOP), await enter(TGT)];
await S.sleep(800); await P(STOP, 60); await P(TGT, 130); await closed(STOP); await closed(TGT); await S.sleep(3000);
[x1, x2] = [(await sells(STOP)), (await sells(TGT))]; const [h5, h6] = [await held(STOP), await held(TGT)];
t.check('B9b', 'Initial Stop when the price jumps past it', 'one exit, at the market 59.95', { sells: x1.filter((x) => x.tradeId === b.tradeId).length, fill: x1.at(-1).fillPrice, stillHeld: h5 }, h5 === 0 && x1.filter((x) => x.tradeId === b.tradeId).length === 1 && x1.at(-1).fillPrice === 59.95, 'b1.log');
t.check('B9c', 'Profit target when the price jumps past it', 'one exit, at the market 129.95', { sells: x2.filter((x) => x.tradeId === c.tradeId).length, fill: x2.at(-1).fillPrice, stillHeld: h6 }, h6 === 0 && x2.filter((x) => x.tradeId === c.tradeId).length === 1 && x2.at(-1).fillPrice === 129.95, 'b1.log');
// two ticks in the same instant: the first touches the target, the second is already away from it
await fresh(); c = await enter(TGT);
await S.sleep(800); const pTouch = P(TGT, c.initialPoint + 5), pAway = P(TGT, c.initialPoint + 1); await Promise.all([pTouch, pAway]); await closed(TGT, 3000);
x2 = (await sells(TGT)).filter((x) => x.tradeId === c.tradeId);
await S.sleep(1000); const h7 = await held(TGT); const o7 = (await orders(TGT, 'SELL')).at(0);
t.check('B9d', 'Target touched by one tick only, next tick 1 ms later is away', 'trade closes once and is really sold', { sells: x2.length, loggedFill: x2[0]?.fillPrice, sent: t.sent(TGT).slice(-6).map((q) => q.p), stillHeld: h7, order: o7 && [o7.status, o7.limitPrice, o7.averageprice] }, x2.length === 1 && h7 === 0, 'b1.log');
if (await entry(TGT)) await P(TGT, last[TGT] + 10);
// manual exit button on one trade, and max trades 1
await page.locator('tr', { hasText: ONE }).getByRole('button', { name: 'Exit' }).click(); await closed(ONE);
await fresh(); await P(ONE, 41); await S.sleep(3000);
t.check('B2d', 'Max Trades / Day = 1: no second trade', '1 BUY, rule shows MAX_TRADES_DONE', { buys: (await rows(ONE)).filter((r) => r.side === 'BUY').length, state: (await t.algo2()).ruleStates[d.ruleId] }, (await rows(ONE)).filter((r) => r.side === 'BUY').length === 1, 'b1.log');

// ---- Exit All
await fresh(); if (!(await entry(CE))) e = await enter(CE);
await t.shot('5-before-exit-all');
const openBefore = Object.values((await t.algo2()).activeEntries).map((x) => x.symbol);
await S.go(page, 'automation');
await page.getByRole('button', { name: /^Exit All/ }).click();
await t.wait(async () => !Object.keys((await t.algo2()).activeEntries).length, 6000);
await S.sleep(1500); await t.shot('6-after-exit-all');
let s2 = await t.algo2(); const n1 = s2.tradeLog.length;
const dup = Object.values(Object.groupBy(s2.tradeLog.filter((r) => r.side === 'SELL'), (r) => r.tradeId)).filter((g) => g.length > 1).length;
t.check('B10a', 'Exit All closes both legs', 'CE and PE closed, one SELL each', { openBefore, openAfter: Object.keys(s2.activeEntries).length, paused: s2.entriesPaused, tradesWithTwoSells: dup, dialog: page.dialogs.at(-1)?.slice(0, 80) }, openBefore.includes(CE) && openBefore.includes(PE) && !Object.keys(s2.activeEntries).length && !dup, 'b1-6-after-exit-all.png');
for (let i = 0; i < 2; i += 1) { await fresh(); for (const k of [CE, PE, STOP, TGT]) await P(k, last[k] + 1); await S.sleep(3000); }
s2 = await t.algo2();
t.check('B10b', 'Nothing re-enters after Exit All (2 more green candles on 4 contracts)', '0 new trades', { newRows: s2.tradeLog.length - n1 }, s2.tradeLog.length === n1, 'b1.log');
await t.restartBackend(); t.log('backend restarted');
await fresh(); for (const k of [CE, PE, STOP, TGT]) await P(k, last[k] + 1); await S.sleep(4000);
s2 = await t.algo2();
t.check('B10c', 'Still nothing re-enters after a backend restart', 'paused, 0 new trades', { paused: s2.entriesPaused, newRows: s2.tradeLog.length - n1 }, s2.entriesPaused && s2.tradeLog.length === n1, 'b1.log');

// ---- universal profit in rupees
await S.go(page, 'ha-hold');
await page.getByRole('button', { name: 'Resume Algo 2' }).click(); await S.sleep(1500);
await fresh(); e = await enter(CE); const e2 = await enter(PE);
let u = (await t.algo2()).universalProfit;
const target = Math.max(500, Math.ceil(u.netDayPnl) + 500);
await page.locator('button.text-left', { hasText: 'CE+PE' }).first().click();
t.log('universal', await U.algo2Rule(page, { universal: ['₹', target] }, { edit: true }));
const need = (target - u.netDayPnl) / 65; // points still missing, all from CE
await P(CE, Math.floor((last[CE] + need - 2) * 20) / 20); await S.sleep(1500);
u = (await t.algo2()).universalProfit; const under = { net: u.netDayPnl, open: Object.keys((await t.algo2()).activeEntries).length };
await P(CE, last[CE] + 4); await t.wait(async () => !Object.keys((await t.algo2()).activeEntries).length, 5000); await S.sleep(1000);
s2 = await t.algo2(); const n2 = s2.tradeLog.length; const lastTwo = s2.tradeLog.slice(-2);
await t.shot('7-universal');
t.check('B6b', `Universal Profit ₹${target}: all trades close`, 'open just under the target; CE and PE both closed when reached', { under, hit: s2.universalProfit.hit, exits: lastTwo.map((r) => [r.symbol, r.side, r.exitReason, r.fillPrice]) }, under.open === 2 && under.net < target && !Object.keys(s2.activeEntries).length && lastTwo.every((r) => r.side === 'SELL'), 'b1-7-universal.png');
await fresh(); for (const k of [CE, PE, STOP, TGT]) await P(k, last[k] + 1); await S.sleep(4000);
s2 = await t.algo2();
t.check('B6c', 'After Universal Profit nothing re-enters', '0 new trades', { newRows: s2.tradeLog.length - n2, states: [...new Set(Object.values(s2.ruleStates))] }, s2.tradeLog.length === n2, 'b1.log');

await page.locator('button.text-left', { hasText: 'CE+PE' }).first().click(); await S.sleep(3000);
const idle = { activeTrades: (await page.locator('body').innerText()).match(/Active Trades \((\d+)\)/)?.[1], badge: await badge() }; await t.shot('8-badge-after-close');
t.check('B4e', 'Badge and entry line after every trade is closed', 'no longer "GREEN · Entry"', idle, !/GREEN ·/.test(idle.badge), 'b1-8-badge-after-close.png');
// ---- universal profit in percent of the capital; a higher target lets trading go on
u = (await t.algo2()).universalProfit; const cap = 1_000_000, pct = Math.ceil((u.netDayPnl + 900) / cap * 1000) / 10;
t.log('universal %', await U.algo2Rule(page, { universal: ['%', pct] }, { edit: true })); const c0 = (await t.algo2()).universalProfit;
await fresh(); e = await enter(CE); const e3 = await enter(PE); await S.sleep(800); u = (await t.algo2()).universalProfit; const goal = pct / 100 * cap; const need2 = (goal - u.netDayPnl) / 65;
await P(CE, Math.floor((last[CE] + need2 - 2) * 20) / 20); await S.sleep(1500); const under2 = { net: (await t.algo2()).universalProfit.netDayPnl, open: Object.keys((await t.algo2()).activeEntries).length };
await P(CE, last[CE] + 4); await t.wait(async () => !Object.keys((await t.algo2()).activeEntries).length, 5000); await S.sleep(1000); s2 = await t.algo2();
t.check('B6d', `Universal Profit ${pct} % of ₹10,00,000 = ₹${goal}`, 'trading goes on after the target is raised; every open trade closes when it is reached', { entered: [!!e, !!e3], backendTarget: c0, under2, exits: s2.tradeLog.slice(-under2.open).map((r) => [r.symbol, r.side, r.exitReason, r.fillPrice]), held: [await held(CE), await held(PE)] }, !!e && !!e3 && under2.open >= 2 && under2.net < goal && s2.tradeLog.slice(-under2.open).every((r) => r.side === 'SELL' && r.exitReason === 'HA_UNIVERSAL_PROFIT') && !Object.keys(s2.activeEntries).length && (await held(CE)) === 0 && (await held(PE)) === 0, await t.shot('9-universal-percent'));

// ---- every fill against the prices that were really sent
let bad = 0, checked = 0;
for (const r of s2.tradeLog) { const sent = t.sent(r.symbol).filter((q) => q.at <= r.fillAt); const px = sent.filter((q, i) => i === sent.length - 1 || q.at > r.fillAt - 10).map((q) => q.p); checked += 1; // prices can be 1 ms apart: the one that fired, up to 10 ms before the fill
    if (!px.some((p) => Math.abs((r.side === 'BUY' ? r.fillPrice - p : p - r.fillPrice) - 0.05) <= 0.011)) { bad += 1; t.log('fill differs from the last sent price', { r, px }); } }
t.check('B5b', 'Every order filled at the real traded price (last sent LTP, +0.05 buy / -0.05 sell)', '0 differences', { fills: checked, differences: bad }, checked > 10 && bad === 0, 'sent.csv');
const byTrade = Object.values(Object.groupBy(s2.tradeLog, (r) => r.tradeId));
const ob = (await t.get('/api/trade/orders')).data;
t.check('B9e', 'Each trade has exactly one BUY and one SELL', 'every trade 1 + 1', { trades: byTrade.length, wrong: byTrade.filter((g) => g.filter((r) => r.side === 'BUY').length !== 1 || g.filter((r) => r.side === 'SELL').length !== 1).length, ordersInBookSinceRestart: ob.length }, byTrade.every((g) => g.length === 2), 'b1.log');
t.check('B4d', 'The original chart never changes', 'closed candles from before the trade keep their colours during it', { before, aboveCost: up.original, nextMinute: upFalling.original }, up.original.includes(before.slice(-7, -1)) && upFalling.original.includes(before.slice(-7, -1)), 'b1-2-above-cost.png');
await t.finish();
