// The long recording test in 44 minutes at real speed (Round 1 ran it for six hours): option chain and CE + PE charts open, both
// algos trading, feed drop, backend restart, all tabs closed, end of the recording at 15:40. Compared tick by tick.
//   node shortsoak.mjs
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';
import { analyze } from './analyze.mjs';

const RUN = process.env.RUN || 'r22';
const t = await boot({ name: RUN, api: +(process.env.API || 18082), web: +(process.env.WEB || 15175), fake: +(process.env.FAKE || 19082), start: '14:57:20', title: 'shortsoak' });
const { page, s } = t;
const rec = () => t.get('/api/recorder/status');
await t.balance(1_000_000); await S.go(page, 'automation');
const w = { start: '14:55', stop: '15:25', square: '15:30', max: 40, delaySec: 30, option: { type: 'BOTH', mode: 'ATM_OFFSET', moneyness: 'ATM' } };
t.log('algo 1', await U.algo1Rule(page, { ...w, entry: { mode: 'CANDLE_GREEN_CLOSE' }, exit: { mode: 'CANDLE_RED_CLOSE' } })); await U.master(page, 'Automation', true);
await S.go(page, 'ha-hold'); t.log('algo 2', await U.algo2Rule(page, { ...w, stopPts: 5, c2c: [0, 0], option: { ...w.option, moneyness: 'OTM2' } })); await U.master(page, 'HA Hold', true);
await S.go(page, 'automation'); let chain = await t.open('options');

await t.until(t.at('15:05')); await S.admin(s, 'drop', { ms: 120_000 });
await t.until(t.at('15:06')); const during = (await rec()).displayStatus; await t.shot('during-drop');
await t.until(t.at('15:12')); const down = t.now(); await t.restartBackend(20_000); const upAt = t.now();
await t.until(t.at('15:13:30')); const afterRestart = await rec(); await t.shot('after-restart', chain);
await t.until(t.at('15:18')); const c0 = (await rec()).recordedTicks; await chain.close(); await page.close();
await t.until(t.at('15:23')); const c1 = await rec(); t.page = await t.open('replay'); await S.sleep(3000);
t.check('S-tabs', 'All tabs closed for 5 minutes', 'the recording goes on', { before: c0, after: c1.recordedTicks, recording: c1.recording }, c1.recording && c1.recordedTicks > c0 + 1000, await t.shot('tabs-open-again'));
const trades = [(await t.algo1()).tradeLog.length, (await t.algo2()).tradeLog.length];
await t.until(t.at('15:39:30')); const before = await rec(); await t.until(t.at('15:41:10')); const end = await rec(); const proof = await t.shot('end');
await S.sleep(3000);
// everything sent from the first full minute to 15:39:58
const a = await analyze(RUN, { from: t.at('14:59'), until: t.at('15:39:58') }); const secs = (x) => x.split('-').map((h) => t.at(h));
const planned = [[t.at('15:05') - 3000, t.at('15:07') + 15_000], [down - 3000, upAt + 15_000]];
const strange = a.missingBlocks.filter((b) => { const [x, y] = secs(b.ist); return !planned.some(([p, q]) => x >= p && y <= q); });
t.log('compared', { ...a, rows: undefined });
t.check('S-ticks', '41 minutes: ticks sent against ticks saved, contract by contract', 'none missing outside the two planned interruptions; none twice, out of order or with a wrong price', { contracts: a.contracts, ...a.total, missingBlocks: a.missingBlocks, longestDelayMs: a.maxLagMs, tradeRows: trades }, a.total.saved > 10_000 && !strange.length && !a.total.dup && !a.total.outOfOrder && !a.total.wrongPrice, proof);
const g = a.gapSummary; const long = (from, to, sec) => g.filter((x) => { const at = t.at(x.k.split('@')[1] || '00:00:00'); return at >= from && at <= to && x.sec >= sec; });
const dropped = long(t.at('15:04:50'), t.at('15:05:20'), 110), restarted = long(down - 5000, down + 5000, 20);
t.check('S-gaps', 'Feed drop of 2 minutes and backend restart of 20 s', 'recording comes back by itself; each gap is written with its real length', { during, afterRestart: afterRestart.displayStatus, dropped, restarted }, afterRestart.recording && dropped.length > 0 && restarted.some((x) => x.k.startsWith('APP_RESTART')), 'log');
t.check('S-end', 'End of the recording', 'recording at 15:39:30, stopped after 15:40', { at15_39_30: before.recording, at15_41: end.recording, lastTick: end.lastTickAt && t.ist(end.lastTickAt) }, before.recording && !end.recording, proof);
await t.finish();
