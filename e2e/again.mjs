// Algo 2: after its own Profit Target a contract is bought again and again, until "Stop New Entries"; the Universal Profit ends the day.
// Also: the Algo 2 chart shows Heikin-Ashi candles and no indicator.   node again.mjs   (~9 min)
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';
const CE = 'NIFTY05JAN2725800CE', PE = 'NIFTY05JAN2725800PE';
const t = await boot({ name: process.env.RUN || 'r24', start: '10:00:20', title: 'again', hash: 'ha-hold', beforeBackend: async (x) => { await x.price('Nifty 50', 25800); await x.price(CE, 100); await x.price(PE, 100); } });
const { page } = t; const log = async () => (await t.algo2()).tradeLog; const open = async () => Object.values((await t.algo2()).activeEntries).map((e) => e.symbol).sort();
const option = { type: 'BOTH', expiry: '05JAN2027', mode: 'EXACT_STRIKE', strike: 25800 };
t.log('rule', await U.algo2Rule(page, { option, start: '10:02', stop: '10:06', square: '10:12', max: 20, delaySec: 0, target: 5, stopPts: false, c2c: false })); await U.master(page, 'HA Hold', true);
/** One minute: a candle that opens at 100 and turns green (buy), then +7 (over the target of 5). */
const round = async () => { for (const k of [CE, PE]) await t.price(k, 100); await t.second(2); await S.sleep(500); for (const k of [CE, PE]) await t.price(k, 100.5); await S.sleep(3000); const bought = await open(); for (const k of [CE, PE]) await t.price(k, 107); await S.sleep(3000); const left = await open(); for (const k of [CE, PE]) await t.price(k, 100); return { at: t.ist().slice(0, 5), bought: bought.length, openAfterTarget: left.length }; };
await t.until(t.at('10:01:50')); const rounds = []; while (t.now() < t.at('10:04:40')) rounds.push(await round()); t.log('rounds', rounds);
const l1 = await log(); const why = [...new Set(l1.filter((x) => x.side === 'SELL').map((x) => x.exitReason))];
t.check('Q-target-again', 'Algo 2 Profit Target 5 points, four minutes in a row', 'at the target the trade closes; at the next green candle CE and PE are bought again', { rounds, buys: l1.filter((x) => x.side === 'BUY').length, sells: l1.filter((x) => x.side === 'SELL').length, reasons: why }, rounds.length >= 3 && rounds.every((r) => r.bought === 2 && r.openAfterTarget === 0) && String(why) === 'PROFIT_TARGET_HIT', await t.shot('target-again'));
await t.until(t.at('10:06:05')); const late = [await round(), await round()];
t.check('Q-time-over', 'Green candles after "Stop New Entries" 10:06', 'nothing is bought any more', { late, buys: (await log()).filter((x) => x.side === 'BUY').length }, late.every((r) => r.bought === 0) && (await log()).length === l1.length, await t.shot('time-over'));
const pane = page.locator('div', { hasText: 'CALL (CE) · Algo 2' }).last().locator('..').locator('..'); const legend = (await page.locator('body').innerText()).match(/\d\d:\d\d:\d\d HA [^\n]*/g) || [];
t.check('Q-ha-only', 'Charts of the Algo 2 page', 'Heikin-Ashi candles for CE and PE, no indicator line', { haCharts: legend.length, example: legend[0], indicatorNames: ((await pane.innerText()).match(/\b(EMA|SMA|Supertrend|RSI|MACD|VWAP|HMA|TEMA)\s*\d/g) || []) }, legend.length >= 2 && !(await pane.innerText()).match(/\b(EMA|SMA|Supertrend|RSI|MACD|VWAP|HMA|TEMA)\s*\d/), await t.shot('ha-only'));
await t.finish();
