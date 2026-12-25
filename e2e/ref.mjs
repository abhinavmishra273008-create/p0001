// Independent reference: textbook indicator formulas and rule logic written only for the tests
// (nothing imported from the app), so the app's trades can be judged against a second opinion.
// Bars are { t, o, h, l, c, v } with t = bar start in ms.

const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const win = (a, i, n) => (i - n + 1 < 0 ? null : a.slice(i - n + 1, i + 1));
const roll = (a, n, f) => a.map((_, i) => { const w = win(a, i, n); return w && w.every((x) => x != null) ? f(w) : null; });

export const sma = (a, n) => roll(a, n, avg);
export const wma = (a, n) => roll(a, n, (w) => w.reduce((s, x, i) => s + x * (i + 1), 0) / ((n * (n + 1)) / 2));
export function ema(a, n) {
    const out = a.map(() => null);
    const first = a.findIndex((x) => x != null);
    if (first < 0 || a.length < first + n) return out;
    let e = avg(a.slice(first, first + n));
    out[first + n - 1] = e;
    for (let i = first + n; i < a.length; i += 1) { e += (a[i] - e) * (2 / (n + 1)); out[i] = e; }
    return out;
}
export function wilder(a, n) { // running average used by RSI / ATR
    const out = a.map(() => null);
    if (a.length < n) return out;
    let m = avg(a.slice(0, n));
    out[n - 1] = m;
    for (let i = n; i < a.length; i += 1) { m += (a[i] - m) / n; out[i] = m; }
    return out;
}
export function rsi(c, n) {
    const d = c.slice(1).map((x, i) => x - c[i]);
    const up = wilder(d.map((x) => Math.max(x, 0)), n);
    const dn = wilder(d.map((x) => Math.max(-x, 0)), n);
    return [null, ...up.map((u, i) => (u == null ? null : dn[i] === 0 ? 100 : 100 * u / (u + dn[i])))];
}
export function atr(b, n) {
    return wilder(b.map((x, i) => (i ? Math.max(x.h, b[i - 1].c) - Math.min(x.l, b[i - 1].c) : x.h - x.l)), n);
}
export function supertrend(b, n, m) { // +1 up / -1 down per bar
    const a = atr(b, n);
    let up, dn, dir = null;
    return b.map((x, i) => {
        if (a[i] == null) return null;
        const mid = (x.h + x.l) / 2;
        const pc = b[i - 1]?.c;
        const u = mid + m * a[i], l = mid - m * a[i];
        if (dir == null) { up = u; dn = l; dir = 1; return dir; }
        up = u < up || pc > up ? u : up;
        dn = l > dn || pc < dn ? l : dn;
        dir = dir === 1 ? (x.c < dn ? -1 : 1) : (x.c > up ? 1 : -1);
        return dir;
    });
}
export function psar(b, step, inc, max) { // +1 dots below price / -1 above
    if (b.length < 2) return b.map(() => null);
    let dir = b[1].c >= b[0].c ? 1 : -1;
    let sar = dir === 1 ? Math.min(b[0].l, b[1].l) : Math.max(b[0].h, b[1].h);
    let ep = dir === 1 ? Math.max(b[0].h, b[1].h) : Math.min(b[0].l, b[1].l);
    let af = step;
    const out = [null, dir];
    for (let i = 2; i < b.length; i += 1) {
        let s = sar + af * (ep - sar);
        s = dir === 1 ? Math.min(s, b[i - 1].l, b[i - 2].l) : Math.max(s, b[i - 1].h, b[i - 2].h);
        const flip = dir === 1 ? b[i].l < s : b[i].h > s;
        if (flip) { dir = -dir; s = ep; ep = dir === 1 ? b[i].h : b[i].l; af = step; }
        else if (dir === 1 ? b[i].h > ep : b[i].l < ep) { ep = dir === 1 ? b[i].h : b[i].l; af = Math.min(max, af + inc); }
        sar = s;
        out.push(dir);
    }
    return out;
}
const mid = (b, i, n) => (i < n - 1 ? null : (Math.max(...b.slice(i - n + 1, i + 1).map((x) => x.h)) + Math.min(...b.slice(i - n + 1, i + 1).map((x) => x.l))) / 2);

export const DEFAULTS = {
    sma: { p1: 20, p2: 50, two: false }, ema: { p1: 21, p2: 50, two: false }, supertrend: { n: 10, m: 3 }, rsi: { n: 14, ob: 70, os: 30 },
    macd: { f: 12, s: 26, g: 9 }, hma: { n: 9 }, tema: { n: 9 }, obv: { n: 20 }, stochRsi: { r: 14, s: 14, k: 3, d: 3, ob: 80, os: 20 },
    psar: { s: 0.02, i: 0.02, m: 0.2 }, bb: { n: 20, m: 2 }, vwap: {}, ichimoku: { t: 9, k: 26, b: 52, d: 26 }, stoch: { k: 14, d: 3, ob: 80, os: 20 },
    atr: { n: 14, min: 0 }, volume: { n: 20 }, live: false
};

const istDay = (ms) => Math.floor((ms + 19_800_000) / 86_400_000);
/** The two lines an indicator compares on the last two bars: { a: [prev, now], b: [prev, now] } plus extra levels. */
export function lines(ind, bars, set = DEFAULTS) {
    const p = set[ind];
    const c = bars.map((x) => x.c);
    const last2 = (a) => [a.at(-2) ?? null, a.at(-1) ?? null];
    switch (ind) {
        case 'sma': case 'ema': {
            const f = ind === 'sma' ? sma : ema;
            return p.two ? { a: last2(f(c, p.p1)), b: last2(f(c, p.p2)) } : { a: last2(c), b: last2(f(c, p.p1)) };
        }
        case 'supertrend': return { trend: last2(supertrend(bars, p.n, p.m)) };
        case 'psar': return { trend: last2(psar(bars, p.s, p.i, p.m)) };
        case 'rsi': return { a: last2(rsi(c, p.n)), b: [50, 50], os: p.os, ob: p.ob };
        case 'macd': {
            const f = ema(c, p.f), s = ema(c, p.s);
            const m = f.map((x, i) => (x == null || s[i] == null ? null : x - s[i]));
            return { a: last2(m), b: last2(ema(m, p.g)) };
        }
        case 'hma': {
            const h = wma(c, Math.floor(p.n / 2)), w = wma(c, p.n);
            return { a: last2(c), b: last2(wma(h.map((x, i) => (x == null || w[i] == null ? null : 2 * x - w[i])), Math.round(Math.sqrt(p.n)))) };
        }
        case 'tema': {
            const e1 = ema(c, p.n), e2 = ema(e1, p.n), e3 = ema(e2, p.n);
            return { a: last2(c), b: last2(e3.map((x, i) => (x == null ? null : 3 * (e1[i] - e2[i]) + x))) };
        }
        case 'obv': {
            let s = 0;
            const o = bars.map((x, i) => (s += i ? Math.sign(x.c - bars[i - 1].c) * x.v : 0));
            return { a: last2(o), b: last2(ema(o, p.n)) };
        }
        case 'stochRsi': {
            const r = rsi(c, p.r);
            const raw = roll(r, p.s, (w) => (Math.max(...w) === Math.min(...w) ? null : 100 * (w.at(-1) - Math.min(...w)) / (Math.max(...w) - Math.min(...w))));
            for (let i = 1; i < raw.length; i += 1) if (raw[i] == null && r[i] != null) raw[i] = raw[i - 1]; // flat RSI: keep the last value
            const k = sma(raw, p.k);
            return { a: last2(k), b: last2(sma(k, p.d)), os: p.os, ob: p.ob };
        }
        case 'bb': {
            const m = sma(c, p.n);
            const sd = roll(c, p.n, (w) => { const q = avg(w); return Math.sqrt(avg(w.map((x) => (x - q) ** 2))); });
            return { a: last2(c), b: last2(m), up: last2(m.map((x, i) => (x == null ? null : x + p.m * sd[i]))), low: last2(m.map((x, i) => (x == null ? null : x - p.m * sd[i]))) };
        }
        case 'vwap': {
            let day, pv = 0, vol = 0;
            const w = bars.map((x) => {
                if (istDay(x.t) !== day) { day = istDay(x.t); pv = 0; vol = 0; }
                if (!x.v) return null;
                pv += x.v * (x.h + x.l + x.c) / 3; vol += x.v;
                return pv / vol;
            });
            return { a: last2(c), b: last2(w) };
        }
        case 'ichimoku': {
            const n = bars.length - 1;
            const at = (i) => {
                const j = i - p.d;
                const t = mid(bars, j, p.t), k = mid(bars, j, p.k), s = mid(bars, j, p.b);
                return t == null || k == null || s == null ? null : [Math.max((t + k) / 2, s), Math.min((t + k) / 2, s)];
            };
            return { a: [mid(bars, n - 1, p.t), mid(bars, n, p.t)], b: [mid(bars, n - 1, p.k), mid(bars, n, p.k)], price: last2(c), cloud: [at(n - 1), at(n)] };
        }
        case 'stoch': {
            const k = bars.map((x, i) => {
                if (i < p.k - 1) return null;
                const w = bars.slice(i - p.k + 1, i + 1), hi = Math.max(...w.map((y) => y.h)), lo = Math.min(...w.map((y) => y.l));
                return hi === lo ? 50 : 100 * (x.c - lo) / (hi - lo);
            });
            return { a: last2(k), b: last2(sma(k, p.d)), os: p.os, ob: p.ob };
        }
        default: throw new Error(ind);
    }
}

const NOISE = 1e-9; // two equal lines (StochRSI K and D both 0) can differ by a rounding error: that is no crossing
const up = (a, b) => a.concat(b).every((x) => x != null) && a[0] <= b[0] + NOISE && a[1] > b[1] + NOISE;
const down = (a, b) => a.concat(b).every((x) => x != null) && a[0] >= b[0] - NOISE && a[1] < b[1] - NOISE;
const flip = (t, to) => t[0] === -to && t[1] === to;
const same = (x) => [x, x];

const IND_OF = [['STOCHRSI', 'stochRsi'], ['STOCH', 'stoch'], ['SMA', 'sma'], ['EMA', 'ema'], ['SUPERTREND', 'supertrend'], ['RSI', 'rsi'], ['MACD', 'macd'],
    ['HMA', 'hma'], ['TEMA', 'tema'], ['OBV', 'obv'], ['PSAR', 'psar'], ['BB', 'bb'], ['VWAP', 'vwap'], ['ICHIMOKU', 'ichimoku']];
export const indOf = (cond) => IND_OF.find(([p]) => cond.startsWith(`${p}_`))[1];

/** Did the named condition happen on the last bar? */
export function condition(name, bars, set = DEFAULTS) {
    const x = lines(indOf(name), bars, set);
    switch (name) {
        case 'SUPERTREND_BUY': case 'PSAR_BUY': return flip(x.trend, 1);
        case 'SUPERTREND_SELL': case 'PSAR_SELL': return flip(x.trend, -1);
        case 'RSI_OVERSOLD_CROSS_UP': case 'STOCHRSI_OVERSOLD_CROSS_UP': case 'STOCH_OVERSOLD_CROSS_UP': return up(x.a, same(x.os));
        case 'RSI_OVERBOUGHT_CROSS_DOWN': case 'STOCHRSI_OVERBOUGHT_CROSS_DOWN': case 'STOCH_OVERBOUGHT_CROSS_DOWN': return down(x.a, same(x.ob));
        case 'BB_LOWER_CROSS_UP': return up(x.a, x.low);
        case 'BB_UPPER_BREAKOUT': return up(x.a, x.up);
        case 'BB_UPPER_CROSS_DOWN': return down(x.a, x.up);
        case 'BB_LOWER_BREAKDOWN': return down(x.a, x.low);
        case 'ICHIMOKU_CLOUD_BREAKOUT': return x.cloud.every(Boolean) && up(x.price, x.cloud.map((e) => e[0]));
        case 'ICHIMOKU_CLOUD_BREAKDOWN': return x.cloud.every(Boolean) && down(x.price, x.cloud.map((e) => e[1]));
        default: return /_UP$/.test(name) ? up(x.a, x.b) : down(x.a, x.b);
    }
}

/** +1 bullish / -1 bearish / 0 neither, on the last bar. */
export function state(ind, bars, set = DEFAULTS) {
    const x = lines(ind, bars, set);
    if (x.trend) return x.trend[1] ?? 0;
    if (ind === 'ichimoku') return !x.cloud[1] ? 0 : x.price[1] > x.cloud[1][0] ? 1 : x.price[1] < x.cloud[1][1] ? -1 : 0;
    return x.a[1] == null || x.b[1] == null ? 0 : Math.sign(x.a[1] - x.b[1]);
}

/** Entry filter on the last bar (buy side). `forming`: the last bar is still being built. */
export function filterOk(ind, bars, set, forming) {
    if (ind === 'atr') { const a = atr(bars, set.atr.n).at(-1); return a != null && a >= set.atr.min; }
    if (ind === 'volume') {
        const b = forming ? bars.slice(0, -1) : bars;
        const m = sma(b.map((x) => x.v), set.volume.n).at(-1);
        return m != null && b.at(-1).v > m;
    }
    return state(ind, bars, set) === 1;
}

export function heikin(bars) {
    let o, c;
    return bars.map((x, i) => {
        const nc = (x.o + x.h + x.l + x.c) / 4;
        const no = i ? (o + c) / 2 : (x.o + x.c) / 2;
        o = no; c = nc;
        return { t: x.t, o: no, c: nc, h: Math.max(x.h, no, nc), l: Math.min(x.l, no, nc), v: x.v };
    });
}
// Price-driven charts: only the colour of the newest brick / line / column matters to a candle rule.
function renkoSide(c, box) {
    let hi = Math.floor(c[0] / box + 1e-9) * box, lo = hi, side = 0;
    for (const x of c) {
        while (x >= hi + box - 1e-9) { lo = hi; hi += box; side = 1; }
        while (x <= lo - box + 1e-9) { hi = lo; lo -= box; side = -1; }
    }
    return side;
}
function lineBreakSide(bars, n) {
    const out = [];
    for (const x of bars) {
        const l = out.at(-1);
        if (!l) { if (x.c !== bars[0].o) out.push([bars[0].o, x.c]); continue; }
        const last = out.slice(-n), top = Math.max(...last.flat()), bot = Math.min(...last.flat());
        if (l[1] > l[0]) { if (x.c > l[1]) out.push([l[1], x.c]); else if (x.c < bot) out.push([l[0], x.c]); }
        else if (x.c < l[1]) out.push([l[1], x.c]); else if (x.c > top) out.push([l[0], x.c]);
    }
    const l = out.at(-1);
    return l ? Math.sign(l[1] - l[0]) : 0;
}
function pnfSide(c, box, rev) {
    const dn = (x) => Math.floor(x / box + 1e-9) * box, up2 = (x) => Math.ceil(x / box - 1e-9) * box;
    let side = 0, hi = dn(c[0]), lo = hi;
    for (const x of c) {
        if (side >= 0 && x >= hi + box - 1e-9) { side = 1; hi = dn(x); }
        else if (side <= 0 && x <= lo - box + 1e-9) { side = -1; lo = up2(x); }
        else if (side === 1 && x <= hi - rev * box + 1e-9) { side = -1; lo = up2(x); }
        else if (side === -1 && x >= lo + rev * box - 1e-9) { side = 1; hi = dn(x); }
    }
    return side;
}
/** Green / red / flat of the last bar for a chart type; line-type charts compare with the previous close. */
export function colour(bars, chart = 'candle', buf = 0) {
    if (chart.startsWith('renko:')) return renkoSide(bars.map((x) => x.c), +chart.slice(6));
    if (chart.startsWith('linebreak:')) return lineBreakSide(bars, +chart.slice(10));
    if (chart.startsWith('pnf:')) return pnfSide(bars.map((x) => x.c), ...chart.slice(4).split('/').map(Number));
    const b = chart === 'heikin' ? heikin(bars) : bars;
    const x = b.at(-1);
    const ref = ['line', 'area', 'baseline', 'histogram', 'mountain', 'step'].includes(chart) ? b.at(-2)?.c : x.o;
    const d = x.c - ref;
    return d > buf + 1e-9 ? 1 : d < -buf - 1e-9 ? -1 : 0;
}

/** Trades a rule should make, tick by tick. ticks: [{ at, et, p, vol }]; hist: past bars. */
export function simulate({ rule, ticks, hist, settingsAt = () => DEFAULTS, startMs, stopMs, endMs = Infinity }) {
    const bars = hist.slice();
    const trades = [];
    let pos = null, exitBar = null, exitAt = 0, lastVol = null, cur = null, crossIn = null, crossOut = null;
    const { entry, exit } = rule;
    const fires = (side, series, isClose, set) => {
        const r = side === 'in' ? entry : exit;
        const want = side === 'in' ? 1 : -1;
        if (r.mode === 'INDICATOR') return (isClose || set.live) && condition(r.cond, series, set);
        if (r.mode === 'CONFIRM') {
            const i = state(rule.confirm, series, set) === want;
            const c = colour(series, rule.chart, rule.buffer) === want;
            return side === 'in' ? i && c : { AND: i && c, OR: i || c, INDICATOR_ONLY: i, CANDLE_ONLY: c }[rule.logic];
        }
        const onClose = /CLOSE/.test(r.mode);
        if (r.mode === 'NONE' || onClose !== isClose) return false;
        if (colour(series, rule.chart, rule.buffer) !== want) return false;
        if (!/NOWICK/.test(r.mode)) return true;
        const x = series.at(-1), tol = (r.wick || 0) + 1e-9;
        return want === 1 ? x.o - x.l <= tol && x.h - x.c <= tol : x.h - x.o <= tol && x.c - x.l <= tol;
    };
    const onEvent = (series, isClose, at, px) => {
        if (at >= endMs) return;
        const set = settingsAt(at);
        const bar = series.at(-1).t;
        if (pos) {
            const crossUsed = exit.mode === 'INDICATOR' && crossOut === bar;
            if (!crossUsed && fires('out', series, isClose, set)) {
                Object.assign(pos, { exitAt: at, exitBar: bar, exitPx: px, exitOn: isClose ? 'close' : 'tick' });
                pos = null; exitBar = bar; exitAt = at; crossOut = bar;
            }
            return; // never exit and enter on the same event
        }
        if (at < startMs || at >= stopMs || trades.length >= (rule.max || Infinity)) return;
        if (exitBar === bar && !rule.sameCandle) return;
        if (exitAt && at < exitAt + (rule.delaySec || 0) * 1000) return;
        if (entry.mode === 'INDICATOR' && crossIn === bar) return;
        if (!fires('in', series, isClose, set)) return;
        const fb = rule.filterBar === 'closed' && !isClose ? series.slice(0, -1) : series;
        if ((rule.filters || []).some((f) => !filterOk(f, fb, set, !isClose && rule.filterBar !== 'closed'))) return;
        pos = { entryAt: at, entryBar: bar, entryPx: px, entryOn: isClose ? 'close' : 'tick' };
        crossIn = bar;
        trades.push(pos);
    };
    const closeBar = (at) => { bars.push(cur); onEvent(bars, true, at, cur.c); cur = null; };
    for (const k of ticks) {
        const m = Math.floor(k.et / 60_000) * 60_000;
        if (cur && m > cur.t) closeBar(cur.t + 60_250);
        const dv = lastVol == null ? 0 : Math.max(0, k.vol - lastVol);
        lastVol = Math.max(lastVol ?? 0, k.vol);
        if (!cur) cur = { t: m, o: k.p, h: k.p, l: k.p, c: k.p, v: dv };
        else if (k.p === cur.c && dv === 0) continue; // same price, nothing traded: no new information, so no event
        else { cur.h = Math.max(cur.h, k.p); cur.l = Math.min(cur.l, k.p); cur.c = k.p; cur.v += dv; }
        onEvent([...bars, cur], false, k.at, k.p);
    }
    return trades;
}

/** Open interest the fake broker reports for a contract (different for each, so PCR and max pain mean something). */
export const oiOf = (token) => 20_000 + (Number(token) * 7919) % 90_000;
/** Black-Scholes delta (rate 7 %), by numerical integration of the normal curve. */
export function bsDelta(spot, strike, expiry, type, sigma, now = Date.now()) {
    const years = Math.max(0.001, (Date.parse(`${expiry.slice(0, 2)} ${expiry.slice(2, 5)} ${expiry.slice(5)} 00:00 GMT+0530`) - now) / (365 * 86_400_000));
    const d1 = (Math.log(spot / strike) + (0.07 + sigma * sigma / 2) * years) / (sigma * Math.sqrt(years));
    const N = 400, h = d1 / N, f = (x) => Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI);
    let sum = f(0) + f(d1); for (let i = 1; i < N; i += 1) sum += f(i * h) * (i % 2 ? 4 : 2);
    const cdf = 0.5 + sum * h / 3;
    return type === 'CE' ? cdf : cdf - 1;
}
