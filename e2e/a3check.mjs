// Compares the trades of the A3 run with the independent reference, tick by tick, and measures latency (A4).
//   node a3check.mjs [run | folder]      works while the run is still going (looks only at the time that has passed)
// The time an order was sent comes from the app's order timelines: the trade log stamps it before the order waits in the disk queue.
import fs from 'node:fs';
import * as R from './ref.mjs';
import { SET2, T, at, toBars } from './cases.mjs';

const run = process.argv[2] || 'func';
const L = /[\\/]/.test(run) ? run : `C:/Users/pp/p001-e2e-run/${run}/logs`;
const o = JSON.parse(fs.readFileSync(`${L}/a3.json`, 'utf8'));
const rows = JSON.parse(fs.readFileSync(`${L}/a3-trades.json`, 'utf8'));
const tlFile = [`${L}/../app/backend/.data/execution-timelines.jsonl`, `${L}/../execution-timelines.jsonl`].find((x) => fs.existsSync(x));
const timelines = fs.readFileSync(tlFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const tl = new Map(timelines.map((x) => [`${x.tradeId}|${x.side}`, x]));
for (const r of rows) { const x = tl.get(`${r.tradeId}|${r.side}`); r.loggedSentAt = r.orderSentAt; if (x) { r.orderSentAt = x.orderSentAt; r.matchedAt = x.conditionMatchedAt; } }
const cases = JSON.parse(fs.readFileSync('C:/Users/pp/p001-e2e-run/a3/cases.json', 'utf8'));
const FROM = at('10:01');
// Window in which the test computer itself was overloaded (env LATE=10:19:55-10:20:40): late orders there are listed, not failed.
const LATE = (process.env.LATE || '00:00-00:00').split('-').map((x) => Date.parse(`2026-12-24T${x.length === 5 ? `${x}:00` : x}+05:30`));
const ist = (ms) => (ms ? new Date(ms + 19_800_000).toISOString().slice(11, 23) : '-');
// The indicator settings the copy started with (the user's own saved values), in the reference's shape.
const d = o.settingsBefore?.data || JSON.parse(fs.readFileSync(`${L}/../app/backend/.data/indicator-settings.json`, 'utf8')).settings['default:default'];
const two = (x) => ({ p1: x.lines[0].period, p2: x.lines[1].period, two: Boolean(x.lines[1].enabled) && x.lines[1].period !== x.lines[0].period });
const START = {
    sma: two(d.sma), ema: two(d.ema), supertrend: { n: d.supertrend.atrPeriod, m: d.supertrend.multiplier }, rsi: { n: d.rsi.period, ob: d.rsi.overbought, os: d.rsi.oversold },
    macd: { f: d.macd.fastPeriod, s: d.macd.slowPeriod, g: d.macd.signalPeriod }, hma: { n: d.hma.period }, tema: { n: d.tema.period }, obv: { n: d.obv.signalPeriod },
    stochRsi: { r: d.stochRsi.rsiPeriod, s: d.stochRsi.stochPeriod, k: d.stochRsi.kSmoothing, d: d.stochRsi.dSmoothing, ob: d.stochRsi.overbought, os: d.stochRsi.oversold },
    psar: { s: d.psar.start, i: d.psar.increment, m: d.psar.maximum }, bb: { n: d.bb.period, m: d.bb.stdDevMult }, vwap: {},
    ichimoku: { t: d.ichimoku.tenkanPeriod, k: d.ichimoku.kijunPeriod, b: d.ichimoku.senkouPeriod, d: d.ichimoku.displacement },
    stoch: { k: d.stoch.kPeriod, d: d.stoch.dPeriod, ob: d.stoch.overbought, os: d.stoch.oversold }, atr: { n: d.atr.period, min: d.atr.minValue || 0 }, volume: { n: d.volume.avgPeriod }
};
for (const [k, v] of Object.entries(START)) if (JSON.stringify(v) !== JSON.stringify(R.DEFAULTS[k])) console.log('starts with a non-default setting:', k, JSON.stringify(v));
const settingsAt = (ms) => {
    const x = { ...START };
    for (const [k, v] of Object.entries(o.settingsSaved)) if (k !== 'live' && ms >= v.to) x[k] = SET2[k];
    x.live = Boolean(o.settingsSaved.live && ms >= o.settingsSaved.live.to);
    return x;
};
const ticks = new Map(o.cases.map((c) => [c.token, []]));
let lastMs = 0;
for (const l of fs.readFileSync(`${L}/sent.csv`, 'utf8').split('\n')) {
    const a = l.split(',');
    if (a.length < 6 || !a[5]) continue;
    const q = ticks.get(a[0].slice(2));
    if (q && a[0][0] === '2') q.push({ at: +a[4], et: +a[3], p: +a[2], vol: +a[5] });
    lastMs = Math.max(lastMs, +a[4]);
}
// Trades are known up to the moment the trade log was last read (file time, moved to the market clock).
const clock = lastMs - fs.statSync(`${L}/sent.csv`).mtimeMs;
const until = Math.min(T.square, fs.statSync(`${L}/a3-trades.json`).mtimeMs + clock - 2500);
const out = [], lat = [], late = []; // lat: every order of an expected trade, late ones too
for (const c of o.cases) {
    const seg = cases.find((x) => x.rule.id === c.rule.id).segments;
    const hist = seg.flatMap(toBars).filter((b) => b.t < FROM);
    const all = ticks.get(c.token).filter((k) => k.at < until);
    const times = { settingsAt, startMs: T.start, stopMs: T.stop, endMs: T.square };
    const want = R.simulate({ rule: c.rule, ticks: all.filter((k) => k.et >= FROM), hist, ...times }); // the true candles
    // Same rule, but with the candles the app had: its first candle starts at the first tick it received.
    const first = Math.floor(all[0].et / 60_000) * 60_000;
    const asApp = R.simulate({ rule: c.rule, ticks: all, hist: hist.filter((b) => b.t < first), ...times });
    const mine = rows.filter((r) => r.symbol === c.symbol && (until >= T.square || (r.orderSentAt ?? r.fillAt) < until)).sort((a, b) => a.fillAt - b.fillAt);
    const got = mine.filter((r) => r.side === 'BUY').map((b) => ({ b, s: mine.filter((r) => r.side === 'SELL' && r.tradeId === b.tradeId) }));
    const diff = [];
    const near = (e, r) => { // the right moment; an order sent late by a busy computer still counts as the right trade, and is listed
        if (!r) return false;
        const ms = (r.orderSentAt ?? r.fillAt) - e;
        if (e > LATE[0] && e < LATE[1] && ms > 1500 && ms < 40_000) late.push({ rule: c.rule.id, symbol: c.symbol, side: r.side, expected: ist(e), sent: ist(r.orderSentAt), lateMs: ms });
        return Math.abs(ms) < 1500 || late.some((x) => x.symbol === c.symbol && x.sent === ist(r.orderSentAt));
    };
    for (let i = 0; i < Math.max(want.length, got.length); i += 1) {
        const w = want[i], g = got[i];
        if (!w || !g || !near(w.entryAt, g.b)) { diff.push(`entry ${i + 1}: expected ${ist(w?.entryAt)} (${w?.entryOn || '-'}), app ${ist(g?.b.orderSentAt)}`); if (!w || !g) continue; else break; }
        if (g.s.length > 1) diff.push(`trade ${i + 1}: ${g.s.length} SELLs`);
        if (w.exitAt) {
            if (!near(w.exitAt, g.s[0])) { diff.push(`exit ${i + 1}: expected ${ist(w.exitAt)} (${w.exitOn}), app ${ist(g.s[0]?.orderSentAt)} ${g.s[0]?.exitReason || ''}`); break; }
        } else if (g.s.length && until < T.square) diff.push(`exit ${i + 1}: not expected, app ${ist(g.s[0].orderSentAt)} ${g.s[0].exitReason}`);
        else if (until >= T.square && !(g.s.length === 1 && /SQUARE/.test(g.s[0].exitReason || g.s[0].reason) && Math.abs(g.s[0].orderSentAt - T.square) < 3000)) diff.push(`square-off: app ${ist(g.s[0]?.orderSentAt)} ${g.s[0]?.exitReason}`);
    }
    // Right trades: each expected trade was made once, on the expected candle, when the condition was met or a few ticks later in the
    // same candle, and nothing else was traded. The app notes candle and price when a rule fires, so a long wait of the order does not matter here.
    const px = (p, q) => Math.abs(p - q) < 0.0051;
    /** 0: the expected tick (or close); 1: another tick of the same candle, at most one before or any after it; null: something else. */
    const fit = (r, bar, price, atMs) => { if (!r || r.candleTime * 1000 !== bar) return null; if (px(r.triggerPrice, price)) return 0; return all.some((k) => Math.floor(k.et / 60_000) * 60_000 === bar && px(k.p, r.triggerPrice) && k.at > atMs - 600 && k.at < atMs + 60_000) ? 1 : null; };
    const show = (r) => (r ? `${ist(r.candleTime * 1000).slice(0, 5)} at ${r.triggerPrice}` : 'none');
    const judge = (list) => { const wrong = [], lates = [], taken = new Set(); let later = 0, extra = 0;
    for (const [i, w] of list.entries()) {
        let k = got.findIndex((g, n) => !taken.has(n) && fit(g.b, w.entryBar, w.entryPx, w.entryAt) === 0); if (k < 0) k = got.findIndex((g, n) => !taken.has(n) && fit(g.b, w.entryBar, w.entryPx, w.entryAt) === 1);
        if (k < 0) { wrong.push(`trade ${i + 1} missing: candle ${ist(w.entryBar).slice(0, 5)} at ${w.entryPx}`); continue; }
        taken.add(k); const g = got[k], s = g.s[0]; later += fit(g.b, w.entryBar, w.entryPx, w.entryAt);
        if (g.s.length > 1) wrong.push(`trade ${i + 1} sold ${g.s.length} times`);
        if (w.exitAt) { const e = /TRIGGER/.test(s?.exitReason) ? fit(s, w.exitBar, w.exitPx, w.exitAt) : null; if (e === null) wrong.push(`exit ${i + 1}: expected candle ${ist(w.exitBar).slice(0, 5)} at ${w.exitPx}, app ${show(s)}`); else later += e; }
        else if (s && !/SQUARE/.test(s.exitReason)) wrong.push(`exit ${i + 1} not expected: ${show(s)}`); else if (!s && until >= T.square) wrong.push(`trade ${i + 1} not squared off`);
        if (list === want) for (const [side, r, how, e, bar] of [['entry', g.b, w.entryOn, w.entryAt, w.entryBar], ['exit', w.exitAt ? s : null, w.exitOn, w.exitAt, w.exitBar]]) if (r) lat.push({ rule: c.rule.id, side, on: how, ms: r.orderSentAt - (how === 'tick' ? e : bar + 60_000), rule_ms: r.orderSentAt - r.matchedAt });
        for (const [r, e] of [[g.b, w.entryAt], [s, w.exitAt || (s && T.square)]]) if (r && e && r.orderSentAt - e > 1500) lates.push(r.orderSentAt - e);
    }
    got.forEach((g, n) => { if (!taken.has(n)) { extra += 1; wrong.push(`not expected: bought in candle ${show(g.b)}`); } });
    return { wrong, lates, later, extra }; };
    const { wrong, lates, later, extra } = judge(want), byApp = wrong.length ? judge(asApp).wrong : [];
    // Why a rule went wrong: its first candle was incomplete (H6), or an order was booked although it was not filled (H1).
    const cause = !wrong.length ? undefined : !byApp.length ? 'H6' : mine.some((r) => r.exitReason === 'POSITION_CLOSED' || (tl.has(`${r.tradeId}|${r.side}`) && !tl.get(`${r.tradeId}|${r.side}`).fillAt)) ? 'H1' : 'unknown';
    const phase = (a, b) => want.filter((x) => x.entryAt >= a && x.entryAt < b).length;
    const used = settingsAt(until);
    out.push({ rule: c.rule.id, group: c.rule.group, symbol: c.symbol, expectedTrades: want.length, appTrades: got.length, closed: got.filter((g) => g.s.length === 1).length, byPhase: { defaults: phase(T.start, T.set), changed: phase(T.set2, T.live), live: phase(T.live, T.stop) },
        entryOn: [...new Set(want.map((x) => x.entryOn))].join('/'), exitOn: [...new Set(want.map((x) => x.exitOn).filter(Boolean))].join('/'), ok: !diff.length, diff, right: !wrong.length, wrong, extra, laterTick: later, lateOrders: lates.length, worstLateMs: lates.length ? Math.max(...lates) : 0, orders: got.length + got.reduce((n, g) => n + g.s.length, 0), cause, againstAppCandles: byApp, live: used.live });
}
const sum = (a, k = 'ms') => { const v = a.map((x) => x[k]).filter(Number.isFinite).sort((p, q) => p - q); return v.length ? { n: v.length, median: v[Math.floor(v.length / 2)], p95: v[Math.floor(v.length * 0.95)], worst: v.at(-1) } : { n: 0 }; };
const on = (w) => lat.filter((x) => x.on === w);
const latency = {
    conditionToSent: { onTick: sum(on('tick'), 'rule_ms'), onClose: sum(on('close'), 'rule_ms'), all: sum(lat, 'rule_ms') },
    tickAtExchangeToSent: sum(on('tick')), minuteEndToSent: sum(on('close'))
};
// Every order of the run, also those sent too late to be counted above.
latency.everyOrder = sum(timelines.filter((k) => k.conditionMatchedAt && k.orderSentAt).map((k) => ({ ms: k.orderSentAt - k.conditionMatchedAt })));
// Orders the app booked as done although they were never filled, and what the paper account held by its own fills.
const unfilled = timelines.filter((x) => !x.fillAt).map((x) => ({ symbol: x.symbol, side: x.side, reason: x.reason, sent: ist(x.orderSentAt), limit: x.orderPrice, trigger: x.triggerPrice }));
const book = (o.orders || []).filter((x) => x.status !== 'complete').map((x) => ({ symbol: x.tradingsymbol, side: x.transactiontype, status: x.status, limit: x.limitPrice }));
const heldNow = (o.snapshot?.positions?.data || []).filter((p) => Number(p.netqty)).map((p) => ({ symbol: p.tradingsymbol, qty: Number(p.netqty) }));
const short = [];
{ const q = new Map(); for (const x of timelines.filter((y) => y.fillAt).sort((a, b) => a.fillAt - b.fillAt)) { const n = (q.get(x.symbol) || 0) + (x.side === 'BUY' ? 1 : -1) * x.quantity; q.set(x.symbol, n); if (n < 0) short.push({ symbol: x.symbol, at: ist(x.fillAt), qty: n }); } }
const perRule = Object.fromEntries(o.cases.map((c) => [c.rule.id, { entry: sum(lat.filter((x) => x.rule === c.rule.id && x.side === 'entry')), exit: sum(lat.filter((x) => x.rule === c.rule.id && x.side === 'exit')) }]));
fs.writeFileSync(`${L}/a3-check.json`, JSON.stringify({ until: ist(until), out, latency, perRule, unfilled, openOrders: book, heldNow, short }, null, 1));
console.log(`${out.filter((x) => x.right).length} of ${out.length} rules made exactly the right trades; not expected: ${out.reduce((s, x) => s + x.extra, 0)}; fired some ticks later: ${out.reduce((s, x) => s + x.laterTick, 0)}; orders more than 1.5 s late: ${out.reduce((s, x) => s + x.lateOrders, 0)} of ${out.reduce((s, x) => s + x.orders, 0)}`);
for (const x of out.filter((q) => !q.right)) console.log('WRONG', x.rule, x.symbol, `cause: ${x.cause}`, x.cause === 'H6' ? '' : `(with the app's own first candle: ${x.againstAppCandles.slice(0, 2).join(' ; ')})`, '|', x.wrong.slice(0, 3).join(' ; '));
console.log(`checked up to ${ist(until)}: ${out.filter((x) => x.ok).length} of ${out.length} rules match; trades expected ${out.reduce((s, x) => s + x.expectedTrades, 0)}, app ${out.reduce((s, x) => s + x.appTrades, 0)}`);
for (const [k, v] of Object.entries(latency)) console.log('latency ms', k, JSON.stringify(v));
console.log('orders never filled but booked as done:', unfilled.length, JSON.stringify(unfilled));
console.log('open orders at the end:', JSON.stringify(book), '| held at the end:', JSON.stringify(heldNow), '| went short:', JSON.stringify(short));
const lateRows = [...new Map(late.map((x) => [x.symbol + x.sent, x])).values()];
if (lateRows.length) { console.log(`sent more than 1.5 s late: ${lateRows.length}`); console.table(lateRows); }
if (process.env.DIFF) for (const x of out.filter((q) => !q.ok)) console.log('DIFF', x.rule, x.symbol, '|', x.diff.slice(0, 3).join(' ; '));
