// The Start / Stop recording of the Replay Lab: the CE and PE of Algo 2 in one file, nothing before Start or after Stop, no trades in
// it, goes on without the browser and after a restart; then played with both charts and tested with both algos.   node session.mjs  (~32 min)
import fs from 'node:fs';
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const CE = 'NIFTY12JAN2725650CE', PE = 'NIFTY12JAN2725650PE', OTHER = 'NIFTY12JAN2725600CE';
const cases = JSON.parse(fs.readFileSync('C:/Users/pp/p001-e2e-run/a3/cases.json', 'utf8'));
const path = (id) => cases.find((c) => c.rule.id.startsWith(id)).segments;
const paths = { [CE]: path('MODE green tick / red tick'), [PE]: path('IND EMA_CROSS_UP'), [OTHER]: path('MODE same-candle') };
const t = await boot({ name: process.env.RUN || 'r23', start: '10:00:20', title: 'session', hash: 'replay',
    beforeBackend: async (x) => { for (const [k, segments] of Object.entries(paths)) await S.admin(x.s, 'bars', { key: x.key(k), segments }); } });
let { page } = t; const { s } = t;
const btn = (name) => page.getByRole('button', { name, exact: typeof name === 'string' });
const body = () => page.locator('body').innerText();
const part = async (id, fn) => { try { await fn(); } catch (e) { t.log(`SCRIPT ERROR in ${id}: ${e.message.slice(0, 300)}`); t.check(`SCRIPT-${id}`, 'test script', 'runs', e.message.slice(0, 200), false, await t.shot(`error-${id.replace(/\W+/g, '-')}`)); } };
const near = (a, b, d) => Math.abs(a - b) <= d;
const num = (x) => Number(String(x ?? '').replace(/[^\d.-]/g, ''));
const TICKS = `${s.app}/backend/.data/ticks`;
const files = () => (fs.existsSync(TICKS) ? fs.readdirSync(TICKS) : []);
const hms = (ms) => t.ist(ms).slice(0, 8);
const status = () => t.get('/api/recorder/status');
const lines = (f) => fs.readFileSync(`${TICKS}/${f}`, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

await part('no rule', async () => {
    await S.sleep(2500); const text = (await body()).match(/Algo 2 has no strike yet[^\n]*/)?.[0]; await btn('● Start recording').click(); await S.sleep(1000);
    t.check('S-no-rule', 'Start before a strike is saved in Algo 2', 'a clear message, nothing recorded', { text, answers: ((await body()).match(/Algo 2 has no strike yet/g) || []).length, recording: (await status()).recording, files: files() }, !!text && !(await status()).recording && !files().length, await t.shot('no-rule'));
});
// the two rules: Algo 2 trades first, then Algo 1 on the same two contracts
await t.balance(5_000_000); await S.go(page, 'ha-hold');
const option = { type: 'BOTH', expiry: '12JAN2027', mode: 'EXACT_STRIKE', strike: 25650 };
t.log('A2', await U.algo2Rule(page, { option, start: '10:05', stop: '10:13', square: '10:14', max: 30, delaySec: 20, stopPts: 4, target: 3, c2c: [2, 0] })); await U.master(page, 'HA Hold', true);
await S.go(page, 'automation');
t.log('A1', await U.algo1Rule(page, { option, start: '10:15', stop: '10:23', square: '10:24', max: 30, entry: { mode: 'CANDLE_GREEN_TICK' }, exit: { mode: 'CANDLE_RED_TICK_START' } })); await U.master(page, 'Automation', true);
let file = null, startedAt = 0;
await part('start', async () => {
    await S.go(page, 'replay'); await t.until(t.at('10:03:20')); await S.sleep(5500); const b = await body(); const before = await status();
    t.check('S-nothing-alone', 'Market open, Algo 2 on, Start not pressed (10:03)', 'nothing is recorded; the page names the CE and PE that Start will record', { recording: before.recording, files: files(), text: b.match(/Start will record[^\n]*/)?.[0], badge: b.match(/REC: \w+/)?.[0] }, !before.recording && !files().length && b.includes(`Start will record: ${CE} + ${PE}`) && /REC: Stopped/.test(b), await t.shot('before-start'));
    startedAt = t.now(); await btn('● Start recording').click(); await S.sleep(4000); const r = await status(); const b2 = await body(); file = r.file;
    t.check('S-start', 'Start button', 'recording starts at once: one file, the CE and the PE of Algo 2', { recording: r.recording, contracts: r.contracts.map((c) => c.symbol), startedAt: hms(r.startedAt), files: files(), prices: r.recordedTicks, text: b2.match(/Status: [^\n]*/)?.[0], button: await btn('■ Stop recording').count() }, r.recording && String(r.contracts.map((c) => c.symbol)) === `${CE},${PE}` && Math.abs(r.startedAt - startedAt) < 1500 && files().length === 1 && files()[0] === r.file && r.recordedTicks > 5 && (await btn('■ Stop recording').count()) === 1, await t.shot('recording'));
});
await part('browser closed', async () => {
    const n = (await status()).recordedTicks; await page.close(); await S.sleep(60_000); const n2 = (await status()).recordedTicks; page = t.page = await t.open('replay'); await S.sleep(2500);
    t.check('S-browser-closed', 'Browser closed for a minute while recording', 'goes on; the reopened page shows Recording', { before: n, after: n2, page: (await body()).match(/Status: \w+/)?.[0] }, n2 - n > 150 && /Status: Recording/.test(await body()), await t.shot('reopened'));
});
let stoppedAt = 0;
await part('stop', async () => {
    await t.until(t.at('10:24:20')); await btn('■ Stop recording').click(); stoppedAt = t.now(); await S.sleep(2500); const size = fs.statSync(`${TICKS}/${file}`).size; const msg = (await body()).match(/Recording saved[^\n]*/)?.[0]; const f = await t.shot('stopped'); await S.sleep(20_000);
    const rows = lines(file); const ticks = rows.filter((x) => x.type === 'TICK'); const sent = { [CE]: t.sent(CE), [PE]: t.sent(PE) };
    const wrong = {}; for (const k of [CE, PE]) { const own = ticks.filter((x) => x.sym === k).map((x) => x.ltp); const want = sent[k].filter((x) => x.at > startedAt + 400 && x.at < stoppedAt - 400).map((x) => x.p); const from = own.findIndex((_, i) => want.slice(0, 40).every((p, j) => own[i + j] === p)); wrong[k] = { sent: want.length, saved: own.length, different: from < 0 ? 'no match' : want.filter((p, i) => own[from + i] !== p).length }; }
    t.check('S-stop', 'Stop button', 'stops at once, nothing is written afterwards', { msg, last: hms(ticks.at(-1).rt), pressed: hms(stoppedAt), grewAfterStop: fs.statSync(`${TICKS}/${file}`).size - size, recording: (await status()).recording, files: files() }, !!msg && ticks.at(-1).rt <= stoppedAt + 700 && fs.statSync(`${TICKS}/${file}`).size === size && files().length === 1, f);
    t.check('S-file', 'What is in the file', 'every price sent for the CE and the PE between Start and Stop, nothing else: no trade, no other contract', { kinds: [...new Set(rows.map((x) => x.type))], contracts: [...new Set(ticks.map((x) => x.sym))], first: hms(ticks[0].rt), prices: wrong, tradesInTheAppMeanwhile: (await t.algo2()).tradeLog.length + (await t.algo1()).tradeLog.length }, rows.every((x) => ['META', 'TICK', 'GAP'].includes(x.type)) && ticks.every((x) => x.sym === CE || x.sym === PE) && ticks[0].rt >= startedAt && Object.values(wrong).every((x) => x.different === 0) && (await t.algo2()).tradeLog.length > 0, 'session.log');
});
// ------------------------------------------------ playing it, and both algos on it
const TEXT = { ALGO_EXIT_TRIGGER: 'Exit rule', INITIAL_STOP: 'Initial stop', PROFIT_TARGET_HIT: 'Profit target', CTC_COST_EXIT: 'Cost-to-cost', SQUARE_OFF_TIME: 'Square-off time', SL_HIT: 'Stop loss' };
const load = async () => { await btn(/^(Load & Replay|Loaded)$/).first().click(); await S.sleep(1500); await idle(); };
const idle = () => t.wait(async () => { const b = await body(); return /Tested with the/.test(b) && !b.includes('Running your algos'); }, 120_000, 400);
await part('play', async () => {
    await load(); const sentBars = (sym) => { const m = new Map(); for (const l of lines(file).filter((x) => x.type === 'TICK' && x.sym === sym)) { const k = Math.floor(l.et / 60_000) * 60; const b = m.get(k); if (!b) m.set(k, { time: k, open: l.ltp, high: l.ltp, low: l.ltp, close: l.ltp }); else { b.high = Math.max(b.high, l.ltp); b.low = Math.min(b.low, l.ltp); b.close = l.ltp; } } return m; };
    const want = { [CE]: sentBars(CE), [PE]: sentBars(PE) }; const api = await t.get(`/api/recorder/file/ticks/${file}`); const bad = api.legs.flatMap((l) => l.candles.filter((c) => { const b = want[l.symbol].get(c.time); return !b || ['open', 'high', 'low', 'close'].some((k) => !near(b[k], c[k], 0.001)); }));
    const total = num((await body()).match(/Bar \d+ \/ (\d+)/)?.[1]); await btn('⏮ Reset').click(); const steps = [];
    for (let i = 0; i < total; i += 1) { await S.sleep(200); const b = await body(); const time = b.match(/Bar \d+ \/ \d+\s+(\S+) IST/)?.[1]; const at = [...want[CE].values()][i]; const shown = {}; for (const k of [CE, PE]) shown[k] = num((await page.locator(`[data-leg="${k}"]`).innerText()).match(/Close ₹([\d.]+)/)?.[1]); if (time !== hms(at.time * 1000) || [CE, PE].some((k) => !near(shown[k], want[k].get(at.time).close, 0.006))) steps.push({ bar: i + 1, time, shown }); if (i < total - 1) await btn('+1 ▶').click(); }
    const box = {}; for (const k of [CE, PE]) box[k] = await page.locator(`[data-leg="${k}"]`).boundingBox();
    t.check('S-play', 'The recording played bar by bar', 'CE and PE side by side, both at the same minute, each with its own right price at every bar', { bars: total, wrongCandles: bad.length, wrongOnScreen: steps.length, first: steps[0], sideBySide: near(box[CE].y, box[PE].y, 3) && box[PE].x > box[CE].x + 200, chartsPerSide: [await page.locator(`[data-leg="${CE}"] [data-chart], [data-leg="${CE}"] canvas`).count() > 0] }, api.legs.length === 2 && total === want[CE].size && !bad.length && !steps.length && near(box[CE].y, box[PE].y, 3) && box[PE].x > box[CE].x + 200, await t.shot('play'));
});
const table = async () => page.evaluate(() => { const h = [...document.querySelectorAll('table')].find((x) => x.innerText.includes('Buy (IST)')); return h ? [...h.querySelectorAll('tbody tr')].map((r) => [...r.querySelectorAll('td')].map((c) => c.innerText.trim())).reverse() : []; });
const secs = (x) => { const [h, m, q] = x.split(':').map(Number); return h * 3600 + m * 60 + q; };
for (const algo of [1, 2]) await part(`algo ${algo}`, async () => {
    const sel = page.locator('label', { hasText: algo === 1 ? 'Algo 1 (markers' : 'Algo 2 – HA Hold (on' }).locator('..').locator('select'); const name = (await sel.locator('option').allInnerTexts()).find((x) => x.startsWith('Saved')); await sel.selectOption({ label: name }); await S.sleep(800); await idle(); await btn('End ⏭').click(); await btn(algo === 1 ? /^Algo 1 trades/ : /^Algo 2 – HA Hold trades/).click(); await S.sleep(800);
    const rows = await table(); const log = (algo === 1 ? await t.algo1() : await t.algo2()).tradeLog; const res = {};
    for (const [side, sym] of [['CE', CE], ['PE', PE]]) { const own = log.filter((x) => x.symbol === sym); const live = own.filter((x) => x.side === 'BUY').map((b) => ({ b, e: own.find((x) => x.side === 'SELL' && x.tradeId === b.tradeId) })); const mine = rows.filter((r) => r[0] === side).map((r) => r.slice(1)); const diff = live.filter(({ b, e }, i) => { const r = mine[i]; return !r || Math.abs(secs(r[0]) - secs(hms(b.fillAt))) > 1.5 || Math.abs(secs(r[1]) - secs(hms(e.fillAt))) > 1.5 || !near(num(r[2]), b.fillPrice, 0.006) || !near(num(r[3]), e.fillPrice, 0.006) || num(r[4]) !== b.quantity || !near(num(r[7]), e.netPnl, 0.02) || r[8] !== (TEXT[e.exitReason] || e.exitReason); }); res[side] = { live: live.length, replay: mine.length, different: diff.length, example: diff[0] && [hms(diff[0].b.fillAt), diff[0].b.fillPrice, diff[0].e?.fillPrice, mine[live.indexOf(diff[0])]] }; }
    t.check(`S-algo${algo}`, `Algo ${algo} on the recording against its live trades of the same time`, 'the same trades on CE and PE: times, prices, quantity, net P&L, reason', res, Object.values(res).every((x) => x.live > 0 && x.live === x.replay && !x.different), await t.shot(`algo${algo}`));
});
// ------------------------------------------------ second recording: restart of the app, delete
await part('restart', async () => {
    await page.keyboard.press('Home'); await btn('● Start recording').click(); await S.sleep(8000); const a = await status(); await t.restartBackend(15_000); await S.sleep(12_000); const b = await status(); const g = lines(b.file || a.file).filter((x) => x.type === 'GAP');
    t.check('S-restart', 'App stopped for 15 s while recording', 'the same recording goes on by itself; the missing time is marked as a gap', { before: a.file, after: b.file, recording: b.recording, prices: [a.recordedTicks, b.recordedTicks], gaps: g.map((x) => [x.sym, x.reason, Math.round(x.durationMs / 1000)]) }, b.recording && b.file === a.file && b.recordedTicks > a.recordedTicks && [CE, PE].every((k) => g.some((x) => x.sym === k && x.reason === 'APP_RESTART' && x.durationMs > 14_000)), await t.shot('restart'));
    const del = (f) => page.locator('div.flex', { hasText: 'IST' }).filter({ has: btn('✕') }).filter({ hasText: f }).last().getByRole('button', { name: '✕' }).click(); const time = `${b.file.slice(17, 19)}:${b.file.slice(19, 21)}:${b.file.slice(21, 23)}`;
    await page.reload(); await S.sleep(3000); await del(time); await S.sleep(1500); const refused = (await body()).includes('still running'); await btn('■ Stop recording').click(); await S.sleep(2500); const dialogs = page.dialogs.length; const had = files().length; await del(time); await S.sleep(2000);
    t.check('S-delete', '✕ on a recording', 'refused while it runs; afterwards asks, then only that file is gone', { refused, asked: page.dialogs.length > dialogs, had, now: files() }, refused && page.dialogs.length > dialogs && had === 2 && String(files()) === file, await t.shot('delete'));
});
t.check('S-log', 'Errors of the app during the test', 'none', (fs.readFileSync(`${s.logs}/backend.log`, 'utf8').match(/[^\n]*(TickRecorder|Replay test failed|unhandled)[^\n]*/gi) || []).slice(0, 3), !/TickRecorder|Replay test failed|unhandled/i.test(fs.readFileSync(`${s.logs}/backend.log`, 'utf8')), 'session.log');
await t.finish();
