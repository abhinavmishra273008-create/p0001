// Test cases for every Algo 1 rule: each gets its own option contract and a scripted price path, chosen
// (with the independent reference in ref.mjs) so that its condition is first NOT met, then met at known
// minutes, before and after the indicator settings are changed.   node cases.mjs <out.json>
import fs from 'node:fs';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import * as R from './ref.mjs';

export const DAY = '2026-12-24';
export const at = (hhmm, day = DAY) => Date.parse(`${day}T${hhmm.length === 5 ? `${hhmm}:00` : hhmm}+05:30`);
export const T = { start: at('10:06'), set: at('10:17'), set2: at('10:20'), live: at('10:30'), stop: at('10:36'), square: at('10:39') };
const r05 = (x) => Math.round(x * 20) / 20;
const rng = (s) => () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

// Second set of indicator settings, typed into the form mid-run.
export const SET2 = {
    ...R.DEFAULTS, sma: { p1: 5, p2: 13, two: true }, ema: { p1: 6, p2: 15, two: true }, supertrend: { n: 7, m: 1.5 }, rsi: { n: 6, ob: 65, os: 35 },
    macd: { f: 5, s: 13, g: 4 }, hma: { n: 16 }, tema: { n: 5 }, obv: { n: 8 }, stochRsi: { r: 8, s: 9, k: 2, d: 4, ob: 75, os: 25 }, psar: { s: 0.05, i: 0.05, m: 0.4 },
    bb: { n: 12, m: 1.3 }, ichimoku: { t: 5, k: 13, b: 30, d: 12 }, stoch: { k: 8, d: 4, ob: 75, os: 25 }, atr: { n: 7, min: 2.6 }, volume: { n: 6 }
};

export function day(t0, n, rnd, lvl) {
    const P1 = 8 + 10 * rnd(), P2 = 4 + 4 * rnd(), a1 = 4 + 7 * rnd(), a2 = 2.5 * rnd(), f1 = rnd(), f2 = rnd(), nz = 0.1 + 1.3 * rnd() ** 2, w = 0.15 + rnd(), sk = 0.2 + 0.6 * rnd();
    const wave = (u) => { const q = u - Math.floor(u); return q < sk ? Math.cos(Math.PI * q / sk) : -Math.cos(Math.PI * (q - sk) / (1 - sk)); }; // slow fall / fast rise or the reverse
    let x = 0, c = null;
    return Array.from({ length: n }, (_, i) => {
        x = 0.7 * x + nz * (rnd() - 0.5) * 2;
        const next = r05(lvl + a1 * wave(i / P1 + f1) + a2 * Math.sin(2 * Math.PI * (i / P2 + f2)) + x);
        const o = c == null ? next : r05(c + (rnd() < 0.3 ? (rnd() - 0.5) * 0.6 : 0));
        c = next;
        const hw = rnd() < 0.3 ? 0 : w * rnd(), lw = rnd() < 0.3 ? 0 : w * rnd();
        const v = Math.round((800 + 2500 * rnd()) * (1 + Math.abs(c - o)));
        return [o, r05(Math.max(o, c) + hw), r05(Math.min(o, c) - lw), c, v];
    });
}
export const toBars = (seg) => seg.bars.map(([o, h, l, c, v], i) => ({ t: seg.t0 + i * 60_000, o, h, l, c, v }));

const stage = (f, [o, h, l, c]) => { const [a, b] = c >= o ? [l, h] : [h, l]; const L = (p, q, x) => p + (q - p) * x; return r05(f < 0.03 ? o : f < 0.25 ? L(o, a, (f - 0.03) / 0.22) : f < 0.28 ? a : f < 0.62 ? L(a, b, (f - 0.28) / 0.34) : f < 0.65 ? b : f < 0.93 ? L(b, c, (f - 0.65) / 0.28) : c); };
const F4 = [0.015, 0.265, 0.635, 0.97]; // the bar's open, two extremes and close
export function sample(seg, from, to, per = 24) {
    const out = [];
    let cum = 0;
    seg.bars.forEach((b, i) => {
        const t = seg.t0 + i * 60_000;
        if (t >= from && t < to) for (let k = 0; k < per; k += 1) { const f = per === 4 ? F4[k] : (k + 0.5) / per; const ms = t + f * 60_000; out.push({ at: ms, et: ms, p: stage(f, b), vol: cum + b[4] * Math.min(1, Math.max(0, (f - 0.1) / 0.8)) }); }
        cum += b[4];
    });
    return out;
}

const UP = ['SMA_CROSS_UP', 'EMA_CROSS_UP', 'SUPERTREND_BUY', 'RSI_OVERSOLD_CROSS_UP', 'MACD_CROSS_UP', 'HMA_CROSS_UP', 'TEMA_CROSS_UP', 'OBV_CROSS_UP', 'STOCHRSI_K_CROSS_UP',
    'STOCHRSI_OVERSOLD_CROSS_UP', 'PSAR_BUY', 'BB_LOWER_CROSS_UP', 'BB_MIDDLE_CROSS_UP', 'BB_UPPER_BREAKOUT', 'VWAP_CROSS_UP', 'ICHIMOKU_TK_CROSS_UP', 'ICHIMOKU_CLOUD_BREAKOUT', 'STOCH_K_CROSS_UP', 'STOCH_OVERSOLD_CROSS_UP'];
const DOWN = ['SMA_CROSS_DOWN', 'EMA_CROSS_DOWN', 'SUPERTREND_SELL', 'RSI_OVERBOUGHT_CROSS_DOWN', 'MACD_CROSS_DOWN', 'HMA_CROSS_DOWN', 'TEMA_CROSS_DOWN', 'OBV_CROSS_DOWN', 'STOCHRSI_K_CROSS_DOWN',
    'STOCHRSI_OVERBOUGHT_CROSS_DOWN', 'PSAR_SELL', 'BB_UPPER_CROSS_DOWN', 'BB_MIDDLE_CROSS_DOWN', 'BB_LOWER_BREAKDOWN', 'VWAP_CROSS_DOWN', 'ICHIMOKU_TK_CROSS_DOWN', 'ICHIMOKU_CLOUD_BREAKDOWN', 'STOCH_K_CROSS_DOWN', 'STOCH_OVERBOUGHT_CROSS_DOWN'];
const CONFIRM = ['supertrend', 'psar', 'hma', 'tema', 'ema', 'sma', 'rsi', 'macd', 'stochRsi', 'obv', 'bb', 'vwap', 'ichimoku', 'stoch'];
const PRIORITY = [['INDICATOR', 'INDICATOR'], ['GRAPH', 'INDICATOR'], ['INDICATOR', 'GRAPH'], ['GRAPH', 'GRAPH']];
const close = { entry: { mode: 'CANDLE_GREEN_CLOSE' }, exit: { mode: 'CANDLE_RED_CLOSE' } };
const tick = { entry: { mode: 'CANDLE_GREEN_TICK' }, exit: { mode: 'CANDLE_RED_TICK_START' } };
export const RULES = [
    ...UP.map((u, i) => ({ id: `IND ${u} / ${DOWN[i]}`, group: 'indicator', entry: { mode: 'INDICATOR', cond: u }, exit: { mode: 'INDICATOR', cond: DOWN[i] }, uses: [R.indOf(u)] })),
    ...CONFIRM.map((c, i) => ({ id: `CONFIRM ${c} ${PRIORITY[i % 4].join(' / ')}`, group: 'confirm', entry: { mode: 'CONFIRM', priority: PRIORITY[i % 4][0] }, exit: { mode: 'CONFIRM', priority: PRIORITY[i % 4][1] }, confirm: c, max: 8, uses: [c] })),
    ...[...CONFIRM, 'atr', 'volume'].map((f) => ({ id: `FILTER ${f}`, group: 'filter', ...close, filters: [f], uses: [f] })),
    { id: 'FILTER reads forming candle (ema)', group: 'filter', ...tick, filters: ['ema'], filterBar: 'forming', max: 9, uses: ['ema'] },
    { id: 'FILTER reads closed candle (ema)', group: 'filter', ...tick, filters: ['ema'], filterBar: 'closed', max: 9, uses: ['ema'] },
    ...['bar', 'heikin', 'line', 'area', 'baseline', 'histogram', 'mountain', 'step'].map((c) => ({ id: `CHART ${c}`, group: 'chart', ...close, chart: c })),
    { id: 'CHART renko box 1.5', group: 'chart', ...close, chart: 'renko:1.5' },
    { id: 'CHART linebreak 2', group: 'chart', ...close, chart: 'linebreak:2' },
    { id: 'CHART pnf box 1 rev 2', group: 'chart', ...close, chart: 'pnf:1/2' },
    { id: 'MODE green tick / red tick', group: 'mode', ...tick, max: 12 },
    { id: 'MODE green close / red close', group: 'mode', ...close },
    { id: 'MODE no-wick green / no-wick red, tolerance 0', group: 'mode', entry: { mode: 'NOWICK_GREEN_TICK', wick: 0 }, exit: { mode: 'NOWICK_RED_TICK', wick: 0 }, max: 12 },
    { id: 'MODE no-wick, tolerance 0.4', group: 'mode', entry: { mode: 'NOWICK_GREEN_TICK', wick: 0.4 }, exit: { mode: 'NOWICK_RED_TICK', wick: 0.4 }, max: 12 },
    { id: 'MODE buffer 1.5 points (tick)', group: 'mode', ...tick, buffer: 1.5, max: 12 },
    { id: 'MODE same-candle re-entry allowed', group: 'mode', ...tick, sameCandle: true, max: 9 },
    { id: 'MODE re-entry delay 90 s', group: 'mode', ...tick, delaySec: 90 },
    { id: 'MODE max 2 trades a day', group: 'mode', ...tick, max: 2 },
    { id: 'MODE green tick / red close', group: 'mode', entry: tick.entry, exit: close.exit },
    { id: 'MODE green close / red tick', group: 'mode', entry: close.entry, exit: tick.exit }
];

const Y0 = at('09:15', '2026-12-23'), D0 = at('09:15');
export const settingsAt = (ms) => (ms < T.set ? R.DEFAULTS : ms < T.live ? SET2 : { ...SET2, live: true });
// RSI needs a long slow fall and a fast rise to go from under 30 to over 70 inside one phase.
function rsiDay(r) {
    const j = () => (r() - 0.5) * 0.2, up = 1.6 + r(), n = 100;
    let c = 105;
    return Array.from({ length: n }, (_, i) => {
        const m = i - 53; // minutes from 10:08
        const s = m < 0 ? -0.28 : m < 6 ? up : m < 9 ? -up : m < 14 ? -0.5 : (m - 14) % 6 < 3 ? up : -up;
        const o = r05(c);
        c = Math.max(40, c + s + j());
        const q = r05(c);
        return [o, r05(Math.max(o, q) + 0.1 * r()), r05(Math.min(o, q) - 0.1 * r()), q, 1500];
    });
}
// Outer Bollinger bands: a quiet market with one-bar spikes that close outside the band and come back.
function bandDay(r, first) {
    const spikes = { 54: 3, 58: -4.5, 66: 5, 69: -7, 71: 3.6, 77: 8, 79: -11, 82: 12 };
    let c = 100;
    return Array.from({ length: 100 }, (_, i) => {
        const o = r05(c);
        c = 100 + (spikes[i] || 0) * first * (0.8 + 0.5 * r()) + (r() - 0.5) * 0.5;
        const q = r05(c);
        return [o, r05(Math.max(o, q) + 0.1 * r()), r05(Math.min(o, q) - 0.1 * r()), q, 1500];
    });
}
const todayBars = (rule, r) => (rule.id.startsWith('IND RSI') ? rsiDay(r) : /BB_LOWER_CROSS_UP|BB_UPPER_BREAKOUT/.test(rule.id) ? bandDay(r, rule.id.includes('BREAKOUT') ? 1 : -1) : day(D0, 100, r, 100));
export function segments(seed, rule) { const r = rng(seed); return [{ t0: Y0, bars: day(Y0, 375, r, 100) }, { t0: D0, bars: todayBars(rule, r) }]; }
function fit(rule, seed) {
    const seg = segments(seed, rule);
    const from = at('10:01');
    const hist = seg.flatMap(toBars).filter((b) => b.t < from).slice(-200);
    const perBar = /tick|CONFIRM|reads|no-wick/.test(rule.id) ? 12 : 4;
    const run = (sAt) => R.simulate({ rule, ticks: sample(seg[1], from, T.square, perBar), hist, settingsAt: sAt, startMs: T.start, stopMs: T.stop, endMs: T.square });
    const tr = run(settingsAt);
    const done = (a, b) => tr.filter((x) => x.entryAt >= a && x.exitAt < b).length;
    if (!tr.length || tr[0].entryAt < T.start + 90_000) return null;
    if (rule.uses && tr.some((x) => [x.entryAt, x.exitAt].some((y) => y && [T.set, T.set2, T.live].some((z) => Math.abs(y - z) < 61_000)))) return null;
    if (rule.max && rule.max < 5) return tr.length === rule.max && seg;
    if (done(T.start, T.set) < 1 || done(T.set2, T.live) < 1 || (rule.uses && done(T.start, T.set) > 6)) return null;
    if (rule.uses?.some((u) => u !== 'vwap')) { // the changed settings must change the trades
        const old = run((ms) => (ms < T.live ? R.DEFAULTS : { ...R.DEFAULTS, live: true })).filter((x) => x.entryAt >= T.set2 && x.entryAt < T.live).map((x) => `${x.entryBar}/${x.exitBar}`).join();
        if (old === tr.filter((x) => x.entryAt >= T.set2 && x.entryAt < T.live).map((x) => `${x.entryBar}/${x.exitBar}`).join()) return null;
    }
    return seg;
}

if (!isMainThread) {
    const { idx } = workerData;
    for (const i of idx) {
        let seg = null, seed = 0;
        for (let k = 1; k <= 4000 && !seg; k += 1) { seed = i * 10_000 + k; seg = fit(RULES[i], seed); }
        parentPort.postMessage({ i, seed, seg, ms: performance.now() });
    }
} else if (process.argv[1]?.endsWith('cases.mjs')) {
    const out = fs.existsSync(process.argv[2]) ? JSON.parse(fs.readFileSync(process.argv[2], 'utf8')) : [], N = 4; // keeps cases that already have a path
    await Promise.all(Array.from({ length: N }, (_, w) => new Promise((res, rej) => {
        const wk = new Worker(new URL(import.meta.url), { workerData: { idx: RULES.map((_, i) => i).filter((i) => !out[i]?.segments).filter((_, k) => k % N === w) } });
        wk.on('message', (m) => {
            out[m.i] = { rule: RULES[m.i], seed: m.seed, segments: m.seg };
            console.log(m.seg ? 'ok ' : 'NO ', RULES[m.i].id, 'tries', m.seed % 10_000);
            fs.writeFileSync(process.argv[2], JSON.stringify(out));
        });
        wk.on('error', rej); wk.on('exit', res);
    })));
    fs.writeFileSync(process.argv[2], JSON.stringify(out));
    console.log(out.filter((x) => x?.segments).length, 'of', RULES.length, 'cases have a path');
}
