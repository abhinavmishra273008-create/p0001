// Section A3 (risk settings), A5 and start time / max trades / Exit All for Algo 1. Every rule and risk value is typed
// in the browser; prices are pinned, so each trigger is approached, just missed, then hit.   node risk.mjs  (~12 min)
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const C = Array.from({ length: 16 }, (_, i) => `NIFTY12JAN27${26000 + 50 * i}CE`);
const t = await boot({ name: process.env.RUN || 'func2', api: 18082, web: 15175, fake: 19082, start: '10:00:20', title: 'risk',
    beforeBackend: async (x) => { for (const c of C) await x.price(c, 100); } });
const { page } = t;
const P = (sym, p) => t.price(sym, p);
const pos = async (sym) => Object.values((await t.algo1()).activeEntries || {}).find((e) => e.symbol === sym) || null;
const rows = async (sym, side) => (await t.algo1()).tradeLog.filter((r) => r.symbol === sym && (!side || r.side === side));
const book = async (sym, side) => (await t.get('/api/trade/orders')).data.filter((o) => o.tradingsymbol === sym && o.transactiontype === side);
const gone = (sym, ms = 4000) => t.wait(async () => !(await pos(sym)), ms);
const base = { start: '10:02', stop: '10:40', square: '10:45', entry: { mode: 'IMMEDIATE' }, exit: { mode: 'NONE' }, max: 1 };
let n = 0;
/** New "buy at start time, hold until risk rules" rule on its own contract, through the form. Returns [symbol, entry price]. */
const trade = async (extra = {}) => { const sym = C[n]; n += 1; const m = await U.algo1Rule(page, { ...base, ...extra, symbol: sym }); if (!m.startsWith('OK')) t.log('SAVE', m); const e = await t.wait(() => pos(sym), 5000); return [sym, e?.entryPrice]; };
const r05 = (x) => Math.round(x * 20) / 20;
/** Exit once? Returns the facts for the report. */
const exitOf = async (sym) => { await gone(sym); await S.sleep(1200); const s = await rows(sym, 'SELL'), b = await book(sym, 'SELL'); return { sells: s.length, sellOrders: b.length, reason: s[0]?.exitReason || s[0]?.reason, fill: s[0]?.fillPrice, sentAt: s[0]?.orderSentAt }; };
const once = (x, reason, fill) => x.sells === 1 && x.sellOrders === 1 && new RegExp(reason).test(x.reason) && x.fill === fill;

await t.balance(1_000_000);
await S.go(page, 'automation');
// the copied data may hold entries that were paused in the real app
await S.sleep(2000);
const resume = page.getByRole('button', { name: 'Resume Algo 1 Entries' });
if (await resume.count()) { await resume.click(); await S.sleep(1000); }
// start time: saved and switched on 60+ s before 10:02
const s0 = C[n]; n += 1;
t.log('first rule', await U.algo1Rule(page, { ...base, symbol: s0 }));
await U.master(page, 'Automation', true);
await t.until(t.at('10:01:59.800')); const early = await pos(s0);
const e0 = await t.wait(() => pos(s0), 6000);
t.check('A3-start', 'Start Algo Time with "buy at start time" (IMMEDIATE)', 'no trade before 10:02:00, one within ~1 s after', { before: !!early, enteredAt: e0 && t.ist(e0.enteredAt), orders: (await book(s0, 'BUY')).length }, !early && e0 && e0.enteredAt >= t.at('10:02') && e0.enteredAt < t.at('10:02') + 2000 && (await book(s0, 'BUY')).length === 1, 'risk.log');

// everything off: a deep fall must not close anything; then a stop typed in while the trade is open
await P(s0, 60); await S.sleep(3000);
const heldOff = !!(await pos(s0));
t.check('A5-sl-off', 'Stop Loss off: 40 point fall', 'trade stays open', { open: heldOff }, heldOff, 'risk.log');
let msg = await U.riskRules(page, { sl: 50 }); await t.shot('sl');
await P(s0, 50.1); await S.sleep(1200); const at50 = !!(await pos(s0));
await P(s0, 50.05); let x = await exitOf(s0);
t.check('A3-SL-live', 'Stop Loss typed while a trade is open applies to it (no restart)', 'cost 100.05, SL 50: open at 50.10, one exit at 50.05', { msg, openAt50_10: at50, ...x }, at50 && once(x, 'SL_HIT', 50), 'risk-sl.png');

msg = await U.riskRules(page, { sl: 5 });
let [s, e] = await trade();
await P(s, r05(e - 4.95)); await S.sleep(1200); let still = !!(await pos(s));
let at = await P(s, r05(e - 5)); x = await exitOf(s);
t.check('A3-SL', 'Stop Loss 5 points', `cost ${e}: open at ${r05(e - 4.95)}, one exit at ${r05(e - 5)}`, { openJustAbove: still, ...x, ms: x.sentAt - at }, still && once(x, 'SL_HIT', r05(e - 5.05)), 'risk.log');
[s, e] = await trade();
await P(s, 80); x = await exitOf(s);
t.check('A3-SL-jump', 'Stop Loss when the price jumps past it (100 -> 80)', 'one exit at the market, 79.95', x, once(x, 'SL_HIT', 79.95), 'risk.log');

msg = await U.riskRules(page, { sl: false, ctc: [5, 0] });
[s, e] = await trade();
await P(s, r05(e + 4.95)); await S.sleep(900); await P(s, r05(e - 1)); await S.sleep(1200); const notArmed = !!(await pos(s));
await P(s, r05(e + 5)); await S.sleep(900); await t.shot('ctc-armed'); await P(s, r05(e + 0.05)); await S.sleep(1200); still = !!(await pos(s));
at = await P(s, e); x = await exitOf(s);
t.check('A3-CTC', 'Cost-to-Cost: activate at +5, stop at entry', 'not active at +4.95 (no exit under cost); active at +5; open at +0.05; one exit at cost', { msg, notArmedAt4_95: notArmed, openAt0_05: still, ...x, ms: x.sentAt - at }, notArmed && still && once(x, 'CTC', r05(e - 0.05)), 'risk-ctc-armed.png');
msg = await U.riskRules(page, { ctc: [5, 2] });
[s, e] = await trade();
await P(s, r05(e + 6)); await S.sleep(900); await P(s, r05(e + 2.05)); await S.sleep(1200); still = !!(await pos(s));
await P(s, r05(e + 2)); x = await exitOf(s);
t.check('A3-CTC-lock', 'Cost-to-Cost: activate at +5, stop at +2', 'open at +2.05, one exit at +2', { openAt2_05: still, ...x }, still && once(x, 'CTC', r05(e + 1.95)), 'risk.log');

msg = await U.riskRules(page, { ctc: false, pl: [500, 300] });
[s, e] = await trade();
await P(s, r05(e + 7.65)); await S.sleep(900); await P(s, r05(e + 4)); await S.sleep(1200); const plNot = !!(await pos(s));
await P(s, r05(e + 7.7)); await S.sleep(900); await P(s, r05(e + 4.65)); await S.sleep(1200); still = !!(await pos(s));
at = await P(s, r05(e + 4.6)); x = await exitOf(s);
t.check('A3-PL', 'Profit Lock: trigger ₹500, lock ₹300 (65 qty)', 'not armed at ₹497.25; armed at ₹500.50; open at ₹302.25; one exit at ₹299', { msg, notArmed: plNot, openAt302: still, ...x, ms: x.sentAt - at }, plNot && still && once(x, 'PROFIT_LOCK', r05(e + 4.55)), 'risk.log');
await P(s, 100);

// Max SL Hits
msg = await U.riskRules(page, { pl: false, sl: 5, csl: 2 });
const sold = (sym, k) => t.wait(async () => (await rows(sym, 'SELL')).length >= k, 5000);
[s] = await trade({ max: 0 }); await P(s, 90); await sold(s, 1); const againAfter1 = !!(await t.wait(() => pos(s), 5000));
await P(s, 80); await sold(s, 2); await S.sleep(1500); await t.shot('max-sl-stopped');
let rk = await t.get('/api/risk/status'); const stoppedRule = (await t.algo1()).rules.find((r) => r.tradingsymbol === s);
const [, other] = await trade();
t.check('A3-CSL', 'Max SL Hits 2', 'after 1 hit it buys again; after 2 in a row this rule is OFF, the account is not halted, the next rule enters', { msg, againAfter1, buys: (await rows(s, 'BUY')).length, enabled: stoppedRule?.enabled, halted: rk.halted, otherEntered: !!other }, againAfter1 && (await rows(s, 'BUY')).length === 2 && stoppedRule?.enabled === false && stoppedRule.stoppedByLoss === true && !rk.halted && !!other, 'risk-max-sl-stopped.png');

// the number a user reads before typing a day limit
const dayNet = async () => (await t.get('/api/account/snapshot')).netDayPnl;
{ await S.sleep(1500); const box = await page.locator('div.rounded', { hasText: /^Live Day P&L/ }).last().innerText().catch(() => ''); const shown = Number((box.split('₹')[1] || '').replace(/[^\d.-]/g, '')) * (/-/.test(box) ? -1 : 1) || 0; const real = await dayNet(); await t.shot('day-pnl');
t.check('A3-day-pnl', 'Risk panel "Live Day P&L" (Universal Exit off)', 'same net day P&L as the badge at the top', { riskPanel: box.replace(/\s+/g, ' '), backendNetDayPnl: real }, Math.abs(Math.abs(shown) - Math.abs(real)) < 5, 'risk-day-pnl.png'); }

// Universal Exit: loss, profit in rupees, profit in %
const ue = async (id, label, mk, dir) => {
    msg = await U.riskRules(page, { sl: false, csl: false, ue: false });
    [s, e] = await trade(); await P(s, 100); await S.sleep(1500);
    const openNow = Object.values((await t.algo1()).activeEntries).map((q) => q.symbol);
    const day = await dayNet();
    const { ue: v, limit } = mk(day); msg = await U.riskRules(page, { ue: v });
    await S.sleep(1500); const base2 = await dayNet();
    const need = (limit - base2) / 65; // points still missing on this contract
    await P(s, r05(100 + need - dir * 1.5)); await S.sleep(2600); const near = { dayPnl: await dayNet(), open: Object.keys((await t.algo1()).activeEntries).length };
    at = await P(s, r05(100 + need + dir * 1.5));
    await t.wait(async () => !Object.keys((await t.algo1()).activeEntries).length, 6000); await S.sleep(1200);
    rk = await t.get('/api/risk/status');
    const sl = await Promise.all(openNow.map(async (q) => (await rows(q, 'SELL')).length));
    const n0 = (await t.algo1()).tradeLog.length; const [q1, q2] = await trade(); await S.sleep(1000); await t.shot(id);
    t.check(id, label, `open at ₹${Math.round(limit - dir * 97)}, all ${openNow.length} trades closed once past ₹${Math.round(limit)}, then halted: no new trade`, { msg, near, closed: openNow.length, sellsPerTrade: sl, halted: rk.halted, why: rk.haltReason, newTradeAfter: !!q2, rowsAdded: (await t.algo1()).tradeLog.length - n0 }, near.open === openNow.length && sl.every((k) => k === 1) && rk.halted && !q2, `risk-${id}.png`);
    await U.riskRules(page, { ue: false });
    await page.getByRole('button', { name: 'Unlock & Resume' }).click(); await t.wait(() => pos(q1), 6000);
};
await ue('A3-UE-loss', 'Universal Exit: max loss ₹', (d) => ({ ue: { mode: '₹', loss: Math.round(Math.abs(Math.min(0, d)) + 700), profit: 0 }, limit: -Math.round(Math.abs(Math.min(0, d)) + 700) }), -1);
await ue('A3-UE-profit', 'Universal Exit: max profit ₹', (d) => ({ ue: { mode: '₹', loss: 0, profit: Math.round(Math.max(0, d) + 700) }, limit: Math.round(Math.max(0, d) + 700) }), 1);
await ue('A3-UE-percent', 'Universal Exit: max profit % of capital', (d) => { const pc = Math.ceil((Math.max(0, d) + 700) / 1000) / 10; return { ue: { mode: '%', loss: 0, profit: pc }, limit: pc * 10_000 }; }, 1);

// wrong values
msg = await U.riskRules(page, { ctc: [5, 6] });
const hint = await page.getByText('it will be capped at half the trigger').isVisible().catch(() => false);
t.check('A3-CTC-bad', 'Cost-to-Cost stop above its trigger (5 / 6)', 'the screen and the backend agree on what happens', { message: msg, hintOnScreen: hint ? 'it will be capped at half the trigger' : 'none' }, !(hint && /must|less|cannot|fail/i.test(msg)), 'risk.log');
await page.reload(); await S.sleep(3000);
t.log('risk all off', await U.riskRules(page, { sl: false, ctc: false, pl: false, ue: false, csl: false }));

// Exit All, then a restart; then max trades / day over a restart
let live = Object.values((await t.algo1()).activeEntries).map((q) => q.symbol);
if (!live.length) { await trade(); live = Object.values((await t.algo1()).activeEntries).map((q) => q.symbol); }
await page.getByRole('button', { name: /^Exit All/ }).click();
await t.wait(async () => !Object.keys((await t.algo1()).activeEntries).length, 6000); await S.sleep(2500);
let a = await t.algo1(); const rowsAfter = a.tradeLog.length;
await t.shot('exit-all'); await t.restartBackend(); await S.sleep(6000);
a = await t.algo1();
t.check('A3-exit-all', 'Exit All (Algo 1): closes everything, nothing re-enters, also after a restart', `${live.length} closed, entries paused, 0 new rows`, { closed: live, dialog: page.dialogs.at(-1)?.slice(0, 70), paused: a.entriesPaused, newRows: a.tradeLog.length - rowsAfter }, a.entriesPaused && a.tradeLog.length === rowsAfter && !Object.keys(a.activeEntries).length, 'risk-exit-all.png');
const doneToday = a.rules.filter((r) => a.tradeLog.some((q) => q.ruleId === r.id && q.side === 'BUY')).map((r) => r.id);
await page.reload(); await S.sleep(3000);
await page.getByRole('button', { name: 'Resume Algo 1 Entries' }).click(); await S.sleep(5000);
a = await t.algo1(); await t.shot('max-trades-after-restart');
const again = a.tradeLog.slice(rowsAfter).filter((r) => r.side === 'BUY' && doneToday.includes(r.ruleId));
t.check('A3-max-restart', 'Max trades per day = 1 still holds after a backend restart', 'rules that already traded today do not trade again', { rulesThatHadTheirOneTrade: doneToday.length, tradedAgain: again.length, example: again[0] && [again[0].symbol, t.ist(again[0].fillAt)] }, again.length === 0, 'risk-max-trades-after-restart.png');
await t.finish();
