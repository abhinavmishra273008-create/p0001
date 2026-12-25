// Sections A1, A2 and the remaining Algo 1 inputs: CE+PE charts, both-leg orders and their gap, one leg failing,
// strike modes, spot signal, lots, restart with open trades.   node dual.mjs  (~12 min)
import fs from 'node:fs';
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';
import * as R from './ref.mjs';

const SPOT = 'Nifty 50';
const E1 = 'NIFTY05JAN27', E2 = 'NIFTY12JAN27';
const t = await boot({ name: process.env.RUN || 'func2', api: 18082, web: 15175, fake: 19082, start: '10:00:20', title: 'dual', beforeBackend: async (x) => { await x.price(SPOT, 25800); } });
const { page, s } = t;
const P = (sym, p) => t.price(sym, p);
const legs = async (id) => Object.fromEntries(Object.entries((await t.algo1()).activeEntries).filter(([k]) => k.startsWith(id)).map(([k, v]) => [k.split(':')[1] || 'ONE', v]));
const log1 = async (id) => (await t.algo1()).tradeLog.filter((r) => r.ruleId === id);
const save = async (r) => { const m = await U.algo1Rule(page, r); const list = (await t.algo1()).rules; if (!m.startsWith('OK')) t.log('SAVE', m); return list.at(-1).id; };
/** Leave only these rules switched ON (on their cards; open trades stay open). More than about five two-leg rules at once stall the backend, see busy.mjs. */
const keepOn = async (...keep) => { for (const [i, r] of (await t.algo1()).rules.entries()) if (!!r.enabled !== keep.includes(r.id)) { await page.locator('button[title^="Switch this rule"]').nth(i).click(); await S.sleep(900); } };
/** The next full minute that is at least `sec` seconds away, as HH:MM. */
const minuteIn = (sec) => { const ms = Math.ceil((t.now() + sec * 1000) / 60_000) * 60_000; return t.ist(ms).slice(0, 5); };
const now = { entry: { mode: 'IMMEDIATE' }, exit: { mode: 'NONE' }, stop: '10:40', square: '10:45', max: 1 };

await t.balance(50_000_000);
await S.go(page, 'automation');

// ---- A1: both charts together, with the right data
const atm = await save({ ...now, start: '10:05', option: { type: 'BOTH', expiry: '05JAN2027', mode: 'ATM_OFFSET', moneyness: 'ATM' } });
await U.master(page, 'Automation', true);
await S.sleep(6000);
/** Every chart on screen: contract name and the newest candle printed above it. */
const charts = () => page.evaluate(() => [...document.querySelectorAll('div')].filter((d) => d.children.length <= 3 && /^\d\d\/\d\d\/\d{4}, \d\d:\d\d:\d\d OHLC /.test(d.innerText || '')).map((d) => {
    let p = d; while (p && !/NIFTY\w+(CE|PE)|Nifty 50/.test(p.innerText)) p = p.parentElement;
    const m = d.innerText.match(/, (\d\d:\d\d):\d\d OHLC ([\d.]+) \/ ([\d.]+) \/ ([\d.]+) \/ ([\d.]+)/);
    return m && { sym: p.innerText.match(/NIFTY\w+(CE|PE)|Nifty 50/)[0], min: m[1], o: +m[2], h: +m[3], l: +m[4], c: +m[5] };
}).filter(Boolean));
const barSent = (sym, hhmm, until) => { const from = t.at(hhmm); const q = t.sent(sym).filter((x) => x.at >= from && x.at < from + 60_000 && x.at <= until).map((x) => x.p); return q.length ? { o: q[0], h: Math.max(...q), l: Math.min(...q), c: q.at(-1), n: q.length } : null; };
await t.until(t.at('10:02:00')); // from the first full candle
let seen = 0, wrong = [], syms = new Set();
for (let i = 0; i < 24; i += 1) {
    const cs = await charts(); const at = t.now();
    for (const c of new Map(cs.map((q) => [q.sym, q])).values()) {
        if (c.min < '10:02') continue;
        syms.add(c.sym); seen += 1;
        const lately = [0, 300, 600, 900, 1200, 1600].map((d) => barSent(c.sym, c.min, at - d)).filter(Boolean); // the screen may lag a tick or two
        if (!lately.some((b) => ['o', 'h', 'l', 'c'].every((k) => Math.abs(b[k] - c[k]) < 0.011))) wrong.push({ c, sent: lately[0] });
    }
    await S.sleep(4000);
}
const proof1 = await t.shot('a1-both-charts');
const [ce, pe] = [`${E1}25800CE`, `${E1}25800PE`];
t.check('A1a', 'Algo Automation tab: CE and PE charts together, each with its own data', `${ce} and ${pe} side by side; every sampled candle (open/high/low/close) equals the ticks sent`, { charts: [...syms], samples: seen, wrong: wrong.length, first: wrong[0] }, syms.has(ce) && syms.has(pe) && seen > 30 && !wrong.length, proof1);
// candle history behind both charts = what the broker's history call returns
const hist = async (sym) => { const i = t.instruments.find((x) => x.symbol === sym); return (await fetch(`http://127.0.0.1:${s.fake}/getCandleData`, { method: 'POST', body: JSON.stringify({ exchange: 'NFO', symboltoken: i.token, interval: 'ONE_MINUTE', fromdate: '2026-12-24 09:15', todate: '2026-12-24 09:59' }) }).then((r) => r.json())).data; };
const res = {};
for (const sym of [ce, pe]) {
    const want = new Map((await hist(sym)).map((r) => [r[0].slice(11, 16), r.slice(1, 5)]));
    const pane = page.locator('div.rounded-lg.border', { hasText: sym }).filter({ has: page.locator('canvas') }).last();
    const cv = pane.locator('canvas').first(); await cv.evaluate((c) => c.scrollIntoView({ block: 'center' })); await S.sleep(500); const b = await cv.boundingBox();
    let ok = 0, bad = 0; const mins = new Set();
    for (let k = 0; k < 40; k += 1) {
        await page.mouse.move(b.x + b.width * (0.55 + 0.4 * k / 40), b.y + b.height / 2); await S.sleep(60);
        const txt = (await pane.innerText()).match(/, (\d\d:\d\d):\d\d OHLC ([\d.]+) \/ ([\d.]+) \/ ([\d.]+) \/ ([\d.]+)/);
        const w = txt && want.get(txt[1]); if (!w || mins.has(txt[1])) continue;
        mins.add(txt[1]); if (w.every((v, j) => Math.abs(v - +txt[j + 2]) < 0.011)) ok += 1; else { bad += 1; t.log('history candle differs', { sym, min: txt[1], screen: txt.slice(2), broker: w }); }
    }
    res[sym] = { candlesChecked: mins.size, equal: ok, different: bad };
}
t.check('A1b', 'Past candles on both charts (read by moving the mouse over them)', 'equal to the broker history', res, Object.values(res).every((r) => r.equal > 8 && !r.different), proof1);
await S.go(page, 'options'); await S.sleep(2500);
await page.getByRole('button', { name: 'CE + PE Charts', exact: true }).click(); await S.sleep(2500);
const optCharts = await charts(); const proof2 = await t.shot('a1-option-chain-chart');
t.check('A1c', 'Option Chain tab: CE and PE charts together', 'both charts visible', { chartsOnScreen: [...new Set(optCharts.map((c) => c.sym))], switchButtons: await page.getByRole('button', { name: /^(Call \(CE\)|Put \(PE\))$/ }).count() }, new Set(optCharts.map((c) => c.sym.slice(-2))).size === 2, proof2);
await S.go(page, 'automation');
if (process.env.ONLY_A1) await t.finish();

// ---- A2: both legs, 11 rules (ATM, ITM5 .. OTM5): three together at their start time, then one after the other.
// Never more of them ON at once: three with open trades can stop the backend for minutes, see freeze.mjs.
const ids = [atm], both = (m, start) => save({ ...now, start, option: { type: 'BOTH', expiry: '05JAN2027', mode: 'ATM_OFFSET', moneyness: m } });
for (const m of ['ITM5', 'ITM4']) ids.push(await both(m, '10:05'));
t.log('3 CE+PE rules saved, start 10:05'); await t.until(t.at('10:05') + 6000); await t.shot('a2-both-legs-1005'); await keepOn();
for (const m of ['ITM3', 'ITM2', 'ITM1', 'OTM1', 'OTM2', 'OTM3', 'OTM4', 'OTM5']) { const id = await both(m, '10:00'); ids.push(id); await t.wait(async () => (await log1(id)).length >= 2, 15_000, 300); await keepOn(); }
/** When the order of a trade-log row really left (the row's own time is taken before the order waits for the disk). */
const sentAt = (row) => t.timelines().find((x) => x.side === row.side && x.symbol === row.symbol && x.orderSentAt >= row.orderSentAt - 5)?.orderSentAt ?? row.orderSentAt;
const gaps = [], strikes = [];
for (const [i, id] of ids.entries()) {
    const r = await log1(id); const c = r.find((x) => x.legKey.endsWith(':CE')), p = r.find((x) => x.legKey.endsWith(':PE'));
    if (c && p) { gaps.push({ rule: i, orderGapMs: Math.abs(sentAt(p) - sentAt(c)), fillGapMs: Math.abs(p.fillAt - c.fillAt), first: sentAt(c) <= sentAt(p) ? 'CE' : 'PE' }); strikes.push([c.symbol, p.symbol]); }
}
const g = gaps.map((x) => x.orderGapMs).sort((a, b) => a - b);
fs.writeFileSync(`${s.logs}/dual-gaps.json`, JSON.stringify({ gaps, strikes }, null, 1));
t.check('A2a', 'Both legs selected: both orders placed', '11 rules, 22 orders; gap reported', { rulesWithBothLegs: gaps.length, gapMedianMs: g[Math.floor(g.length / 2)], gapWorstMs: g.at(-1), first: [...new Set(gaps.map((x) => x.first))] }, gaps.length === 11, 'dual-gaps.json');
const wantStrike = (step, type) => 25800 + (type === 'CE' ? 1 : -1) * 50 * step;
const steps = [0, -5, -4, -3, -2, -1, 1, 2, 3, 4, 5];
const badS = strikes.filter(([c, p], i) => c !== `${E1}${wantStrike(steps[i], 'CE')}CE` || p !== `${E1}${wantStrike(steps[i], 'PE')}PE`);
t.check('A3-strike-step', 'ITM / ATM / OTM Step picks the right strikes (spot 25800)', 'ATM 25800; ITM1 = 25750 CE / 25850 PE ... OTM5 = 26050 CE / 25550 PE', { wrong: badS, sample: strikes.slice(0, 3) }, strikes.length === 11 && !badS.length, 'dual-gaps.json');
await t.shot('a2-22-orders');

// ---- A2: one leg cannot be bought (its ask is 3 % above the price, the app refuses such fills)
const fail = async (label, badType, strike) => {
    const [c, p] = [`${E2}${strike}CE`, `${E2}${strike}PE`]; const badSym = badType === 'PE' ? p : c;
    await P(c, 100); await P(p, 100); await S.admin(s, 'quote', { key: t.key(badSym), askPct: 3 }); await S.sleep(1500);
    const id = await save({ ...now, start: '10:05', option: { type: 'BOTH', expiry: '12JAN2027', mode: 'EXACT_STRIKE', strike } });
    await S.sleep(9000);
    const l = await legs(id); const st = (await t.algo1()).ruleStates; const tl = t.timelines().filter((x) => x.symbol === badSym);
    const facts = { goodLegOpen: !!l[badType === 'PE' ? 'CE' : 'PE'], failedLegOpen: !!l[badType], failedLegState: st[`${id}:${badType}`], attemptsIn9s: tl.length, why: tl[0]?.error || tl[0]?.status };
    const px = await t.shot(`a2-one-leg-fails-${badType}`);
    await S.admin(s, 'quote', { key: t.key(badSym), askPct: 0 }); const from = t.now();
    const late = await t.wait(async () => (await legs(id))[badType], 40_000, 300);
    t.check(`A2b-${badType}`, `${badType} leg cannot be filled (${label})`, 'report what happens to the other leg', { ...facts, afterQuoteIsNormal: late ? `failed leg bought ${((late.enteredAt - from) / 1000).toFixed(1)} s later` : 'failed leg not bought within 40 s', otherLegStillOpen: !!(await legs(id))[badType === 'PE' ? 'CE' : 'PE'] }, facts.goodLegOpen && !facts.failedLegOpen, px);
    return id;
};
const first = await fail('wide quote', 'PE', 25000);
await keepOn();
await fail('wide quote', 'CE', 25100);
await keepOn();

// ---- A2 with candle entries: both contracts turn green on the same tick, 3 rules
const gaps2 = [];
for (const k of [24600, 24700, 24800]) { await P(`${E2}${k}CE`, 100); await P(`${E2}${k}PE`, 100); }
// saved first; the app buys from the next candle on, the first one that it sees from its start
const ids2 = []; for (const k of [24600, 24700, 24800]) ids2.push(await save({ ...now, entry: { mode: 'CANDLE_GREEN_TICK' }, start: '10:00', option: { type: 'BOTH', expiry: '12JAN2027', mode: 'EXACT_STRIKE', strike: k } }));
await t.second(2);
for (const [i, k] of [24600, 24700, 24800].entries()) {
    const id = ids2[i], a = P(`${E2}${k}CE`, 101), b = P(`${E2}${k}PE`, 101); const [ta, tb] = await Promise.all([a, b]); await S.sleep(1500);
    const r = await log1(id); const c = r.find((x) => x.legKey.endsWith(':CE')), p = r.find((x) => x.legKey.endsWith(':PE'));
    gaps2.push({ sentGapMs: Math.abs(ta - tb), orderGapMs: c && p ? Math.abs(sentAt(p) - sentAt(c)) : null, ceMs: c && sentAt(c) - ta, peMs: p && sentAt(p) - tb }); await keepOn(...ids2.slice(i + 1)); // the rules that are still to come stay ON
}
t.check('A2c', 'Candle entry (green tick), both contracts turn green together', 'both legs bought; gap reported', gaps2, gaps2.every((x) => x.orderGapMs != null), 'dual.log');
await keepOn();

// ---- strike modes, lots, preview
const prev = async () => { await page.getByRole('button', { name: 'Preview Strike' }).click(); await S.sleep(2500); return page.evaluate(() => [...document.querySelectorAll('strong')].map((x) => x.innerText).filter((x) => /^NIFTY.*(CE|PE)$/.test(x))); };
const dl = await save({ ...now, start: '10:05', lots: 2, option: { type: 'BOTH', expiry: '12JAN2027', mode: 'DELTA', delta: 0.3 } });
await S.sleep(3000);
const dl1 = await legs(dl); const pv = await prev(); const px3 = await t.shot('a3-delta');
// independent: the listed contract whose Black-Scholes delta (at the volatility the broker's Greeks were made with) is nearest to 0.30
const best = (type) => t.instruments.filter((i) => i.name === 'NIFTY' && i.expiry === '12JAN2027' && i.instrumentType === 'OPTIDX' && i.symbol.endsWith(type)).map((i) => [i.symbol, Math.abs(R.bsDelta(25800, i.strike, i.expiry, type, 0.1, t.now()))]).sort((x, y) => Math.abs(x[1] - 0.3) - Math.abs(y[1] - 0.3))[0];
const [bC, bP] = [best('CE'), best('PE')];
t.check('A3-delta', 'Strike mode Delta 0.30, Lots 2', 'CE and PE nearest to delta 0.30 by the broker\'s Greeks; quantity 130 each', { CE: dl1.CE && [dl1.CE.symbol, dl1.CE.quantity], PE: dl1.PE && [dl1.PE.symbol, dl1.PE.quantity], expected: [bC, bP], preview: pv }, dl1.CE?.quantity === 130 && dl1.PE?.quantity === 130 && dl1.CE.symbol === bC[0] && dl1.PE.symbol === bP[0], px3);
await keepOn();
const one = await save({ ...now, start: '10:05', option: { type: 'PE', expiry: '12JAN2027', mode: 'EXACT_STRIKE', strike: 26500 } });
await S.sleep(2500); const o1 = await legs(one);
t.check('A3-exact', 'PE only, Exact Strike 26500', `only ${E2}26500PE bought`, o1.ONE?.symbol || o1, o1.ONE?.symbol === `${E2}26500PE`, 'dual.log');
await keepOn();
// the spot moves 100 points before the start time: a flat rule must follow to the new ATM strike
const at2 = `10:${String(new Date(t.now() + 19_800_000 + 120_000).getUTCMinutes()).padStart(2, '0')}`;
const mv = await save({ ...now, start: at2, option: { type: 'BOTH', expiry: '12JAN2027', mode: 'ATM_OFFSET', moneyness: 'ATM' } });
await S.sleep(2000); await P(SPOT, 25900); await t.until(t.at(at2) + 6000); const m1 = await legs(mv);
t.check('A3-atm-follow', 'ATM follows the spot (25800 -> 25900 before the start time)', '25900 CE and PE bought', { CE: m1.CE?.symbol, PE: m1.PE?.symbol }, m1.CE?.symbol === `${E2}25900CE` && m1.PE?.symbol === `${E2}25900PE`, 'dual.log');
await keepOn();

// ---- spot signal: green spot candle buys CE, red one closes it and buys PE
await t.second(57); await P(SPOT, 25900); await t.second(1);
const sp = await save({ start: '10:05', stop: '10:40', square: '10:45', max: 6, entry: { mode: 'CANDLE_GREEN_TICK' }, exit: { mode: 'CANDLE_RED_TICK_START' }, source: 'SPOT', option: { type: 'BOTH', expiry: '05JAN2027', mode: 'EXACT_STRIKE', strike: 26300 } });
await t.second(57); await t.second(2);
await S.sleep(1500); const flat = Object.keys(await legs(sp)).length;
await P(SPOT, 25904); await S.sleep(2500); const g1 = Object.keys(await legs(sp));
await P(SPOT, 25895); await S.sleep(3500); const g2 = Object.keys(await legs(sp));
t.check('A3-spot', 'Signal Candle Source = Spot', 'flat candle: nothing; green: CE only; red: CE closed, PE bought', { flat, green: g1, red: g2, log: (await log1(sp)).map((r) => [r.symbol.slice(-7), r.side, r.exitReason || r.reason]) }, flat === 0 && g1.join() === 'CE' && g2.join() === 'PE', 'dual.log');

// ---- restart with open trades: they are found again and still protected
await keepOn(first);
const acct = async () => { const d = await t.get('/api/account/snapshot'); const held = d.positions.data.filter((q) => +q.netqty); return { balance: Math.round(d.coins), dayPnl: Math.round(d.netDayPnl), openPositions: held.length, quantity: held.reduce((n, q) => n + +q.netqty, 0), orderBook: (await t.get('/api/trade/orders')).data.length }; };
const openBefore = (await t.algo1()).activeEntries; const nb = Object.keys(openBefore).length; const rowsB = (await t.algo1()).tradeLog.length; const acB = await acct();
await t.restartBackend(); await S.sleep(8000);
const a = await t.algo1(); const acA = await acct();
await S.go(page, 'positions'); await page.reload(); await S.sleep(3500);
t.check('A3-restart-account', 'Backend restart: balance, positions and order book of the paper account', 'same as before the restart', { before: acB, after: acA }, acA.openPositions === acB.openPositions && acA.orderBook === acB.orderBook && Math.abs(acA.balance - acB.balance) < 5000, await t.shot('a3-restart-positions'));
await S.go(page, 'automation');
t.check('A3-restart', 'Backend restart with open trades', `${nb} trades still open with the same cost, no new orders`, { open: Object.keys(a.activeEntries).length, sameCost: Object.entries(openBefore).every(([k, v]) => a.activeEntries[k]?.entryPrice === v.entryPrice), newRows: a.tradeLog.length - rowsB }, Object.keys(a.activeEntries).length === nb && Object.entries(openBefore).every(([k, v]) => a.activeEntries[k]?.entryPrice === v.entryPrice), 'dual.log');
await page.reload(); await S.sleep(3000);
t.log('SL 20', await U.riskRules(page, { sl: 20 }));
await P(`${E2}25000CE`, 60); await S.sleep(3000);
const x = (await t.algo1()).tradeLog.filter((r) => r.symbol === `${E2}25000CE` && r.side === 'SELL');
t.check('A3-restart-sl', 'Stop Loss still works on a trade opened before the restart', 'one SL_HIT exit', x.map((r) => [r.exitReason || r.reason, r.fillPrice]), x.length === 1 && /SL_HIT/.test(x[0].exitReason || x[0].reason), 'dual.log');
const left = (await t.get('/api/account/snapshot')).positions.data.filter((q) => q.tradingsymbol === `${E2}25000CE`).map((q) => +q.netqty);
await S.go(page, 'positions'); await S.sleep(1500);
t.check('A3-restart-flat', 'Paper position of that contract after its exit', 'quantity 0 (bought 65 before the restart, sold 65 after it)', { quantity: left }, left.every((q) => q === 0), await t.shot('a3-restart-after-exit'));
await S.go(page, 'automation');

// ---- money for one leg only
await page.getByRole('button', { name: /^Exit All/ }).click(); await S.sleep(4000);
await t.balance(9000); await S.go(page, 'automation');
if (await page.getByRole('button', { name: 'Resume Algo 1 Entries' }).count()) await page.getByRole('button', { name: 'Resume Algo 1 Entries' }).click();
await P(`${E2}24500CE`, 100); await P(`${E2}24500PE`, 100);
await keepOn(); // only the new rule trades
const mny = await save({ ...now, start: '10:05', option: { type: 'BOTH', expiry: '12JAN2027', mode: 'EXACT_STRIKE', strike: 24500 } });
await S.sleep(8000); const ml = await legs(mny); const err = t.timelines().filter((r) => r.symbol === `${E2}24500PE`);
t.check('A2d', 'Paper balance ₹9,000: enough for one leg (₹6,500) but not two', 'report what happens', { open: Object.keys(ml), failedAttempts: err.length, why: err[0]?.error, states: Object.fromEntries(Object.entries((await t.algo1()).ruleStates).filter(([k]) => k.startsWith(mny))) }, Object.keys(ml).length === 1, await t.shot('a2-no-money'));
await t.finish();
