// C5 on the real 6-hour recording: opens the recorded files in the Replay Lab and compares every candle, the trades
// written into the files and the replayed rule with what the fake exchange sent and what the app traded that day.
//   node soakreplay.mjs   (~5 min; after soak.mjs has finished)
import fs from 'node:fs';
import readline from 'node:readline';
import { boot, S } from './flow.mjs';
import * as R from './ref.mjs';

const SOAK = 'C:/Users/pp/p001-e2e-run/soak', OLD = `${SOAK}/logs`, NEW = `${SOAK}/logs-replay`;
fs.mkdirSync(NEW, { recursive: true });
const TICKS = `${SOAK}/app/backend/.data/ticks`;
// every trade of the day, from the states saved during the run
const day = { 1: new Map(), 2: new Map() };
for (const f of fs.readdirSync(OLD).filter((x) => /^state-/.test(x))) { const j = JSON.parse(fs.readFileSync(`${OLD}/${f}`, 'utf8')); for (const a of [1, 2]) for (const r of j[`algo${a}`]?.tradeLog || []) day[a].set(`${r.tradeId}|${r.side}`, r); }
const busiest = (a, type) => { const n = {}; for (const r of day[a].values()) if (r.symbol.endsWith(type)) n[r.symbol] = (n[r.symbol] || 0) + 1; return Object.entries(n).sort((x, y) => y[1] - x[1])[0]?.[0]; };
const picks = [['Algo 1 CE', busiest(1, 'CE')], ['Algo 1 PE', busiest(1, 'PE')], ['Algo 2 CE', busiest(2, 'CE')], ['Algo 2 PE', busiest(2, 'PE')]].filter((x, i, all) => x[1] && all.findIndex((y) => y[1] === x[1]) === i);
const t = await boot({ name: 'soak', api: 18080, web: 15173, fake: 19080, start: '15:47', title: 'soakreplay', hash: 'replay', logs: NEW });
const { page } = t; await S.admin(t.s, 'auto', { on: false }).catch(() => {});
t.log('files to check', { picks, tradesOfTheDay: { algo1: day[1].size, algo2: day[2].size } });
const sent = new Map(picks.map(([, sym]) => [t.key(sym), []]));
for await (const l of readline.createInterface({ input: fs.createReadStream(`${OLD}/sent.csv`) })) { const a = l.split(','); if (sent.has(a[0]) && a[5]) sent.get(a[0]).push({ p: +a[2], et: +a[3], at: +a[4], vol: +a[5] }); }
const btn = (name) => page.getByRole('button', { name, exact: typeof name === 'string' });
const body = () => page.locator('body').innerText();
const near = (a, b, d) => Math.abs(a - b) <= d, num = (x) => Number(String(x ?? '').replace(/[^\d.-]/g, ''));
const hms = (ms) => t.ist(ms).slice(0, 8);
const row = (sym) => page.locator('div.flex', { hasText: sym }).filter({ hasText: 'Live Ticks' }).filter({ has: page.getByRole('button', { name: /^(Load & Replay|Loaded)$/ }) }).last();
await S.sleep(2500);
for (const [what, sym] of picks) try {
    const algo = what.startsWith('Algo 1') ? 1 : 2, ticks = sent.get(t.key(sym)).filter((k) => k.at >= t.at('09:15') && k.at < t.at('15:31'));
    const bars = new Map(); for (const k of ticks) { const m = Math.floor(k.et / 60_000) * 60; const b = bars.get(m); if (!b) bars.set(m, { time: m, open: k.p, high: k.p, low: k.p, close: k.p }); else { b.high = Math.max(b.high, k.p); b.low = Math.min(b.low, k.p); b.close = k.p; } }
    const want = [...bars.values()]; const began = Date.now();
    await row(sym).getByRole('button', { name: /^(Load & Replay|Loaded)$/ }).click();
    const shown = await t.wait(async () => /Bar \d+ \/ \d+/.test(await body()), 60_000, 300); const loadMs = Date.now() - began;
    const api = await t.get(`/api/recorder/file/ticks/${sym}-2026-12-24.jsonl`); const got = new Map(api.candles.map((c) => [c.time, c]));
    const bad = want.filter((b) => { const c = got.get(b.time); return !c || !['open', 'high', 'low', 'close'].every((k) => near(c[k], b[k], 0.001)); }), extra = api.candles.filter((c) => !bars.has(c.time));
    const steps = []; const n = api.candles.length; const look = [...new Set([1, 2, n - 1, n, ...Array.from({ length: 24 }, (_, i) => Math.round(1 + ((n - 1) * i) / 23))])];
    for (const i of look) { await page.locator('input[type=range]').fill(String(i)); await S.sleep(220); const m = (await body()).match(/Bar (\d+) \/ (\d+)\s+(\S+) IST\s+Close ₹([\d.]+)/), w = api.candles[i - 1] && bars.get(api.candles[i - 1].time); if (!m || !w || +m[1] !== i || m[3] !== hms(w.time * 1000) || !near(+m[4], w.close, 0.006)) steps.push({ bar: i, screen: m?.slice(1), sent: w && [hms(w.time * 1000), w.close] }); }
    const miss = []; const all = [...bars.keys()].sort((a, b) => a - b); for (let i = 1; i < all.length; i += 1) if (all[i] - all[i - 1] > 60) miss.push(`${hms(all[i - 1] * 1000 + 60_000)}-${hms(all[i] * 1000)}`);
    t.check(`C5-day-prices ${sym}`, `6-hour file loaded in the Replay Lab (${what})`, 'every candle as sent: times and prices', { sentMinutes: want.length, candles: n, wrong: bad.length, extra: extra.length, firstWrong: bad[0] && { at: hms(bad[0].time * 1000), sent: bad[0], shown: got.get(bad[0].time) }, checkedOnScreen: look.length, wrongOnScreen: steps.length, firstStep: steps[0], minutesWithoutTicks: miss, ticksInFile: api.ticksCount, ticksSent: ticks.length, loadedInMs: shown ? loadMs : null }, !bad.length && !extra.length && !steps.length && api.ticksCount === ticks.length, await t.shot(`day-${sym}`));
    // trades written into the file while recording
    const live = [...day[1].values(), ...day[2].values()].filter((x) => x.symbol === sym).sort((a, b) => a.fillAt - b.fillAt); const inFile = (api.recordedTrades || []).slice().sort((a, b) => a.rt - b.rt);
    const lost = live.filter((x) => !inFile.some((r) => r.side === x.side && near(Number(r.fillPrice), x.fillPrice, 0.006) && Math.abs(r.rt - x.fillAt) < 3000));
    const d = page.locator('details', { hasText: 'Recorded Live Trades' }); let onScreen = 0; if (await d.count()) { await d.locator('summary').click(); await S.sleep(300); onScreen = await d.locator('tbody tr').count(); }
    t.check(`C5-day-trades-in-file ${sym}`, 'Trades written into the file', 'every live fill of the contract, same price and time', { liveFills: live.length, inFile: inFile.length, onScreen, missing: lost.length, first: lost[0] && [hms(lost[0].fillAt), lost[0].side, lost[0].fillPrice] }, live.length > 0 && !lost.length && inFile.length === live.length && onScreen === live.length, await t.shot(`day-trades-${sym}`));
    const g = (await body()).match(/Logged (\d+) feed gap/); t.check(`C5-day-gaps ${sym}`, 'Gaps of the day shown with the file', 'both: feed drop 11:40 to 11:42 and backend restart 12:30', { shown: g ? +g[1] : 0, list: (api.gaps || []).map((x) => `${x.reason || x.type} ${x.fromMs ? hms(x.fromMs) : ''}-${x.toMs ? hms(x.toMs) : ''}`) }, (api.gaps || []).some((x) => x.fromMs > t.at('11:39') && x.fromMs < t.at('11:43')) && (api.gaps || []).some((x) => x.fromMs > t.at('12:29') && x.fromMs < t.at('12:32')), `soak/logs-replay/soakreplay-day-${sym}.png`);
    // the saved rule replayed on the whole day, against a separate simulation of the same rule (fixed contract)
    if (algo === 1) {
        await t.wait(async () => !(await body()).includes('Running your algos'), 320_000, 1000);
        const sel = page.locator('label', { hasText: 'Algo 1 (markers' }).locator('..').locator('select'); const name = (await sel.locator('option').allInnerTexts()).find((x) => x.includes('Saved:')); const a0 = Date.now(); if (name) await sel.selectOption({ label: name }); await S.sleep(1200); await t.wait(async () => !(await body()).includes('Running your algos'), 320_000, 1000); const tookSec = Math.round((Date.now() - a0) / 1000); await S.sleep(600);
        await btn('End ⏭').click(); await btn(/^Algo 1 trades/).click(); await S.sleep(800);
        const rows = await page.evaluate(() => { const h = [...document.querySelectorAll('table')].find((x) => x.innerText.includes('Buy (IST)')); return h ? [...h.querySelectorAll('tbody tr')].map((r) => [...r.querySelectorAll('td')].map((c) => c.innerText.trim())).reverse() : []; });
        const ref = R.simulate({ rule: { entry: { mode: 'CANDLE_GREEN_CLOSE' }, exit: { mode: 'CANDLE_RED_CLOSE' }, chart: 'candle', buffer: 0, max: 40 }, ticks, hist: [], startMs: t.at('09:20'), stopMs: t.at('15:00'), endMs: t.at('15:15') });
        const secs = (x) => { const [h, m, q] = x.split(':').map(Number); return h * 3600 + m * 60 + q; }; const off = []; ref.forEach((w, i) => { const r = rows[i]; if (!r || Math.abs(secs(r[0]) - secs(hms(w.entryBar + 60_000))) > 2 || (w.exitBar && Math.abs(secs(r[1]) - secs(hms(w.exitBar + 60_000))) > 2)) off.push([i + 1, r?.slice(0, 2), [hms(w.entryBar + 60_000), w.exitBar && hms(w.exitBar + 60_000)]]); });
        t.check(`C5-day-rule ${sym}`, 'The saved Algo 1 rule (green close in, red close out, 09:20 to 15:00, max 40) replayed on the whole day', 'same trades as a separate simulation of the ticks that were sent', { rule: name, trades: rows.length, expected: ref.length, different: off.length, first: off.slice(0, 3), tookSec, note: (await body()).match(/Replay (took|failed|stopped)[^\n]*/)?.[0] }, rows.length === ref.length && !off.length, await t.shot(`day-rule-${sym}`));
    }
} catch (e) { t.log(`SCRIPT ERROR in ${sym}: ${e.message.slice(0, 300)}`); await t.shot(`error-${sym}`); }
await t.finish();
