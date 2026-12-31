// Algo 1: timeframe, fresh indicator turns, "both", live tick or candle close:
//   node --import ./e2e/checks/at11.mjs e2e/checks/algo1turns.mjs [part ...]
import { start, check, finish, sleep, RULE, strike, opt } from './algoworld.mjs';
const Base = globalThis.Date; let skew = 0;
globalThis.Date = class extends Base { constructor(...a) { if (a.length) super(...a); else super(Base.now() + skew); } static now() { return Base.now() + skew; } };
const FIVE = 300_000; const S = 'AAA-EQ';
/** Jumps to 2 s after the start of the next candle; the app's own clock closes the old one. */
const next = async (ms = FIVE) => { skew += ms - (Date.now() % ms) + 2000; await sleep(1500); };
/** 60 closed five-minute candles that fall (Supertrend red) or rise (green) to `end`. */
const bars = (dir, end = 100) => { const first = Math.floor(Date.now() / FIVE) * 300; return Array.from({ length: 60 }, (_, i) => { const back = 60 - i; const close = end - dir * (back - 1); const open = close - dir; return { time: first - back * 300, open, close, high: Math.max(open, close) + 0.1, low: Math.min(open, close) - 0.1, volume: 10 }; }); };
const world = async (dir, rule, more = {}) => { await next(); const w = await start({ rules: [{ ...RULE, timeframe: 'FIVE_MINUTE', ...rule }], ...more }); w.candles.seedFromHistory(S, 'FIVE_MINUTE', bars(dir)); w.candles.startCloseClock(100); return w; };
const ST = (timing = 'TICK') => ({ entryTrigger: { mode: 'INDICATOR', indicatorCondition: 'SUPERTREND_BUY', timing }, exitTrigger: { mode: 'INDICATOR', indicatorCondition: 'SUPERTREND_SELL', timing } });
const both = (exitLogic = 'OR') => ({ confirmIndicator: 'supertrend', exitLogic, entryTrigger: { mode: 'INDICATOR_CANDLE_CONFIRM' }, exitTrigger: { mode: 'RISK_ONLY' } });
const ticks = async (w, ...prices) => { const n = []; for (const p of prices) { await w.tick(S, p); n.push(w.log().length); } return n; };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const info = (w, n) => ({ n, log: w.log(), d: w.decisions.slice(-4).map((d) => [d.action, d.reason]), leg: w.leg('r1') });
const parts = {
    async live() {
        const w = await world(-1, ST()); const n = await ticks(w, 100, 100.5, 120, 121, 80, 81, 130);
        check('indicator only, live: buy on the tick that turns it green, sell on the tick that turns it red, buy again at once', same(n, [0, 0, 1, 1, 2, 2, 3]) && w.log()[0][3] === 120.05 && w.log()[1][3] === 79.95 && w.log()[2][3] === 130.05, info(w, n));
    },
    async already() {
        const w = await world(1, ST()); const n = await ticks(w, 100, 101, 105); await next(); n.push(...await ticks(w, 106, 107)); const none = n.slice();
        n.push(...await ticks(w, 70, 140)); check('already green: no entry, also not on the next candle; only after red and green again', same(none, [0, 0, 0, 0, 0]) && same(n.slice(5), [0, 1]), info(w, n));
    },
    async close() {
        const w = await world(-1, ST('CLOSE')); const n = await ticks(w, 100, 120, 90, 121); await next(); n.push(w.log().length); const at = w.rows[0];
        n.push(...await ticks(w, 122, 60, 119)); await next(); n.push(w.log().length); n.push(...await ticks(w, 119, 50)); const open = w.log().length; await next(); n.push(w.log().length);
        check('indicator only, candle close: buys and sells only when the five-minute candle closed', same(n, [0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 2]) && open === 1 && at?.fillPrice === 121.05, info(w, n));
    },
    async both() {
        const w = await world(-1, both()); await ticks(w, 100); await next(); const n = await ticks(w, 130, 125, 131, 132);
        check('both: turned green but the candle is red: no entry; green as well: entry', same(n, [0, 0, 1, 1]), info(w, n));
        const v = await world(1, both()); const m = await ticks(v, 100, 101, 102); check('both: green candle but the indicator was green already: no entry', same(m, [0, 0, 0]), info(v, m));
    },
    async bothClose() {
        const r = both(); r.entryTrigger.timing = 'CLOSE'; const w = await world(-1, r); const n = await ticks(w, 100, 130); await next(); n.push(w.log().length); check('both, candle close: entry when it closes', same(n, [0, 0, 1]), info(w, n));
    },
    async timeframes() {
        await next(); const w = await start({ rules: [{ ...RULE, timeframe: 'ONE_MINUTE' }, { ...RULE, id: 'r2', timeframe: 'FIVE_MINUTE' }] }); await ticks(w, 100, 101); const first = [!!w.open('r1'), !!w.open('r2')];
        await next(60_000); await ticks(w, 100.8, 100.5); const then = [!!w.open('r1'), !!w.open('r2')]; await ticks(w, 99); const last = [!!w.open('r1'), !!w.open('r2')];
        check('two rules on one contract, 1 and 5 minutes: each follows its own candle', same([first, then, last], [[true, true], [false, true], [false, false]]), { first, then, last, log: w.log() });
    },
    async exitTurn() {
        const r = { entryTrigger: { mode: 'CANDLE_GREEN_TICK' }, exitTrigger: { mode: 'INDICATOR', indicatorCondition: 'SUPERTREND_SELL' }, maxEntriesPerDay: 1 };
        const w = await world(-1, r); const n = await ticks(w, 100, 100.5, 100.6, 130, 131); check('bought while the indicator is red: not sold at once', same(n, [0, 1, 1, 1, 1]), info(w, n));
        await next(); await ticks(w, 131); const kept = w.candles.getHistory?.(S, 'FIVE_MINUTE') || w.candles.candleHistory.get(`${S}:FIVE_MINUTE`); await w.stop();
        const v = await start({ from: w }); v.candles.seedFromHistory(S, 'FIVE_MINUTE', kept); const m = await ticks(v, 131, 60); check('green meanwhile, then a restart: sold when it turns red', same(m, [1, 2]), info(v, m));
    },
    async mirror() {
        await next(); const w = await start({ rules: [{ ...RULE, ...strike(), signalSource: 'SPOT', timeframe: 'FIVE_MINUTE', ...ST() }] }); w.candles.seedFromHistory('Nifty 50', 'FIVE_MINUTE', bars(1, 25410)); const [CE, PE] = [opt(25400, 'CE'), opt(25400, 'PE')];
        await sleep(1020); await w.tick('Nifty 50', 25410); await sleep(1020); await w.tick(CE, 120); await w.tick(PE, 90); await w.tick('Nifty 50', 25411); const none = w.log().length;
        await w.tick('Nifty 50', 25395); const pe = [!!w.open('r1:CE'), !!w.open('r1:PE')]; await w.tick('Nifty 50', 25440); const ce = [!!w.open('r1:CE'), !!w.open('r1:PE')];
        check('index candles: turned red buys the PE, turned green sells it and buys the CE', none === 0 && same([pe, ce], [[false, true], [true, false]]), { none, pe, ce, ...info(w) });
    },
    async noWickClose() {
        const w = await world(-1, { entryTrigger: { mode: 'NOWICK_GREEN_TICK', timing: 'CLOSE' }, exitTrigger: { mode: 'NOWICK_RED_TICK', timing: 'TICK' } }); const n = await ticks(w, 100, 101, 102); await next(); n.push(w.log().length); n.push(...await ticks(w, 102, 101)); check('no wick: entry at the close, exit live', same(n, [0, 0, 0, 1, 1, 2]), info(w, n));
    },
    async startTime() {
        const w = await world(-1, { entryTrigger: { mode: 'IMMEDIATE' }, exitTrigger: { mode: 'CANDLE_RED_TICK_START' } }); await ticks(w, 100); await sleep(1020); const n = await ticks(w, 100.1, 99, 98); check('start time: buys again without a delay', same(n, [1, 2, 3]), info(w, n));
    },
    async saved() {
        await next(); const w = await start(); const s = await w.algo1.saveRule({ ...RULE, timeframe: 'SIX_MINUTE', reentryDelaySec: 30, allowSameCandleReentry: false, exitTrigger: { mode: 'INDICATOR', timing: 'x' } });
        check('an old or wrong rule is stored clean', s.timeframe === 'ONE_MINUTE' && !('reentryDelaySec' in s) && !('allowSameCandleReentry' in s) && s.entryTrigger.timing === 'TICK' && s.exitTrigger.timing === 'TICK', s);
    }
};
// One after the other: they share the clock.
const wanted = process.argv.slice(2);
for (const [k, run] of Object.entries(parts)) if (!wanted.length || wanted.includes(k)) await run().catch((e) => check(k, false, e.stack));
finish();
