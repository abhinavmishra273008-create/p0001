// Algo 1: timeframe, indicator on the buy side, priority, live tick or candle close:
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
const C = 'INDICATOR_CANDLE_CONFIRM';
/** Graph + indicator: who has priority at the entry and at the exit. */
const prio = (entry, exit, timing = 'TICK') => ({ confirmIndicator: 'supertrend', entryTrigger: { mode: C, priority: entry, timing }, exitTrigger: exit ? { mode: C, priority: exit, timing } : { mode: 'RISK_ONLY' } });
const ticks = async (w, ...prices) => { const n = []; for (const p of prices) { await sleep(3); await w.tick(S, p); n.push(w.log().length); } return n; };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const info = (w, n) => ({ n, log: w.log(), d: w.decisions.slice(-4).map((d) => [d.action, d.reason]), leg: w.leg('r1') });
const parts = {
    async live() {
        const w = await world(-1, ST()); const n = await ticks(w, 100, 100.5, 120, 121, 80, 81, 130);
        check('indicator only, live: buy on the tick that turns it green, sell on the tick that turns it red, buy again at once', same(n, [0, 0, 1, 1, 2, 2, 3]) && w.log()[0][3] === 120.05 && w.log()[1][3] === 79.95 && w.log()[2][3] === 130.05, info(w, n));
    },
    async already() {
        const w = await world(1, ST()); const n = await ticks(w, 100, 101, 70, 71, 140);
        check('green already: buys on the first tick, sells on red, nothing while red', same(n, [1, 1, 2, 2, 3]) && w.log()[0][3] === 100.05, info(w, n));
        const c = await world(1, { entryTrigger: { mode: 'INDICATOR', indicatorCondition: 'SMA_CROSS_UP' }, exitTrigger: { mode: 'RISK_ONLY' } }); const m = await ticks(c, 100);
        check('a cross that happened long ago (price above the SMA): buys on the first tick', same(m, [1]), info(c, m));
        const d = await world(-1, { entryTrigger: { mode: 'INDICATOR', indicatorCondition: 'SMA_CROSS_UP' }, exitTrigger: { mode: 'RISK_ONLY' } }); const k = await ticks(d, 40, 41);
        check('price below the SMA: no entry', same(k, [0, 0]), info(d, k));
    },
    async alreadyClose() {
        const w = await world(1, ST('CLOSE')); const n = await ticks(w, 100, 101); await next(); n.push(w.log().length);
        check('green already, candle close: buys when the candle closes, not before', same(n, [0, 0, 1]), info(w, n));
    },
    async afterStop() {
        const w = await world(1, prio('INDICATOR'), { settings: { sl_enabled: true, sl_points: 2 } }); const n = await ticks(w, 100, 98, 98.5, 99);
        check('a stop loss stops the rule: not bought again although still green', same(n, [1, 2, 2, 2]) && w.log()[1][4] === 'SL_HIT' && w.leg('r1') === 'DISABLED', info(w, n));
        await w.stop(); const v = await start({ from: w }); const [rule] = v.algo1.getStatus().rules; check('still stopped after a restart', rule.enabled === false && rule.stoppedByLoss === true, rule);
        const u = await v.algo1.saveRule({ ...rule, enabled: true }); check('switched ON: trades again', u.enabled && !('stoppedByLoss' in u) && v.leg('r1') === 'SCANNING_GREEN_ENTRY', { u, leg: v.leg('r1') });
    },
    async sides() {
        const [CE, PE] = [opt(25400, 'CE'), opt(25400, 'PE')]; const rule = { ...RULE, ...strike({ mode: 'EXACT_STRIKE', strikePrice: 25400 }), signalSource: 'CONTRACT', exitTrigger: { mode: 'RISK_ONLY' } };
        const go = async (risk) => { const w = await start({ settings: risk, rules: [rule] }); for (const [s, p] of [[CE, 100], [PE, 90], [CE, 101], [PE, 91]]) await w.tick(s, p); return w; };
        const held = (w) => [!!w.open('r1:CE'), !!w.open('r1:PE')]; const now = (w) => w.algo1.getStatus().rules[0]; const reasons = (w) => w.log().filter((x) => x[1] === 'SELL').map((x) => [x[0], x[4]]);
        const w = await go({ sl_enabled: true, sl_points: 5 }); await w.tick(CE, 90); for (const p of [92, 95, 99]) { await w.tick(CE, p); await w.tick(PE, p); }
        check('stop loss of the CE: only the CE is sold and stops, the PE goes on', same([held(w), reasons(w), now(w).stoppedSides, now(w).enabled, w.leg('r1:CE')], [[false, true], [['r1:CE', 'SL_HIT']], ['CE'], true, 'STOPPED_BY_LOSS']), info(w));
        await w.algo1.saveRule({ ...rule, lots: 1 }); await w.tick(CE, 100); await w.tick(CE, 101); check('saving the rule does not start the CE again', !w.open('r1:CE') && same(now(w).stoppedSides, ['CE']), now(w));
        await w.stop(); const v = await start({ from: w }); check('the CE is still stopped after a restart, the PE still open', v.leg('r1:CE') === 'STOPPED_BY_LOSS' && !!v.open('r1:PE'), { ce: v.leg('r1:CE'), pe: v.leg('r1:PE') });
        await v.algo1.saveRule({ ...now(v), enabled: false }); await v.algo1.saveRule({ ...now(v), enabled: true }); await v.tick(CE, 100); await v.tick(CE, 103); check('rule OFF and ON: the CE trades again', !!v.open('r1:CE') && !now(v).stoppedSides, info(v));
        const u = await go({ sl_enabled: true, sl_points: 5 }); await u.tick(CE, 90); await u.tick(PE, 80); check('both sides stopped: the rule is OFF', !now(u).enabled && now(u).stoppedByLoss && same(held(u), [false, false]), now(u));
        const c = await go({ ctc_enabled: true, ctc_trigger_points: 10, ctc_lock_points: 2 }); await c.tick(CE, 112); await c.tick(PE, 80); await c.tick(CE, 103); check('cost-to-cost of the CE does not look at the PE', same([held(c), reasons(c), now(c).enabled], [[false, true], [['r1:CE', 'CTC_COST_EXIT']], true]), info(c));
        const l = await go({ pl_enabled: true, pl_trigger_amount: 500, pl_lock_amount: 300 }); const lot = l.open('r1:PE').quantity; await l.tick(PE, 91 + Math.ceil(520 / lot)); await l.tick(CE, 60); await l.tick(PE, 91 + Math.floor(290 / lot)); check('profit lock of the PE does not look at the CE', same([held(l), reasons(l)], [[true, false], [['r1:PE', 'PROFIT_LOCK_EXIT']]]), info(l));
    },
    async maxHits() {
        const [CE, PE] = [opt(25400, 'CE'), opt(25400, 'PE')]; const rule = { ...RULE, ...strike({ mode: 'EXACT_STRIKE', strikePrice: 25400 }), signalSource: 'CONTRACT', entryTrigger: { mode: 'CANDLE_GREEN_TICK' }, exitTrigger: { mode: 'RISK_ONLY' } };
        const go = async (more = {}) => { const w = await start({ settings: { sl_enabled: true, sl_points: 5, csl_enabled: true, csl_max_count: 2, ...more }, rules: [rule] }); for (const [s, p] of [[CE, 100], [PE, 100], [CE, 101], [PE, 101]]) await w.tick(s, p); return w; };
        const hits = (w) => w.risk.getStatus().legSlHits;
        const w = await go(); await w.tick(CE, 95); await w.tick(PE, 95); const one = { ...hits(w) }; await w.tick(CE, 102); const again = !!w.open('r1:CE'); await w.tick(CE, 90); await w.tick(CE, 103);
        const [r] = w.algo1.getStatus().rules; check('Max SL Hits 2: one hit on each side stops nothing, the second of the CE stops the CE only, the account is not halted', same(one, { 'r1:CE': 1, 'r1:PE': 1 }) && again && !w.open('r1:CE') && same(r.stoppedSides, ['CE']) && !w.risk.halted, { one, again, r: r.stoppedSides, halted: w.risk.haltReason, log: w.log() });
        await w.tick(PE, 102); check('the PE still trades', !!w.open('r1:PE'), info(w));
        const v = await go({ ctc_enabled: true, ctc_trigger_points: 10, ctc_lock_points: 5 }); await v.tick(CE, 95); await v.tick(PE, 95); await v.tick(CE, 102); await v.tick(CE, 115); await v.tick(CE, 105); check('a trade with profit resets the count of its own side only', same(hits(v), { 'r1:PE': 1 }), { h: hits(v), log: v.log() });
    },
    async close() {
        const w = await world(-1, ST('CLOSE')); const n = await ticks(w, 100, 120, 90, 121); await next(); n.push(w.log().length); const at = w.rows[0];
        n.push(...await ticks(w, 122, 60, 119)); await next(); n.push(w.log().length); n.push(...await ticks(w, 119, 50)); const open = w.log().length; await next(); n.push(w.log().length);
        check('indicator only, candle close: buys and sells only when the five-minute candle closed', same(n, [0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 2]) && open === 1 && at?.fillPrice === 121.05, info(w, n));
    },
    async priorityIndicator() {
        const w = await world(-1, prio('INDICATOR', 'INDICATOR')); await ticks(w, 100); await next(); const n = await ticks(w, 130, 125, 126, 124, 60, 61, 130);
        check('priority indicator: buys when it turns although the candle is not green, red candles do not sell, sells when it turns', same(n, [1, 1, 1, 1, 2, 2, 3]), info(w, n));
        const v = await world(1, prio('INDICATOR')); const m = await ticks(v, 100, 101, 102); check('priority indicator: the indicator was green already: buys on the first tick, once', same(m, [1, 1, 1]), info(v, m));
    },
    async priorityGraph() {
        const w = await world(-1, prio('GRAPH', 'GRAPH')); const n = await ticks(w, 100, 100.5, 99.5, 100.6, 130, 101, 99);
        check('priority graph: every candle colour trades, whatever the indicator', same(n, [0, 1, 2, 3, 3, 3, 4]), info(w, n));
        const v = await world(-1, { ...prio('GRAPH'), entryTrigger: { mode: 'CANDLE_GREEN_TICK' }, exitTrigger: { mode: 'CANDLE_RED_TICK_START' } }); const m = await ticks(v, 100, 100.5, 99.5, 100.6, 130, 101, 99);
        check('priority graph is the same as "Graph only"', same(n, m) && same(w.log().map((x) => x[3]), v.log().map((x) => x[3])), { n, m });
    },
    async priorityMixed() {
        const w = await world(-1, { ...prio('GRAPH', 'INDICATOR'), maxEntriesPerDay: 1 }); const n = await ticks(w, 100, 100.5, 99, 130, 129, 60);
        check('entry by the graph, exit by the indicator: red already is no exit, turned red is', same(n, [0, 1, 1, 1, 1, 2]), info(w, n));
        const v = await world(-1, prio('INDICATOR', 'GRAPH')); const m = await ticks(v, 100, 100.5, 130, 131, 99);
        check('entry by the indicator, exit by the graph', same(m, [0, 0, 1, 1, 2]), info(v, m));
    },
    async priorityClose() {
        const w = await world(-1, prio('INDICATOR', 'GRAPH', 'CLOSE')); const n = await ticks(w, 100, 130); await next(); n.push(w.log().length); n.push(...await ticks(w, 130, 125)); await next(); n.push(w.log().length);
        check('priority, candle close: entry and exit when the candle closes', same(n, [0, 0, 1, 1, 1, 2]), info(w, n));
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
        await sleep(1020); await w.tick('Nifty 50', 25410); await sleep(1020); await w.tick(CE, 120); await w.tick(PE, 90); await w.tick('Nifty 50', 25411); const first = [!!w.open('r1:CE'), !!w.open('r1:PE')];
        await w.tick('Nifty 50', 25395); const pe = [!!w.open('r1:CE'), !!w.open('r1:PE')]; await w.tick('Nifty 50', 25440); const ce = [!!w.open('r1:CE'), !!w.open('r1:PE')];
        check('index candles: green already buys the CE, red sells it and buys the PE, green the other way', same([first, pe, ce], [[true, false], [false, true], [true, false]]), { first, pe, ce, ...info(w) });
    },
    async heikinBoth() {
        const THREE = 180_000; const [CE, PE] = [opt(25400, 'CE'), opt(25400, 'PE')];
        const go = async (dir) => { await next(THREE); const w = await start({ rules: [{ ...RULE, ...strike({ mode: 'EXACT_STRIKE', strikePrice: 25400 }), signalSource: 'CONTRACT', chartType: 'heikin', timeframe: 'THREE_MINUTE', ...prio('INDICATOR', 'INDICATOR') }] });
            const first = Math.floor(Date.now() / THREE) * 180; for (const s of [CE, PE]) w.candles.seedFromHistory(s, 'THREE_MINUTE', bars(dir).map((b, i) => ({ ...b, time: first - (60 - i) * 180 }))); w.candles.startCloseClock(100); return w; };
        const run = async (w, ...prices) => { const n = []; for (const p of prices) { await sleep(3); await w.tick(CE, p); await w.tick(PE, 100); n.push(w.log().map((x) => `${x[0]} ${x[1]}`).join()); } return n; };
        const w = await go(1); const n = await run(w, 100, 101, 103); check('CE + PE, Heikin Ashi, 3 minutes, priority indicator: green already buys both on the first price, once', same(n, Array(3).fill('r1:CE BUY,r1:PE BUY')), info(w, n));
        const v = await go(-1); const m = await run(v, 100, 200, 201, 20); check('the same rule: buys the CE when its Supertrend turns green, sells it when it turns red', same(m, ['', 'r1:CE BUY', 'r1:CE BUY', 'r1:CE BUY,r1:CE SELL']), info(v, m));
    },
    async replayLab() {
        // Made-up prices: the Replay Lab turns a CE + PE rule into one rule per contract.
        const { runRecordingBacktest } = await import('../../backend/src/automation/recordingBacktest.js');
        const [CE, PE] = [opt(25400, 'CE'), opt(25400, 'PE')]; const t0 = Math.floor(Date.now() / 86_400_000) * 86_400_000 - 86_400_000 + 5 * 3_600_000; const list = [];
        for (const [i, [ce, pe]] of [[100, 90], [101, 91], [101, 91], [90, 91], [92, 92], [95, 95], [99, 99]].entries()) for (const [sym, p] of [[CE, ce], [PE, pe]]) list.push({ sym, tok: sym === CE ? '901' : '902', ex: 'NFO', xt: 2, ltp: p, v: i, rt: t0 + i * 1000, et: t0 + i * 1000 });
        const legs = [[CE, 'CE', '901'], [PE, 'PE', '902']].map(([symbol, o, token]) => ({ symbol, opt: o, token, exchange: 'NFO', exchangeType: 2, instrument: { lotSize: 75, name: 'NIFTY', instrumentType: 'OPTIDX', strike: 25400 }, ticks: list.filter((x) => x.sym === symbol) }));
        const r = await runRecordingBacktest({ recording: { day: 'x', legs, indexLegs: [], ticks: list }, algo1Rule: { ...RULE, ...strike({ mode: 'EXACT_STRIKE', strikePrice: 25400 }), exitTrigger: { mode: 'RISK_ONLY' } }, settings: { risk: { sl_enabled: true, sl_points: 5 } } });
        const t = r.algo1.trades.map((x) => [x.symbol, x.exitReason ?? x.reason ?? null]); check('Replay Lab: the stop loss of the CE stops the CE only', same(t, [[CE, 'SL_HIT'], [PE, null]]), { t, trade: r.algo1.trades[0], notes: r.algo1.notes, ev: r.algo1.events.slice(-3) });
    },
    async noWickClose() {
        const w = await world(-1, { entryTrigger: { mode: 'NOWICK_GREEN_TICK', timing: 'CLOSE' }, exitTrigger: { mode: 'NOWICK_RED_TICK', timing: 'TICK' } }); const n = await ticks(w, 100, 101, 102); await next(); n.push(w.log().length); n.push(...await ticks(w, 102, 101)); check('no wick: entry at the close, exit live', same(n, [0, 0, 0, 1, 1, 2]), info(w, n));
    },
    async startTime() {
        const w = await world(-1, { entryTrigger: { mode: 'IMMEDIATE' }, exitTrigger: { mode: 'CANDLE_RED_TICK_START' } }); await ticks(w, 100); await sleep(1020); const n = await ticks(w, 100.1, 99, 98); check('start time: buys again without a delay', same(n, [1, 2, 3]), info(w, n));
    },
    async saved() {
        await next(); const w = await start(); const s = await w.algo1.saveRule({ ...RULE, timeframe: 'SIX_MINUTE', reentryDelaySec: 30, allowSameCandleReentry: false, exitLogic: 'CANDLE_ONLY', exitTrigger: { mode: 'INDICATOR', timing: 'x' } });
        check('an old or wrong rule is stored clean', !('exitLogic' in s) && s.exitTrigger.priority === 'GRAPH' && s.entryTrigger.priority === 'INDICATOR' && s.timeframe === 'ONE_MINUTE' && !('reentryDelaySec' in s) && !('allowSameCandleReentry' in s) && s.entryTrigger.timing === 'TICK' && s.exitTrigger.timing === 'TICK', s);
    }
};
// One after the other: they share the clock.
const wanted = process.argv.slice(2);
for (const [k, run] of Object.entries(parts)) if (!wanted.length || wanted.includes(k)) await run().catch((e) => check(k, false, e.stack));
finish();
