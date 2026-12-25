// Chart toolbar (9 timeframes, 12 chart types, 16 indicators with settings) and the Option Chain screen.
// Values on screen are compared with ref.mjs, computed from the ticks and candles that were sent.  node controls2.mjs (~8 min)
import fs from 'node:fs';
import { boot, S } from './flow.mjs';
import * as R from './ref.mjs';

const C = 'NIFTY12JAN2725700CE';
let seed = 7; const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
const r05 = (x) => Math.round(x * 20) / 20;
let px = 120; const day = (n) => Array.from({ length: n }, () => { const o = px, c = Math.max(20, r05(o + (rnd() - 0.5) * 4)); const h = r05(Math.max(o, c) + rnd() * 1.5), l = r05(Math.min(o, c) - rnd() * 1.5); px = c; return [o, h, l, c, 65 * Math.round(8 + rnd() * 40)]; });
const segs = [{ t0: Date.parse('2026-12-23T09:15:00+05:30'), bars: day(375) }, { t0: Date.parse('2026-12-24T09:15:00+05:30'), bars: day(200) }];
const t = await boot({ name: process.env.RUN || 'func3', api: 18083, web: 15176, fake: 19083, start: '10:20:25', title: 'controls2', hash: 'terminal', beforeBackend: async (x) => { await S.admin(x.s, 'bars', { key: x.key(C), segments: segs }); } });
const { page, s } = t;
const btn = (name, p = page) => p.getByRole('button', { name, exact: typeof name === 'string' });
const num = (x) => Number(String(x ?? '').replace(/[^\d.-]/g, ''));
const part = async (id, fn) => { if (process.env.ONLY && !new RegExp(process.env.ONLY).test(id)) return; try { await fn(); } catch (e) { t.log(`SCRIPT ERROR in ${id}: ${e.message.slice(0, 300)}`); await t.shot(`error-${id}`); } };
const pageErrors = () => (fs.existsSync(`${s.logs}/browser.log`) ? fs.readFileSync(`${s.logs}/browser.log`, 'utf8').split('\n').filter((l) => l.startsWith('pageerror')).length : 0);

/** 1-minute bars as the app can know them: sent history, then candles built from the ticks it was sent. */
const bars1 = () => {
    const q = fs.readFileSync(`${s.logs}/sent.csv`, 'utf8').split('\n').filter((l) => l.startsWith(`${t.key(C)},`)).map((l) => l.split(',')).map((a) => ({ p: +a[2], et: +a[3], at: +a[4], vol: +a[5] }));
    const first = Math.floor(q[0].et / 60_000) * 60_000;
    const out = segs.flatMap((g) => g.bars.map(([o, h, l, c, v], i) => ({ t: g.t0 + i * 60_000, o, h, l, c, v }))).filter((b) => b.t < first);
    let cur = null, last = null;
    for (const k of q) { const m = Math.floor(k.et / 60_000) * 60_000; const dv = last == null ? 0 : Math.max(0, k.vol - last); last = k.vol; if (!cur || m > cur.t) { cur = { t: m, o: k.p, h: k.p, l: k.p, c: k.p, v: dv }; out.push(cur); } else { cur.h = Math.max(cur.h, k.p); cur.l = Math.min(cur.l, k.p); cur.c = k.p; cur.v += dv; } }
    return out;
};
const group = (bars, min) => { const out = []; for (const b of bars) { const open = Math.floor((b.t + 19_800_000) / 86_400_000) * 86_400_000 - 19_800_000 + 555 * 60_000; const k = min >= 1440 ? open : open + Math.floor((b.t - open) / (min * 60_000)) * min * 60_000; const x = out.at(-1); if (!x || x.t !== k) out.push({ ...b, t: k }); else { x.h = Math.max(x.h, b.h); x.l = Math.min(x.l, b.l); x.c = b.c; x.v += b.v; } } return out; };
const strip = async () => { const m = (await page.locator('body').innerText()).match(/(\d\d)\/(\d\d)\/(\d{4}), (\d\d:\d\d):\d\d (OHLC|HA|Renko|Line Break|P&F)?\s*([\d.]+)(?: \/ ([\d.]+) \/ ([\d.]+) \/ ([\d.]+))?/); return m && { day: `${m[3]}-${m[2]}-${m[1]}`, min: m[4], tag: m[5], v: [m[6], m[7], m[8], m[9]].filter(Boolean).map(Number) }; };
const read = async () => page.evaluate(() => [...document.querySelectorAll('span')].map((x) => x.innerText).filter((x) => /^(SMA|EMA|BB|VWAP|RSI|MACD|Stoch|ATR|OBV|HMA|TEMA|SAR|StochRSI|Tenkan) /.test(x)));
const near = (a, b, d) => a.length === b.length && a.every((x, i) => Math.abs(x - b[i]) <= d);

// ---------------------------------------------- open the contract at the start of a minute, so its first live candle is whole
await part('open', async () => {
    const box = page.getByPlaceholder('Search e.g. TATA, INFY, SBIN...'); await box.fill(C); await S.sleep(900);
    await t.second(0); await btn('Add').click(); await S.sleep(6000);
    if (await page.locator('div.cursor-pointer', { hasText: C }).count()) await page.locator('div.cursor-pointer', { hasText: C }).click();
    await t.wait(async () => (await strip())?.v?.length === 4, 20_000, 500);
});
// ---------------------------------------------- timeframes
await part('timeframes', async () => {
    const got = {}; const live = {};
    for (const [label, min] of [['2m', 2], ['3m', 3], ['5m', 5], ['10m', 10], ['15m', 15], ['30m', 30], ['1h', 60], ['1D', 1440], ['1m', 1]]) {
        await page.getByRole('group', { name: 'Timeframe' }).getByRole('button', { name: label, exact: true }).click();
        const seen = await t.wait(async () => { const x = await strip(); if (!x || x.v.length !== 4) return null; const w = group(bars1(), min).at(-1); return near(x.v, [w.o, w.h, w.l, w.c], 0.06) ? { x, w } : null; }, 16_000, 400);
        const x = seen?.x || await strip(); const w = group(bars1(), min).at(-1);
        got[label] = seen ? 'ok' : { screen: x && [x.min, ...x.v], sent: [t.ist(w.t).slice(0, 5), w.o, w.h, w.l, w.c] };
        live[label] = [x?.min, t.ist(w.t).slice(0, 5)];
        if (!seen) await t.shot(`tf-${label}`);
    }
    t.check('X-timeframes', '9 timeframes: newest candle of each', 'open/high/low/close = the same minutes of what was sent', got, Object.values(got).every((x) => x === 'ok'), await t.shot('timeframe-1m'));
    t.log('candle start on screen / expected if candles count from 09:15', live);
});
// ---------------------------------------------- chart types
await part('types', async () => {
    const got = {}; const tags = { Heikin: 'HA', Renko: 'Renko', 'Line Break': 'Line Break', 'Point & Figure': 'P&F' }; const e0 = pageErrors();
    for (const type of ['OHLC', 'Heikin', 'Renko', 'Line Break', 'Point & Figure', 'Line', 'Area', 'Baseline', 'Histogram', 'Mountain', 'Step Line', 'Candle']) {
        const b = page.getByRole('group', { name: 'Chart type' }).getByRole('button', { name: type, exact: true }); await b.click(); await S.sleep(900);
        const x = await strip(); const pressed = await b.getAttribute('aria-pressed');
        const drawn = await page.evaluate(() => { let best = 0; for (const c of document.querySelectorAll('canvas')) { const g = c.getContext('2d'); if (!g || c.width < 300 || c.height < 150) continue; const d = g.getImageData(0, 0, c.width, c.height).data; const set = new Set(); let n = 0; for (let i = 0; i < d.length; i += 4 * 7) { const k = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2]; if (d[i + 3] > 40 && (d[i] > 60 || d[i + 1] > 90 || d[i + 2] > 110)) { n += 1; set.add(k); } } best = Math.max(best, n); } return best; });
        let value = 'ok';
        if (type === 'Heikin') { // screen and formula read again until both are of the same minute
            const want = () => { const h = R.heikin(bars1()).at(-1); return [h.o, h.h, h.l, h.c]; };
            const same = await t.wait(async () => near((await strip()).v, want(), 0.02), 12_000, 300); value = same ? 'ok' : { screen: (await strip()).v, expected: want().map((q) => +q.toFixed(2)) };
        }
        got[type] = pressed === 'true' && drawn > 50 && (!tags[type] || x?.tag === tags[type]) && value === 'ok' ? 'ok' : { pressed, drawnPixels: drawn, tag: x?.tag, value };
        if (['Heikin', 'Renko', 'Point & Figure'].includes(type)) await t.shot(`type-${type.replace(/\W+/g, '')}`);
        if (['Renko', 'Line Break', 'Point & Figure'].includes(type)) {
            const f = { Renko: ['Box size', 2], 'Line Break': ['Lines', 2], 'Point & Figure': ['Box size', 2] }[type]; const before = JSON.stringify((await strip())?.v);
            await S.field(page, f[0], 'input').fill(String(f[1])); await S.sleep(900); const y = await strip();
            if (type === 'Renko') got[`${type}: ${f.join(' ')}`] = Math.abs(Math.abs(y.v.at(-1) - y.v[0]) - 2) < 0.011 ? 'ok' : { before, after: y.v };
            else got[`${type}: ${f.join(' ')}`] = await S.field(page, f[0], 'input').inputValue() === '2' ? 'ok' : { before, after: y?.v };
            if (type === 'Point & Figure') { await S.field(page, 'Reversal (boxes)', 'input').fill('2'); await S.sleep(600); got['Point & Figure: Reversal 2'] = await S.field(page, 'Reversal (boxes)', 'input').inputValue() === '2' ? 'ok' : 'not taken'; }
        }
    }
    t.check('X-chart-types', '12 chart types and their box / line / reversal fields', 'each is drawn; Heikin-Ashi values as the formula; a Renko box of 2 gives bricks of 2', got, Object.values(got).every((x) => x === 'ok') && pageErrors() === e0, await t.shot('type-candle'));
});
// ---------------------------------------------- indicators: value printed above the chart against the textbook formula
const INDS = ['Volume', 'SMA', 'EMA', 'Bollinger', 'VWAP', 'Supertrend', 'Ichimoku', 'RSI', 'MACD', 'Stochastic', 'ATR', 'OBV', 'Hull MA', 'Triple EMA', 'Parabolic SAR', 'Stoch RSI'];
const pill = (l) => page.getByRole('button', { name: l, exact: true }).first();
const sarValue = (b, st, inc, max) => { // same rules as R.psar, but returns the dot
    let dir = b[1].c >= b[0].c ? 1 : -1, sar = dir === 1 ? Math.min(b[0].l, b[1].l) : Math.max(b[0].h, b[1].h), ep = dir === 1 ? Math.max(b[0].h, b[1].h) : Math.min(b[0].l, b[1].l), af = st;
    for (let i = 2; i < b.length; i += 1) { let q = sar + af * (ep - sar); q = dir === 1 ? Math.min(q, b[i - 1].l, b[i - 2].l) : Math.max(q, b[i - 1].h, b[i - 2].h); if (dir === 1 ? b[i].l < q : b[i].h > q) { dir = -dir; q = ep; ep = dir === 1 ? b[i].h : b[i].l; af = st; } else if (dir === 1 ? b[i].h > ep : b[i].l < ep) { ep = dir === 1 ? b[i].h : b[i].l; af = Math.min(max, af + inc); } sar = q; }
    return sar;
};
const expect = (set) => { const b = bars1(); const L = (i) => R.lines(i, b, { ...R.DEFAULTS, ...set }); const S1 = { ...R.DEFAULTS, ...set }; return { SMA: L('sma').b[1], EMA: L('ema').b[1], BB: L('bb').b[1], VWAP: L('vwap').b[1], RSI: L('rsi').a[1], MACD: L('macd').a[1], Stoch: L('stoch').a[1], ATR: R.atr(b, S1.atr.n).at(-1), OBV: L('obv').a[1], HMA: L('hma').b[1], TEMA: L('tema').b[1], SAR: sarValue(b, S1.psar.s, S1.psar.i, S1.psar.m), StochRSI: L('stochRsi').a[1], Tenkan: L('ichimoku').a[1] }; };
const compare = async (set) => { const shown = Object.fromEntries((await read()).map((x) => { const i = x.lastIndexOf(' '); return [x.slice(0, i), num(x.slice(i + 1))]; })); const want = expect(set); const bad = {}; for (const [k, v] of Object.entries(want)) if (!(k in shown) || Math.abs(shown[k] - v) > Math.max(0.011, Math.abs(v) * 0.0002)) bad[k] = { screen: shown[k], formula: v == null ? v : +v.toFixed(3) }; return { bad, n: Object.keys(want).length }; };
await part('indicators', async () => {
    await t.second(58.6); await S.admin(s, 'mute', { key: t.key(C), on: true }); await S.sleep(2500); // the feed of this contract stops, so the numbers stand still
    await btn('All').click(); await S.sleep(900); const on = {}; for (const l of INDS) on[l] = await pill(l).getAttribute('aria-pressed');
    const c1 = await compare({}); const f = await t.shot('indicators-all');
    t.check('X-indicators-on', 'All button; 16 indicators', 'all 16 switched on; the 14 printed values equal the textbook formulas', { switchedOn: Object.values(on).filter((x) => x === 'true').length, compared: c1.n, different: c1.bad }, Object.values(on).every((x) => x === 'true') && !Object.keys(c1.bad).length, f);
    await btn('Reset').click(); await S.sleep(500); const after = []; for (const l of INDS) if (await pill(l).getAttribute('aria-pressed') === 'true') after.push(l);
    const single = {}; for (const l of INDS) { const b0 = await pill(l).getAttribute('aria-pressed'); await pill(l).click(); await S.sleep(120); const b1 = await pill(l).getAttribute('aria-pressed'); await pill(l).click(); await S.sleep(120); single[l] = b0 !== b1 && await pill(l).getAttribute('aria-pressed') === b0; }
    t.check('X-indicators-toggle', 'Reset; each indicator button on and off', 'Reset leaves only Volume; each button switches its own indicator', { afterReset: after, wrong: Object.entries(single).filter(([, v]) => !v).map(([k]) => k) }, after.join() === 'Volume' && Object.values(single).every(Boolean), 'controls2.log');
});
await part('indicator settings', async () => {
    const dlg = () => page.locator('div', { has: page.getByRole('heading', { name: /Settings$/ }) }).filter({ has: page.getByRole('button', { name: 'Reset All' }) }).last();
    const set = async (label, vals) => { await page.getByRole('button', { name: `Configure ${label}`, exact: true }).first().click(); await S.sleep(350); const title = await page.getByRole('heading', { name: /Settings$/ }).last().innerText(); const inputs = dlg().locator('input[type=number]'); const n = await inputs.count(); for (let i = 0; i < Math.min(n, vals.length); i += 1) { await inputs.nth(i).fill(String(vals[i])); await inputs.nth(i).press('Tab'); } await btn('OK').click(); await S.sleep(200); return { title, fields: n }; };
    const open = {}; await btn('All').click(); await S.sleep(500);
    const V = { Volume: [], SMA: [7], EMA: [8], Bollinger: [12, 1.5], VWAP: [], Supertrend: [7, 2], Ichimoku: [6, 13, 26, 13], RSI: [9, 65, 35], MACD: [5, 13, 4], Stochastic: [8, 4, 75, 25], ATR: [6], OBV: [10], 'Hull MA': [16], 'Triple EMA': [5], 'Parabolic SAR': [0.03, 0.03, 0.3], 'Stoch RSI': [2, 4, 8, 9, 75, 25] }; // order in the window: K, D, RSI, Stochastic
    for (const l of INDS) { const r = await set(l, V[l]); open[l] = r.title === `${l} Settings` ? r.fields : r; }
    await S.sleep(600);
    const c2 = await compare({ sma: { p1: 7, p2: 50, two: false }, ema: { p1: 8, p2: 50, two: false }, bb: { n: 12, m: 1.5 }, ichimoku: { t: 6, k: 13, b: 26, d: 13 }, rsi: { n: 9, ob: 65, os: 35 }, macd: { f: 5, s: 13, g: 4 }, stoch: { k: 8, d: 4, ob: 75, os: 25 }, atr: { n: 6, min: 0 }, obv: { n: 10 }, hma: { n: 16 }, tema: { n: 5 }, psar: { s: 0.03, i: 0.03, m: 0.3 }, stochRsi: { r: 8, s: 9, k: 2, d: 4, ob: 75, os: 25 } });
    const f = await t.shot('indicators-changed');
    t.check('X-indicator-settings', '16 settings windows (gear): type new periods', 'right window each time; printed values equal the formulas with the new periods', { fieldsPerWindow: open, different: c2.bad }, Object.values(open).every((x) => typeof x === 'number') && !Object.keys(c2.bad).length, f);
    // the window itself: tabs, colour, visibility, close buttons, Reset All, saved after a refresh
    await btn('⚙ Indicators').click(); await S.sleep(300); const first = await page.getByRole('heading', { name: /Settings$/ }).last().innerText(); await page.keyboard.press('Escape'); await S.sleep(300); const esc = await page.getByRole('heading', { name: /Settings$/ }).count() === 0;
    await page.getByRole('button', { name: 'Configure SMA', exact: true }).first().click(); await S.sleep(250); await btn('Style').click(); await S.sleep(200); await dlg().locator('input[type=color]').first().fill('#ff00ff'); await btn('Visibility').click(); await S.sleep(200); await dlg().locator('input[type=checkbox]').first().click(); await S.sleep(200); await btn('×').click(); await S.sleep(300);
    const smaOff = await pill('SMA').getAttribute('aria-pressed'); await pill('SMA').click(); await S.sleep(700);
    const pink = await page.evaluate(() => { let n = 0; for (const c of document.querySelectorAll('canvas')) { const g = c.getContext('2d'); if (!g || c.width < 300) continue; const d = g.getImageData(0, 0, c.width, c.height).data; for (let i = 0; i < d.length; i += 4) if (d[i] > 200 && d[i + 1] < 60 && d[i + 2] > 200) n += 1; } return n; });
    const f2 = await t.shot('style'); await page.reload(); await S.sleep(4000); const kept = (await read()).find((x) => x.startsWith('SMA '));
    await btn('⚙ Indicators').click(); await S.sleep(300); await btn('Reset All').click(); await btn('OK').click(); await S.sleep(800); const c3 = await compare({});
    t.check('X-indicator-window', '⚙ Indicators, Esc, Style colour, Visibility, ×, refresh, Reset All', 'opens Supertrend; Esc closes; pink SMA line; Visibility switches SMA off; kept after a refresh; Reset All gives default periods', { opens: first, esc, smaAfterVisibilityOff: smaOff, pinkPixels: pink, afterRefresh: kept, afterResetAll: Object.keys(c3.bad).length ? c3.bad : 'default values' }, first === 'Supertrend Settings' && esc && smaOff === 'false' && pink > 20 && !!kept && !Object.keys(c3.bad).length, f2);
    await btn('⤢ Fit').click(); await S.sleep(400); t.check('X-fit', '⤢ Fit', 'chart jumps to the newest candles, no error', { errors: pageErrors() }, pageErrors() === 0, await t.shot('fit'));
    await S.admin(s, 'mute', { key: t.key(C), on: false });
});

// ---------------------------------------------- Option Chain
const E1 = 'NIFTY05JAN27', E2 = 'NIFTY12JAN27';
const table = () => page.evaluate(() => [...document.querySelectorAll('table tbody tr')].map((r) => [...r.querySelectorAll('td')].map((x) => x.innerText.replace(/\s+/g, ' ').trim())));
await part('links', async () => {
    const got = {}; const hash = () => page.evaluate(() => location.hash);
    await S.go(page, 'terminal'); await S.sleep(800); await page.getByPlaceholder('Search any stock, IPO, or F&O...').fill(C); await S.sleep(1200);
    await btn('⚡ Automate').first().click(); await S.sleep(2200); got.automate = await hash() === '#automation' && (await page.locator('input').evaluateAll((q) => q.map((x) => x.value))).includes(C); const f1 = await t.shot('link-automate');
    await S.go(page, 'terminal'); await S.sleep(800); await btn('Edit risk rules').click(); await S.sleep(2200); const save = btn('Save & Apply Risk Rules'); got.riskLink = await hash() === '#automation' && await save.count() === 1; const box = await save.boundingBox(); got.riskPanelInView = !!box && box.y >= 0 && box.y < 1000;
    const panel = page.locator('div.space-y-3', { hasText: 'Risk Management (manual + automated trades)' }).last(); await panel.locator('div.space-y-1\\.5').filter({ hasText: 'Stop Loss (pts)' }).locator('input:not([type=checkbox])').first().fill('7'); await page.locator('summary', { hasText: 'What do these 5 risk controls do?' }).click(); await S.sleep(500); const guide = await page.locator('details', { hasText: 'What do these 5 risk controls do?' }).innerText(); got.guideTitles = ['1. Stop Loss', '2. Cost-to-Cost', '3. Profit Lock', '4. Universal Exit', '5. Max SL Hits'].every((x) => guide.includes(x)); got.guideUsesMyNumber = /SL 7 pts/.test(guide);
    t.check('X-links', 'Terminal: ⚡ Automate, Edit risk rules; risk guide with your numbers', 'rule form opens with the contract; the screen with the risk rules opens; guide shows all 5 rules with the typed number', { ...got, note: got.riskPanelInView ? '' : 'you have to scroll down to the risk rules' }, got.automate && got.riskLink && got.guideTitles && got.guideUsesMyNumber, f1);
});
await part('chain', async () => {
    await S.go(page, 'options'); await t.wait(async () => (await table()).length > 5, 20_000, 500);
    const und = await page.locator('select').first().locator('option').allInnerTexts(); const exps = await page.locator('select').nth(1).locator('option').allInnerTexts();
    await page.locator('select').nth(1).selectOption('12JAN2027'); await S.sleep(5000);
    const heads = await page.evaluate(() => [...document.querySelectorAll('table thead th')].map((x) => x.innerText.replace(/\s+/g, ' ').trim()));
    // compare every live price in the ladder with the last tick sent for that contract
    const chainRows = await page.evaluate(() => [...document.querySelectorAll('table tbody tr')].map((r) => { const b = [...r.querySelectorAll('button[title^="Open "]')].map((x) => x.title.replace(/^Open | chart$/g, '')); return { b, cells: [...r.querySelectorAll('td')].map((x) => x.innerText.replace(/[₹,]/g, '')) }; }));
    const at = t.now(); await S.sleep(200); const bad = []; let n = 0;
    for (const r of chainRows) for (const sym of r.b) { const q = t.sent(sym).filter((x) => x.at <= at + 50 && x.at > at - 2600); if (!q.length) continue; n += 1; if (!q.some((x) => r.cells.some((c) => c.split(/\s+/).some((w) => Math.abs(Number(w) - x.p) < 0.011)))) bad.push({ sym, sent: q.at(-1).p, row: r.cells.join(' | ').slice(0, 200) }); }
    t.check('X-chain-ladder', 'Option Chain Ladder, expiry 12JAN2027', 'every CE and PE price in the ladder = the last tick sent for that contract', { underlyings: und.length, expiries: exps, strikes: chainRows.length, contractsOfThisExpiry: chainRows.flatMap((r) => r.b).every((x) => x.startsWith(E2)), compared: n, different: bad.length, first: bad[0], columns: heads.slice(0, 20) }, n > 20 && !bad.length && chainRows.flatMap((r) => r.b).every((x) => x.startsWith(E2)), await t.shot('chain-ladder'));
    const u1 = (await page.locator('body').innerText()).match(/Updated ([\d:]+)/)?.[1]; await S.sleep(2100); await btn('↻ Refresh').click(); await S.sleep(3500); const u2 = (await page.locator('body').innerText()).match(/Updated ([\d:]+)/)?.[1];
    await btn('OI Profile').click(); await S.sleep(900); const oi = await page.getByText('Open Interest (OI) Distribution: Calls vs Puts').count(); const f = await t.shot('chain-oi'); await btn('Option Chain Ladder').click(); await S.sleep(600);
    // summary cards: PCR and max pain worked out again from the open interest the broker sent
    const d = await t.get('/api/options/chain?underlying=NIFTY&expiry=12JAN2027'); const shownRows = d.data?.strikes || d.strikes || []; const oiBad = shownRows.flatMap((r) => [r.call, r.put]).filter((x) => x && x.oi !== R.oiOf(x.token)).length; const st = shownRows.map((r) => ({ k: r.strikePrice, c: R.oiOf(r.call.token), p: R.oiOf(r.put.token) }));
    const pcr = st.reduce((a, r) => a + r.p, 0) / st.reduce((a, r) => a + r.c, 0); const pain = st.map(({ k }) => [k, st.reduce((a, r) => a + r.c * Math.max(0, k - r.k) + r.p * Math.max(0, r.k - k), 0)]).sort((a, b) => a[1] - b[1]);
    const body = await page.locator('body').innerText(); const shownPcr = num(body.match(/Put-Call Ratio \(PCR\)\s*([\d.]+)/i)?.[1]), shownPain = num(body.match(/Max Pain Strike\s*(₹[\d,.]+)/i)?.[1]);
    t.check('X-chain-cards', 'Refresh, OI Profile, PCR and Max Pain cards', 'time moves on; OI view opens; PCR and Max Pain as worked out from the open interest', { updated: [u1, u2], oiView: oi === 1, contractsWithWrongOi: oiBad, pcr: [shownPcr, +pcr.toFixed(2)], maxPain: [shownPain, pain[0]?.[0]] }, u1 !== u2 && oi === 1 && !oiBad && Math.abs(shownPcr - pcr) < 0.011 && pain.filter((x) => x[1] === pain[0][1]).some((x) => x[0] === shownPain), f);
});
await part('chain buttons', async () => {
    const got = {}; const open = page.locator(`button[title="Open ${E2}25800CE chart"]`); await open.first().click(); await S.sleep(4500);
    const canv = () => page.locator('canvas').count(); const body = () => page.locator('body').innerText();
    got.ceChart = (await body()).includes(`${E2}25800CE`) && await canv() > 0; const oneChart = await page.getByRole('group', { name: 'Timeframe' }).count(); const f1 = await t.shot('chain-ce-chart');
    got.peChart = await page.getByRole('heading', { name: `${E2}25800PE` }).count() === 1; // Round 2: both charts are on the screen at once, so there is no Call / Put switch any more
    got.chartsOnScreenAtOnce = oneChart;
    await btn('Back to Ladder').click(); await S.sleep(700); got.back = (await table()).length > 5;
    await page.locator(`button[title="Automate ${E2}25800PE"]`).first().click(); await S.sleep(2500); const h = await page.evaluate(() => location.hash); const b2 = await body(); got.automateRow = h === '#automation' && /25800/.test(await page.locator('input').evaluateAll((a) => a.map((x) => x.value).join(' ')) + b2); const f2 = await t.shot('chain-automate-row');
    await S.go(page, 'options'); await S.sleep(3000); await page.getByRole('button', { name: /⚡ Automate NIFTY \(CE\+PE\)/ }).click(); await S.sleep(2500); got.automateBoth = (await page.evaluate(() => location.hash)) === '#automation'; await t.shot('chain-automate-both');
    await S.go(page, 'options'); await S.sleep(3000); await page.locator('select').nth(1).selectOption('05JAN2027'); await S.sleep(5000); await page.locator(`button[title^="Open ${E1}25800CE"]`).first().click(); await S.sleep(3000); await btn('Buy Call').click(); await S.sleep(2000); got.buyCall = (await page.evaluate(() => location.hash)) === '#terminal' && await page.getByPlaceholder('Search any stock, IPO, or F&O...').inputValue() === `${E1}25800CE`;
    await S.go(page, 'options'); await S.sleep(2500); await page.getByPlaceholder('Search F&O / IPO...').fill('BANKN'); await btn('Search').click(); await S.sleep(3500); got.search = await page.locator('select').first().inputValue(); const f3 = await t.shot('chain-search');
    t.check('X-chain-buttons', 'Open chart (CE and PE), Back, Automate (row), Automate (CE+PE), Buy Call, Search', 'each opens the right contract or screen', got, got.ceChart && got.peChart && got.back && got.automateRow && got.automateBoth && got.buyCall && /BANKN/.test(got.search), f2);
    t.check('X-chain-two-charts', 'Option Chain: CE and PE charts show together', 'two charts at the same time', { chartsAtOnce: oneChart }, oneChart >= 2, f1); void f3;
});
t.log('page errors', pageErrors());
await t.finish();
