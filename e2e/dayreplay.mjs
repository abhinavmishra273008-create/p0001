// The evening of a trading day: the app starts at 20:30 with a recording of the whole day of a CE and a PE in one file (their prices were
// saved by the app in the six-hour test of Round 1), and one older file of the CE alone. Both algos, the player and the quick test.
//   node dayreplay.mjs   (~4 min)
import fs from 'node:fs';
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const OLD = 'C:/Users/pp/p001-e2e-run/soak/app/backend/.data/ticks', CE = 'NIFTY29DEC2625750CE', PE = 'NIFTY29DEC2625850PE', DAY = 'Algo2-2026-12-24-091500.jsonl';
const old = (k) => fs.readFileSync(`${OLD}/${k}-2026-12-24.jsonl`, 'utf8').trim().split('\n');
const t = await boot({ name: process.env.RUN || 'func3', api: 18083, web: 15176, fake: 19083, start: '20:30:00', title: 'dayreplay', hash: 'automation',
    beforeBackend: async (x) => { fs.mkdirSync(`${x.s.app}/backend/.data/ticks`, { recursive: true }); const d = `${x.s.app}/backend/.data/ticks`; fs.copyFileSync(`${OLD}/${CE}-2026-12-24.jsonl`, `${d}/${CE}-2026-12-24.jsonl`);
        const rows = [CE, PE].flatMap(old).filter((l) => !/^{"type":"(TRADE|EXIT)"/.test(l)).map((l) => [+l.match(/"rt":(\d+)/)[1], l]).sort((a, b) => a[0] - b[0]).map((x2) => x2[1]); fs.writeFileSync(`${d}/${DAY}`, `${JSON.stringify({ type: 'META', startedAt: 0, contracts: [{ symbol: CE }, { symbol: PE }] })}\n${rows.join('\n')}\n`); } });
const { page, s } = t;
const btn = (name) => page.getByRole('button', { name, exact: typeof name === 'string' });
const body = () => page.locator('body').innerText();
const part = async (id, fn) => { if (process.env.ONLY && !new RegExp(process.env.ONLY).test(id)) return; try { await fn(); } catch (e) { t.log(`SCRIPT ERROR in ${id}: ${e.message.slice(0, 300)}`); await t.shot(`error-${id.replace(/\W+/g, '-')}`); } };
const near = (a, b, d) => Math.abs(a - b) <= d;
const num = (x) => Number(String(x ?? '').replace(/[^\d.-]/g, ''));
const hms = (ms) => t.ist(ms).slice(0, 8);
const secs = (x) => { const [h, m, q] = x.split(':').map(Number); return h * 3600 + m * 60 + q; };
const row = (text) => page.locator('div.flex', { hasText: text }).filter({ hasText: '2026-12-24' }).filter({ has: page.getByRole('button', { name: /^(Load & Replay|Loaded)$/ }) }).last();
const leg = (sym) => page.locator(`[data-leg="${sym}"]`);
const table = async () => page.evaluate(() => { const h = [...document.querySelectorAll('table')].find((x) => x.innerText.includes('Buy (IST)')); return h ? [...h.querySelectorAll('tbody tr')].map((r) => [...r.querySelectorAll('td')].map((c) => c.innerText.trim())).reverse() : []; });

// own rules, saved on the two algo pages in the evening
const all = { start: '09:20', stop: '15:00', square: '15:15', max: 40 };
await S.go(page, 'automation'); const option = { type: 'BOTH', expiry: '29DEC2026', mode: 'EXACT_STRIKE', strike: 25750 };
t.log('Algo 1 rule', await U.algo1Rule(page, { ...all, option, entry: { mode: 'CANDLE_GREEN_TICK' }, exit: { mode: 'CANDLE_RED_TICK_START' } }));
await S.go(page, 'ha-hold'); t.log('Algo 2 rule', await U.algo2Rule(page, { ...all, option, delaySec: 20, stopPts: 4, target: 6, c2c: [2, 0] }));
await S.go(page, 'replay'); await S.sleep(2000);
await part('evening', async () => { const b = await body(); const r = await t.get('/api/recorder/status');
    t.check('D-evening', 'Replay Lab at 20:30', 'nothing is recorded; the recordings are listed', { recording: r.recording, status: r.displayStatus, files: r.files.map((f) => f.name), other: /Manual Recording|Snapshot|Symbol to record/.test(b) }, !r.recording && r.displayStatus === 'Stopped' && r.files.length === 2 && !/Manual Recording|Snapshot|Symbol to record/.test(b), await t.shot('evening')); });
const idle = async () => { await S.sleep(800); await t.wait(async () => { const b = await body(); return /Tested with the/.test(b) && !b.includes('Running your algos'); }, 320_000, 400); };
await part('day', async () => {
    const began = Date.now(); await row(`${CE} + ${PE}`).getByRole('button', { name: /^(Load & Replay|Loaded)$/ }).click(); await leg(PE).waitFor({ timeout: 60_000 }); const chartSec = +((Date.now() - began) / 1000).toFixed(1); await idle();
    const picked = []; for (const label of ['Algo 1 (markers', 'Algo 2 – HA Hold (on']) { const sel = page.locator('label', { hasText: label }).locator('..').locator('select'); const o = (await sel.locator('option').allInnerTexts()).find((x) => x.startsWith('Saved')); picked.push(o); await sel.selectOption({ label: o }); await idle(); }
    const a = Date.now(); await btn('▶ Test my algos on this recording').click(); await idle(); const testSec = Math.round((Date.now() - a) / 1000); await btn('End ⏭').click(); await S.sleep(1000);
    const api = await t.get(`/api/recorder/file/ticks/${DAY}`);
    for (const [side, sym] of [['CE', CE], ['PE', PE]]) {
        const lines = old(sym).filter((l) => l.startsWith('{"type":"TICK"')).map((l) => JSON.parse(l)); const bars = new Map(); for (const k of lines) { const m = Math.floor(Number(k.et) / 60_000) * 60; const b = bars.get(m); if (!b) bars.set(m, { o: k.ltp, h: k.ltp, l: k.ltp, c: k.ltp }); else { b.h = Math.max(b.h, k.ltp); b.l = Math.min(b.l, k.ltp); b.c = k.ltp; } bars.get(m).v = k.v; }
        const { candles } = api.legs.find((l) => l.symbol === sym); const wrong = candles.filter((c) => { const b = bars.get(c.time); return !b || !near(c.open, b.o, 0.001) || !near(c.high, b.h, 0.001) || !near(c.low, b.l, 0.001) || !near(c.close, b.c, 0.001); }).length; const vol = [...bars.values()].map((b, i, a) => (i ? b.v - a[i - 1].v : 0)); const wrongVolume = candles.filter((c, i) => i && c.volume !== vol[i]).length; const bar = (await body()).match(/Bar (\d+) \/ (\d+)/);
        t.check(`D-chart ${side}`, `The whole recorded day of the ${side} as a chart`, 'every minute of the file, right prices', { from: hms(candles[0].time * 1000), to: hms(candles.at(-1).time * 1000), minutes: candles.length, minutesInFile: bars.size, ticks: lines.length, wrong, wrongVolume, onScreen: bar?.[0], charts: await leg(sym).locator('canvas').count(), openedInSec: chartSec }, candles.length === bars.size && !wrong && !wrongVolume && num(bar?.[2]) >= bars.size, await t.shot(`chart-${side}`));
        for (const [algo, tab] of [[1, /^Algo 1 trades/], [2, /^Algo 2 – HA Hold trades/]]) {
            await btn(tab).click(); await S.sleep(800); const rows = (await table()).filter((r) => r[0] === side).map((r) => r.slice(1));
            // every fill must be a price of the recording at that time: buy at the ask, sell at the bid
            const real = (at, price, k) => lines.some((x) => Math.abs(secs(hms(Number(x.rt))) - secs(at)) <= 1 && near(Number(x[k]), price, 0.006));
            const bad = rows.filter((r) => !real(r[0], num(r[2]), 'ask') || (r[1] !== 'open' && !real(r[1], num(r[3]), 'bid')));
            const outside = rows.filter((r) => secs(r[0]) < secs('09:20:00') || secs(r[0]) >= secs('15:00:00')), over = rows.filter((r, i) => i && secs(r[0]) < secs(rows[i - 1][1]));
            t.check(`D-algo${algo} ${side}`, `The saved Algo ${algo} CE + PE rule on the ${side} of the whole day, in the evening`, 'trades within the times of the rule, at most 40, one after the other, at prices of the recording', { rule: picked[algo - 1], trades: rows.length, first: rows[0]?.slice(0, 5), last: rows.at(-1)?.slice(0, 5), reasons: [...new Set(rows.map((r) => r[8]))], pricesNotInTheFile: bad.length, outsideTheTimes: outside.length, overlapping: over.length, bothAlgosTookSec: testSec }, rows.length > 0 && rows.length <= 40 && !bad.length && !outside.length && !over.length, await t.shot(`algo${algo}-${side}`));
        }
    }
});
await part('live untouched', async () => { const x = await t.get('/api/account/snapshot'); const o = (await t.algo1()).tradeLog.length + (await t.algo2()).tradeLog.length;
    t.check('D-separate', 'Paper account after the tests on the recording', 'unchanged: no trade, no position', { positions: x.positions?.data?.length || 0, algoTrades: o }, !(x.positions?.data?.length) && o === 0, 'dayreplay.log'); });
await part('old file', async () => {
    await row(CE).filter({ hasNotText: '+' }).getByRole('button', { name: /^(Load & Replay|Loaded)$/ }).click(); await S.sleep(1500); await idle(); const legs = await page.locator('[data-leg]').evaluateAll((x) => x.map((e) => e.dataset.leg)); const b = await body();
    t.check('D-old-file', 'A recording from before, of one contract', 'still plays, with one contract, and both algos run on it', { legs, tabs: b.match(/Algo [12][^\n]*trades \(\d+\)/g) }, String(legs) === CE && /Tested with the/.test(b), await t.shot('old-file'));
});
const cursor = async () => num((await body()).match(/Bar (\d+) \/ \d+/)?.[1]);
await part('player', async () => {
    const total = num((await body()).match(/Bar \d+ \/ (\d+)/)?.[1]); const got = {};
    await btn('End ⏭').click(); await S.sleep(500); got.end = await cursor() === total; await btn('◀ -1').click(); await btn('◀ -1').click(); await S.sleep(300); got.minus = await cursor() === total - 2; await btn('+1 ▶').click(); await S.sleep(300); got.plus = await cursor() === total - 1; await btn('⏮ Reset').click(); await S.sleep(300); got.reset = await cursor() === 1;
    const speeds = {};
    for (const [label, perSec, sec] of [['1x', 1, 5], ['2x', 2, 4], ['5x', 5, 3], ['10x', 10, 2.5], ['50x', 50, 1.6]]) { await btn('⏮ Reset').click(); await btn(label).click(); await S.sleep(200); const a = Date.now(); await btn('▶ Play').click(); await S.sleep(sec * 1000); await btn('⏸ Pause').click(); const el = (Date.now() - a) / 1000; await S.sleep(400); const c = await cursor(); await S.sleep(700); const c2 = await cursor(); speeds[label] = { barsPerSecond: +((c - 1) / el).toFixed(1), expected: perSec, pausedStays: c === c2 }; }
    await page.locator('input[type=range]').fill('150'); await S.sleep(500); got.scrubber = await cursor() === 150;
    const f = (await t.get(`/api/recorder/file/ticks/${CE}-2026-12-24.jsonl`)).legs[0].candles; const line = (await body()).match(/Bar 150 \/ \d+\s+(\S+) IST[\s\S]*?Close ₹([\d.]+)/); got.bar150 = !!line && line[1] === hms(f[149].time * 1000) && near(+line[2], f[149].close, 0.006);
    t.check('W-player', 'End, −1, +1, Reset, Play, Pause, 1x 2x 5x 10x 50x, timeline slider', 'cursor moves as labelled; speeds 1, 2, 5, 10, 50 bars a second; time and close of the bar right', { total, ...got, speeds }, Object.values(got).every(Boolean) && Object.entries(speeds).every(([k, v]) => v.pausedStays && v.barsPerSecond >= v.expected * (k === '50x' ? 0.4 : 0.7) && v.barsPerSecond <= v.expected * 1.25), await t.shot('player'));
});
await part('quick test', async () => {
    await btn('End ⏭').click(); await btn('Quick custom test').click(); await S.sleep(800); const bars = (await t.get(`/api/recorder/file/ticks/${CE}-2026-12-24.jsonl`)).legs[0].candles;
    // the same rules written again: buy at the close of a green candle; then stop, target, or red close
    const ref = (type, sl, tg, red, qty) => { let h = null; const sig = bars.map((b) => { if (type === 'candle') return b; const c = (b.open + b.high + b.low + b.close) / 4, o = h ? (h.o + h.c) / 2 : (b.open + b.close) / 2; h = { o, c }; return { open: o, close: c }; }); let p = null, net = 0, n = 0, wins = 0; bars.forEach((b, i) => { if (!p) { if (sig[i].close > sig[i].open) p = b.close; return; } let x = null; if (sl > 0 && b.low <= p - sl) x = p - sl; else if (tg > 0 && b.high >= p + tg) x = p + tg; else if (red && sig[i].close < sig[i].open) x = b.close; if (x != null) { const g = (x - p) * qty; net += g; n += 1; if (g > 0.004) wins += 1; p = null; } }); return { net: +net.toFixed(2), n, win: n ? +((wins / n) * 100).toFixed(1) : 0 }; };
    const read = async () => { await S.sleep(500); const m = (await body()).match(/Net P&L\s*₹(-?[\d.,]+)\s*Trades \/ Win Rate\s*(\d+) \(([\d.]+)%\)/i); return m && { net: num(m[1]), n: +m[2], win: +m[3] }; };
    const f = (l, tag = 'input') => S.field(page, l, tag); const out = {};
    const same = (a, b) => a && near(a.net, b.net, 0.6) && a.n === b.n && near(a.win, b.win, 0.11);
    const cmp = async (name, r) => { const a = await read(); out[name] = same(a, r) ? 'ok' : { screen: a, expected: r }; };
    await cmp('defaults (75, SL 10, red exit)', ref('candle', 10, 0, true, 75)); await f('Quantity').fill('65'); await f('Stop Loss (pts').fill('2'); await cmp('quantity 65, stop 2', ref('candle', 2, 0, true, 65)); await f('Target (pts').fill('3'); await cmp('target 3', ref('candle', 2, 3, true, 65)); await f('Exit on Red Candle').uncheck(); await cmp('no red exit', ref('candle', 2, 3, false, 65)); await f('Signal Chart', 'select').selectOption('heikin'); await cmp('Heikin-Ashi signal', ref('heikin', 2, 3, false, 65)); await f('Show Markers').uncheck(); await f('Show Markers').check();
    t.check('W-quick-test', 'Quick custom test: Signal Chart, Quantity, Stop Loss, Target, Exit on Red Candle, Show Markers', 'net P&L, trades and win % as worked out separately from the same candles', out, Object.values(out).every((x) => x === 'ok'), await t.shot('quick-test'));
});

await part('filters', async () => {
    const c = async () => (await body()).match(/Saved Recordings \((\d+) \/ (\d+)\)/)?.slice(1, 3).map(Number); const pick = (what, v) => page.locator(`select[title="Filter recordings by ${what}"]`).selectOption(v); const got = {};
    await btn('Refresh').last().click(); await S.sleep(1200); got.all = await c(); await pick('contract', PE); await S.sleep(400); got.pe = await c(); await pick('contract', CE); await S.sleep(400); got.ce = await c(); await pick('date', '2026-12-24'); await S.sleep(400); got.ceAndDate = await c(); await pick('contract', ''); await pick('date', ''); await S.sleep(400); got.back = await c();
    t.check('W-filters', 'Saved Recordings: Refresh, date filter, contract filter', 'the PE is in one recording, the CE in both', got, String(Object.values(got).map((x) => x?.[0])) === '2,1,2,2,2', await t.shot('filters'));
});
await part('test panel', async () => {
    const got = {}; await row(`${CE} + ${PE}`).getByRole('button', { name: /^(Load & Replay|Loaded)$/ }).click(); await leg(PE).waitFor(); await idle(); await btn('End ⏭').click();
    const c1 = page.locator('label', { hasText: 'Algo 1 (markers' }).locator('input'), c2 = page.locator('label', { hasText: 'Algo 2 – HA Hold (on' }).locator('input'); const test = async () => { await btn('▶ Test my algos on this recording').click(); await S.sleep(500); await t.wait(async () => !(await body()).includes('Running your algos'), 120_000, 400); };
    await c2.uncheck(); await S.sleep(400); got.staleNote = (await body()).includes('Selection changed: run again.'); await test(); await btn(/^Algo 2 – HA Hold trades/).click(); await S.sleep(300); got.algo2Off = (await body()).includes('Tick Algo 2 and run the test');
    await c1.uncheck(); await test(); got.noneTicked = (await body()).includes('Tick Algo 1 and/or Algo 2'); await c1.check(); await c2.check(); await test(); await btn(/^Algo 1 trades/).click(); await S.sleep(300);
    const ev = page.locator('details', { hasText: 'Engine events' }).first(); await ev.locator('summary').click(); await S.sleep(300); got.engineEvents = await ev.locator('tbody tr').count() > 0; const haLines = async () => ((await body()).match(/\d\d:\d\d:\d\d HA /g) || []).length; // the two Algo 2 charts always show one
    await btn('Raw HA').click(); await S.sleep(700); got.rawHA = await haLines() === 4; await btn('Candles').click(); await S.sleep(500); got.candles = await haLines() === 2; const mk = page.locator('label', { hasText: 'A2 Markers' }).locator('input'); await mk.uncheck(); await S.sleep(300); await mk.check(); got.markers = await mk.isChecked();
    t.check('W-test-panel', 'Algo tick boxes, Test button, Engine events, Raw HA / Candles, A2 Markers', 'each does what it says', got, Object.values(got).every(Boolean), await t.shot('test-panel'));
});
await t.finish();
