// The two ends of the recording day.   PHASE=open: nothing starts by itself at 09:15; Start before the market opens; the strike changes.
// PHASE=end: Stop forgotten: ends by itself at 15:40; Start after that is refused.   (~6 min each)
import fs from 'node:fs';
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';
const open = process.env.PHASE === 'open', SPOT = 'Nifty 50';
const t = await boot({ name: process.env.RUN || 'r24', start: open ? '09:12:40' : '15:36:00', title: open ? 'sessionopen' : 'sessionend', hash: 'ha-hold', beforeBackend: async (x) => { await x.price(SPOT, 25800); } });
const { page, s } = t; const btn = (name) => page.getByRole('button', { name, exact: true }); const body = () => page.locator('body').innerText();
const TICKS = `${s.app}/backend/.data/ticks`; const files = () => (fs.existsSync(TICKS) ? fs.readdirSync(TICKS) : []); const status = () => t.get('/api/recorder/status'); const short = (r) => ({ recording: r.recording, contracts: r.contracts.map((c) => c.symbol), prices: r.recordedTicks });
const ticks = () => fs.readFileSync(`${TICKS}/${files()[0]}`, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.type === 'TICK');
t.log('rule', await U.algo2Rule(page, { option: { type: 'BOTH', expiry: '05JAN2027', mode: 'ATM_OFFSET', moneyness: 'ATM' }, start: '09:20', stop: '15:00', square: '15:15', max: 5, delaySec: 20 })); await U.master(page, 'HA Hold', true); await S.go(page, 'replay'); await S.sleep(3000);
if (open) {
    await t.until(t.at('09:15:40')); const r = await status();
    t.check('S-0915', '09:15 passes with Algo 2 on and Start not pressed', 'nothing is recorded', { ...short(r), files: files() }, !r.recording && !files().length, await t.shot('0915'));
    await btn('● Start recording').click(); await S.sleep(4000); const a = await status(); await t.price(SPOT, 25900); const b = await t.wait(async () => { const x = await status(); return x.contracts.length === 4 && x; }, 30_000, 1000); await S.sleep(8000); const c = ticks(); await t.shot('strike-changed');
    await btn('■ Stop recording').click(); await S.sleep(2000); await page.getByRole('button', { name: 'Load & Replay' }).first().click(); await S.sleep(4000); const choices = await page.locator('select[title="CE contract"] option').allInnerTexts(); const want = choices.find((x) => x.includes('25900')); await page.locator('select[title="CE contract"]').selectOption({ label: want }); await S.sleep(3000); const shown = await page.locator('[data-leg]').evaluateAll((x) => x.map((e) => e.dataset.leg));
    t.check('S-strike-change', 'The strike of Algo 2 changes during the recording (index 25800 -> 25900)', 'the new CE and PE are recorded too, in the same file; they can be picked when playing', { before: short(a), after: b && short(b), pricesOf: [...new Set(c.map((x) => x.sym))], files: files().length, choices, shown }, a.contracts.length === 2 && !!b && new Set(c.map((x) => x.sym)).size === 4 && files().length === 1 && choices.length === 2 && shown.some((x) => x.includes('25900CE')), await t.shot('pick'));
} else {
    await btn('● Start recording').click(); await S.sleep(4000); const a = await status(); await t.until(t.at('15:39:50')); const b = await status(); await t.until(t.at('15:40:04')); const c = await status(); await S.sleep(15_000); const last = ticks().at(-1).rt; const text = (await body()).match(/REC: \w+/)?.[0];
    t.check('S-1540', 'Stop forgotten', 'ends by itself at 15:40, prices still coming', { at1536: short(a), at153950: short(b), at154004: short(c), lastPrice: t.ist(last), stopped: c.lastStop, badge: text }, a.recording && b.recording && !c.recording && last < t.at('15:40:00') && last > t.at('15:39:57') && c.lastStop.reason === 'END_OF_DAY' && /Stopped/.test(text), await t.shot('1540'));
    await btn('● Start recording').click(); await S.sleep(1200); const msg = (await body()).match(/The market is closed[^\n]*/)?.[0];
    t.check('S-after-1540', 'Start after 15:40', 'refused with the reason', { msg, recording: (await status()).recording, files: files().length }, !!msg && !(await status()).recording && files().length === 1, await t.shot('after-1540'));
}
await t.finish();
