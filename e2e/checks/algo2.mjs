// Tries the new Algo 2:  node algo2.mjs [part ...]   (ALL=1 shows all details, LOG=1 the app's log)
import { start, check, finish, sleep, out, RULE, RULE2, strike, opt, EXP, liveBroker, load } from './algoworld.mjs';
const { istMinutes } = await load('services/istTime.js');
const A = 'AAA-EQ'; const nothing = { rules: [], rules2: [RULE2] };
const r2 = (o = {}, hh = {}) => ({ ...RULE2, ...o, haHold: { ...RULE2.haHold, ...hh } });
const go = async (w, ...prices) => { for (const p of prices) { await sleep(2); await w.tick(A, p); } };
const exits = (w) => w.log2().filter((r) => r[1] === 'SELL').map((r) => [r[3], r[4]]);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const { isMarketOpen } = await load('services/historicalCandleService.js');
// MARKET_TIME=1: the clock starts at 11:00 on a trading day.
if (process.env.MARKET_TIME) {
    const { installClock, offsetFor } = await import('../clock.mjs');
    installClock(offsetFor('11:00'));
}
const parts = {
    async buys() {
        const w = await start(nothing); const pushed = []; w.algo2.on('haHold:status', (s) => pushed.push(s)); await go(w, 100); const none = w.log2().length; await go(w, 101); const e = { ...w.open2() }; await go(w, 100.5, 60);
        const d = w.decisions2.find((x) => x.action === 'ENTRY');
        check('buys on the green candle; the cost is the real fill price; without a stop a fall changes nothing', none === 0 && e.initialPoint === 101.05 && e.fillPrice === 101.05 && e.triggerPrice === 101 && !!w.open2() && w.open2().ctcStop === null && w.leg2() === 'IN_POSITION', { e, log: w.log2(), states: w.states, d });
        const last = pushed.find((s) => s.lastEvent?.type === 'ENTRY'); check('the screens are told, with a message type they know', last?.type === 'haHold:status' && !('rules' in last) && last.activeEntries.h1.initialPoint === 101.05, last && { type: last.type, e: last.activeEntries });
        check('the entry decision carries the levels and the times', d.price === 101 && d.initialPoint === 101.05 && d.stopPrice === null && d.latencyMs >= 0 && d.reason === 'CANDLE_GREEN_TICK', d);
    },
    async greenClose() {
        const w = await start({ rules: [], rules2: [r2({ entryTrigger: { mode: 'CANDLE_GREEN_CLOSE' } })] }); await go(w, 100, 102); const during = w.log2().length; const time = Math.floor(Date.now() / 60000) * 60;
        const close = (t, o, c) => w.algo2.processCandleEvent({ type: 'candle:final', symbol: A, interval: 'ONE_MINUTE', candle: { time: t, open: o, high: Math.max(o, c), low: Math.min(o, c), close: c }, receivedAt: Date.now(), boundaryMs: Date.now() });
        await close(time, 102, 101); const red = w.log2().length; w.clock(560); await close(time - 60, 100, 102); const early = w.log2().length; await close(time, 100, 102);
        check('green close: only the closed candle, not a red one, not the one before the start time', during === 0 && red === 0 && early === 0 && w.log2().length === 1 && w.log2()[0][4] === 'CANDLE_GREEN_CLOSE', { during, red, early, log: w.log2() });
    },
    async c2c() {
        const w = await start(nothing); await go(w, 100, 101); await go(w, 101.05); const atCost = [!!w.open2(), w.open2()?.ctcStop]; await go(w, 101.2); const armed = [!!w.open2(), w.open2()?.ctcStop]; await go(w, 101.1); const above = !!w.open2(); await go(w, 101.05, 101, 100.9);
        check('C2C (default): above the cost, then back to touch it: sold once, at the real price', same(atCost, [true, null]) && same(armed, [true, 101.05]) && above && same(exits(w), [[101, 'CTC_COST_EXIT']]), { atCost, armed, above, log: w.log2(), d: w.decisions2.map((x) => [x.action, x.reason, x.stopPrice]) });
        await go(w, 102, 120, 80, 79); check('C2C: a jump that skips the level sells once', same(exits(w).at(-1), [79.95, 'CTC_COST_EXIT']) && exits(w).length === 2 && w.paper.netQuantity(A) === 0, { log: w.log2() });
        check('the moved stop is reported once per trade', w.decisions2.filter((x) => x.action === 'CTC_ARMED').length === 2, w.decisions2.map((x) => [x.action, x.reason]));
    },
    async triggerLock() {
        const w = await start({ ...nothing, settings2: { risk: { ctc_enabled: true, ctc_trigger_points: 10, ctc_lock_points: 5 } } }); await go(w, 100, 101, 106.5); const first = w.open2().ctcStop; await go(w, 101.05); const small = exits(w).slice();
        await go(w, 102, 112.05); const second = w.open2()?.ctcStop; await go(w, 107.06); const still = !!w.open2(); await go(w, 107.05);
        check('trigger 10, lock 5: a small gain is sold at the cost, a big one 5 points above it', first === 101.05 && same(small, [[101, 'CTC_COST_EXIT']]) && second === 107.05 && still && same(exits(w)[1], [107, 'CTC_COST_EXIT']), { first, small, second, still, log: w.log2() });
    },
    async stopAndTarget() {
        const w = await start({ rules: [], rules2: [r2({}, { initialStopEnabled: true, stopBufferPts: 5, targetPts: 10 })] }); await go(w, 100, 101, 96.06); const kept = !!w.open2(); await go(w, 96.05, 96); const stop = exits(w).slice(); await go(w, 101, 111.04); const near = !!w.open2(); await go(w, 111.05, 112);
        check('Initial Stop 5 and target 10: exactly at the level, once', kept && same(stop, [[96, 'INITIAL_STOP']]) && near && same(exits(w)[1], [111, 'PROFIT_TARGET_HIT']), { kept, stop, near, log: w.log2() });
        const v = await start({ rules: [], rules2: [r2({}, { initialStopEnabled: true, stopBufferPts: 5, targetPts: 10 })] }); await go(v, 100, 101, 60, 59); const a = exits(v).slice(); await go(v, 101, 130, 131); check('jumps over the stop and over the target sell once, at the real price', same(a, [[59.95, 'INITIAL_STOP']]) && same(exits(v)[1], [129.95, 'PROFIT_TARGET_HIT']), v.log2());
    },
    async window() {
        const w = await start({ ...nothing, minute: 559 }); await go(w, 100, 101); const before = [w.leg2(), w.log2().length]; w.clock(560); await w.algo2.refreshScheduleStates(); const at = w.leg2(); await go(w, 102); const first = w.log2().length; await go(w, 110, 90); const n = w.log2().length;
        w.clock(885); await go(w, 100, 120); await w.algo2.refreshScheduleStates(); const end = [w.leg2(), w.log2().length]; w.clock(884); await go(w, 121); const open = !!w.open2(); w.clock(914); await w.algo2.refreshScheduleStates(); const kept = !!w.open2(); w.clock(915); await w.algo2.refreshScheduleStates(); await w.algo2.refreshScheduleStates();
        check('buys only from start to end, sells at the square-off time', same(before, ['WAITING_FOR_START_TIME', 0]) && at === 'SCANNING_GREEN_ENTRY' && first === 1 && n === 2 && same(end, ['NO_NEW_ENTRIES', 2]) && open && kept && w.log2().length === 4 && w.log2()[3][4] === 'SQUARE_OFF_TIME' && w.leg2() === 'SQUARED_OFF', { before, at, first, n, end, open, kept, log: w.log2(), leg: w.leg2() });
    },
    async reentry() {
        const w = await start({ rules: [], rules2: [r2({ allowSameCandleReentry: false, maxEntriesPerDay: 2 }, { initialStopEnabled: true, stopBufferPts: 1 })] }); const t = 60_000 - (Date.now() % 60_000); if (t < 1500) await sleep(t + 50);
        await go(w, 100, 101, 99, 102); const candle = w.decisions2.some((x) => x.reason === 'SAME_CANDLE'); const n = w.log2().length; w.algo2.trades.lastExitedCandleTime.set('h1', 1); await go(w, 103, 101, 104); const max = [w.log2().length, w.leg2()];
        check('no second trade on the same candle, and no more than the daily limit', candle && n === 2 && max[0] === 4 && max[1] === 'MAX_TRADES_DONE', { candle, n, max, log: w.log2() });
        const v = await start({ rules: [], rules2: [r2({ reentryDelaySec: 1 }, { initialStopEnabled: true, stopBufferPts: 1 })] }); await go(v, 100, 101, 99, 102); const early = v.log2().length; await sleep(1010); await go(v, 103); check('the re-entry delay is kept', early === 2 && v.log2().length === 3 && v.decisions2.some((x) => x.reason === 'REENTRY_DELAY'), v.log2());
    },
    async universal() {
        const w = await start({ rules: [], rules2: [r2(strike())], settings2: { risk: { universal_profit_mode: 'AMOUNT', universal_profit_value: 3000 } } }); const [CE, PE] = [opt(25400, 'CE'), opt(25400, 'PE')]; await w.tick('Nifty 50', 25410); await sleep(1020);
        await w.algo2.contractsFor(w.algo2.ruleStore.rules[0]); await w.tick(CE, 120); await w.tick(CE, 121); await w.tick(PE, 90); await w.tick(PE, 91); const both = [w.open2('h1:CE')?.initialPoint, w.open2('h1:PE')?.initialPoint, w.leg2('h1')]; await sleep(3); await w.tick(CE, 168); const near = w.algo2.getStatus().universalProfit; const open = w.algo2.trades.open.size; await sleep(3); await w.tick(CE, 171);
        const s = w.algo2.getStatus(); check('universal profit: both sides are sold when the day has earned it, after charges', same(both, [121.05, 91.05, 'IN_POSITION']) && open === 2 && near.netDayPnl < 3000 && s.universalProfit.hit?.netPnl >= 3000 && w.algo2.trades.open.size === 0 && w.log2().slice(2).every((x) => x[4] === 'HA_UNIVERSAL_PROFIT') && w.leg2('h1') === 'PROFIT_TARGET_DONE', { both, near, hit: s.universalProfit, log: w.log2(), leg: w.leg2('h1') });
        await sleep(3); await w.tick(CE, 180); const no = w.log2().length; await w.stop(); const v = await start({ from: w, rules2: [] }); const kept = v.leg2('h1'); await v.algo2.saveSettings({ risk: { universal_profit_value: 90000 } }); const again = v.leg2('h1'); await v.tick(CE, 170); await v.tick(CE, 182); await v.algo2.contractsFor(v.algo2.ruleStore.rules[0]); await sleep(1020); await v.tick(CE, 183);
        check('nothing is bought after that, also after a restart; a new goal lets it go on', no === 4 && kept === 'PROFIT_TARGET_DONE' && again === 'SCANNING_GREEN_ENTRY' && v.log2().length === 5, { no, kept, again, log: v.log2(), notes: v.algo2.legNotes() });
    },
    async universalNoPrice() {
        const w = await start({ rules: [], rules2: [RULE2, r2({ id: 'h2', tradingsymbol: 'BBB-EQ' })], settings2: { risk: { universal_profit_mode: 'AMOUNT', universal_profit_value: 1, ctc_enabled: false } } }); await go(w, 100, 101); await w.tick('BBB-EQ', 50); await w.tick('BBB-EQ', 51); const quote = w.latest['BBB-EQ']; delete w.latest['BBB-EQ']; await go(w, 400); const wait = !w.algo2.universalHit; w.latest['BBB-EQ'] = quote; quote.stale = true; await go(w, 401);
        check('while the price of an open trade is unknown the goal does not count; an old price does', wait && !!w.algo2.universalHit && w.algo2.trades.open.size === 0, { wait, hit: w.algo2.universalHit, log: w.log2() });
    },
    async exitAll() {
        const w = await start({ rules: [], rules2: [r2(strike())] }); const [CE, PE] = [opt(25400, 'CE'), opt(25400, 'PE')]; await w.tick('Nifty 50', 25410); await sleep(1020); await w.algo2.contractsFor(w.algo2.ruleStore.rules[0]); await w.tick(CE, 120); await w.tick(CE, 121); await w.tick(PE, 90); await w.tick(PE, 91);
        await w.algo2.pauseEntries(); const r = await w.risk.exitAll(); await sleep(3); await w.tick(CE, 130); await w.tick(PE, 100); const after = [w.algo2.trades.open.size, w.log2().length, w.leg2('h1'), w.paper.positions.length]; await w.algo2.resumeEntries(); await sleep(3); await w.tick(CE, 131);
        check('Exit All closes both sides, nothing is bought until Resume', r.closed.length === 2 && same(after, [0, 4, 'PAUSED', 0]) && w.log2().length === 5, { r, after, log: w.log2() });
    },
    async restart() {
        const w = await start({ rules: [], rules2: [r2({ maxEntriesPerDay: 1 })] }); await go(w, 100, 101, 105); await w.stop(); const v = await start({ from: w, rules2: [] }); const e = { ...v.open2() }; const leg = v.leg2(); await go(v, 101.06); const still = !!v.open2(); await go(v, 101.05); await go(v, 100, 102, 103);
        check('after a restart the trade and its C2C stop go on, and the daily limit still counts', e.initialPoint === 101.05 && e.ctcStop === 101.05 && leg === 'IN_POSITION' && still && same(exits(v), [[101, 'CTC_COST_EXIT']]) && v.leg2() === 'MAX_TRADES_DONE' && v.log2().length === 2, { e, leg, still, log: v.log2(), now: v.leg2() });
    },
    async enterNow() {
        const w = await start({ rules: [], rules2: [r2({ maxEntriesPerDay: 1 })], minute: 550 }); const say = async (o) => { const a = await w.algo2.manualStartEntry('h1', o); return a.error || a.status; }; const t = []; t.push(await say()); w.clock(890); t.push(await say()); w.clock(600); t.push(await say());
        await go(w, 100); await sleep(1010); const [a, b] = await Promise.all([w.algo2.manualStartEntry('h1'), w.algo2.manualStartEntry('h1')]); const held = await say(); const x = await w.algo2.manualExitLeg('h1'); const y = await w.algo2.manualExitLeg('h1'); t.push(held, await say());
        await w.algo2.saveRule(r2({ maxEntriesPerDay: 9, enabled: false })); t.push(await say()); await w.algo2.saveRule(r2({ maxEntriesPerDay: 9 })); await w.algo2.setMasterEnabled(false); t.push(await say()); await w.algo2.setMasterEnabled(true); await w.algo2.pauseEntries(); t.push(await say()); await w.algo2.resumeEntries(); w.risk.halt('CONSECUTIVE_SL_LIMIT'); t.push(await say()); const gone = await w.algo2.manualStartEntry('zz').catch((e) => `${e.statusCode} ${e.message}`);
        const ok = [/09:20 to 14:45/, /09:20 to 14:45/, /no live price/, /open trade|on its way/, /1 trade\(s\)/, /This rule is switched off/, /Algo 2 is switched off/, /Resume/, /halted.*CONSECUTIVE/].every((re, i) => re.test(t[i]));
        check('Enter Now: every limit says why; a double click buys once; Exit Now sells once', ok && a.status === 'FILLED' && a.price === 100.05 && b.status === 'REJECTED' && x.status === 'FILLED' && x.price === 99.95 && y.status === 'REJECTED' && w.log2().length === 2 && w.log2()[0][4] === 'MANUAL_ENTRY' && /^404/.test(gone), { t, a, b, x, y, gone, log: w.log2() });
    },
    async endTime() {
        const out = {}; for (const box of [true, false]) { const w = await start({ rules: [], minute: 599, rules2: [r2({ schedule: { startTime: '09:20', noNewEntryAfter: '10:00', squareOffTime: '10:10', squareOffAtEndTime: box } })] }); await go(w, 100, 101); const had = !!w.open2(); w.clock(600); await w.algo2.refreshScheduleStates(); const at10 = !!w.open2(); w.clock(610); await w.algo2.refreshScheduleStates(); out[box] = [had, at10, !!w.open2(), exits(w).at(-1)?.[1]]; }
        check('"Square off open trades at end time": sells when new entries stop; without it at the square-off time', same(out.true, [true, false, false, 'SQUARE_OFF_TIME']) && same(out.false, [true, true, false, 'SQUARE_OFF_TIME']), out);
    },
    async waits() {
        const w = await start({ rules: [], rules2: [r2({}, { initialStopEnabled: true, stopBufferPts: 5 })] }); await go(w, 100); w.paper.configureSimulation({ fillDelayMs: 200 }); await go(w, 101); const during = [w.leg2(), w.log2().length]; await go(w, 90, 91); await sleep(400); const e = w.open2(); const orders = w.paper.orders.length;
        check('a late fill: nothing is booked before it, the cost is the price of the fill, the fall before it does not sell', same(during, ['ENTERING', 0]) && e?.initialPoint === w.log2()[0][3] && orders === 1 && w.leg2() === 'IN_POSITION', { during, e, orders, log: w.log2() });
    },
    async twins() {
        const w = await start({ rules: [], rules2: [r2({}, { initialStopEnabled: true, stopBufferPts: 1 }), r2({ id: 'h2', lots: 2 }, { targetPts: 50 })] }); await go(w, 100, 101); const both = w.paper.netQuantity(A); await go(w, 99);
        check('two rules on one contract: each sells only its own', both === 3 && w.paper.netQuantity(A) === 2 && !w.open2('h1') && w.open2('h2')?.quantity === 2, { both, left: w.paper.netQuantity(A), log: w.log2() });
    },
    async changes() {
        const w = await start({ ...nothing, settings2: { risk: { ctc_enabled: false } } }); await go(w, 100, 101, 110, 99); const off = [!!w.open2(), w.open2()?.ctcStop]; await w.algo2.saveSettings({ risk: { ctc_enabled: true } }); await go(w, 98); const on = [!!w.open2(), w.open2()?.ctcStop]; await go(w, 102); const armed = w.open2()?.ctcStop; await w.algo2.saveSettings({ risk: { ctc_enabled: false } }); await go(w, 101); const again = !!w.open2(); await w.algo2.saveRule(r2({}, { initialStopEnabled: true, stopBufferPts: 3 })); await go(w, 98.06); const kept = !!w.open2(); await go(w, 98.05);
        check('settings changed during a trade count at once; switching C2C on never sells below the cost', same(off, [true, null]) && same(on, [true, null]) && armed === 101.05 && again && kept && same(exits(w), [[98, 'INITIAL_STOP']]), { off, on, armed, again, kept, log: w.log2() });
        let e; await go(w, 100, 101); e = await w.algo2.deleteRule('h1').then(() => 'deleted', (x) => `${x.statusCode} ${x.message}`); check('a rule with an open trade cannot be deleted', /^409.*AAA-EQ is open/.test(e), e);
        await w.algo2.saveRule(r2({ enabled: false })); const state = w.leg2(); await w.algo2.manualExitLeg('h1'); await go(w, 99, 103); check('a rule that is switched off keeps its trade but buys no more', state === 'IN_POSITION' && w.leg2() === 'DISABLED' && !w.open2(), { state, leg: w.leg2(), log: w.log2() });
    },
    async bothAlgos() {
        const w = await start({ rules: [{ ...RULE, exitTrigger: { mode: 'RISK_ONLY' } }], rules2: [RULE2] }); await go(w, 100, 101); const note = w.algo2.legNotes().h1?.text; const one = [w.log().length, w.log2().length]; await w.algo2.saveSettings({ allowSameContractAcrossStrategies: true }); await sleep(1010); await go(w, 102);
        check('one contract, two algos: the second waits and says why; allowed when switched on', same(one, [1, 0]) && /held by Algo 1/.test(note) && w.log2().length === 1 && w.paper.netQuantity(A) === 2, { note, one, log: w.log(), log2: w.log2() });
        await go(w, 103, 101.05); check('the exit of Algo 2 leaves the contract of Algo 1 alone', !w.open2() && w.open('r1')?.quantity === 1 && w.paper.netQuantity(A) === 1, { log2: w.log2(), net: w.paper.netQuantity(A) });
    },
    async filter() {
        const bars = (up) => Array.from({ length: 260 }, (_, i) => { const p = up ? 60 + i * 0.15 : 140 - i * 0.15; const q = p + (up ? 0.1 : -0.1); return { time: (Math.floor(Date.now() / 60000) - 260 + i) * 60, open: p, high: Math.max(p, q), low: Math.min(p, q), close: q, volume: 100 }; });
        const run = async (up) => { const w = await start({ rules: [], rules2: [r2({ entryFilters: [{ indicator: 'supertrend', enabled: true }] })] }); w.candles.seedFromHistory(A, 'ONE_MINUTE', bars(up)); await go(w, 100, 100.2); return w; }; const [a, b] = [await run(true), await run(false)];
        check('an entry filter lets a green candle pass, or blocks it and says so', a.log2().length === 1 && b.log2().length === 0 && b.decisions2.some((x) => x.reason === 'FILTER_BLOCKED'), { up: a.log2(), upD: a.decisions2, down: b.log2(), d: b.decisions2.map((x) => x.reason) });
    },
    async saving() {
        const w = await start({ rules: [], rules2: [] }); const t = async (o, hh) => w.algo2.saveRule(r2(o, hh)).then((r) => r, (e) => `${e.statusCode} ${e.message}`); const time = (a, b, c) => ({ schedule: { startTime: a, noNewEntryAfter: b, squareOffTime: c } });
        const a = [await t({}, { initialStopEnabled: undefined }), await t({ ...time('09:15', '15:30', '15:41') }), await t({ ...time('09:15', '09:15', '15:10') }), await t({ ...time('25:00', '15:00', '15:10') }), await t({ maxEntriesPerDay: null }), await t({ reentryDelaySec: null }), await t({ tradingsymbol: 'XYZ' }), await t({ ...strike({ expiry: '01JAN2020' }) })];
        const ok = [/^400 Choose a stop/, /^400 Square-Off Time 15:41 is too late.*15:40/, /^400 Start Time \(09:15\) must be before/, /^400 Start Time is not a valid time/, /^400 Enter Max Trades/, /^400 Enter the Re-entry Delay/, /^400 Symbol not found: XYZ/, /^400 The expiry 01JAN2020/].every((re, i) => re.test(a[i])); const fine = await t({ ...time('09:15', '15:40', '15:40') }); const off = await t({ enabled: false, ...strike({ expiry: '01JAN2020' }) });
        check('saving says in plain words what is wrong; 15:40 is the last end; a rule that is off can be saved', ok && fine.schedule.squareOffTime === '15:40' && off.enabled === false, { a, fine: fine.schedule || fine, off: off.id || off });
        const old = w.algo2.ruleStore.normalizeRule(r2(time('09:15', '15:45', '23:00'))).schedule; check('late times of an old file are moved to 15:40', old.noNewEntryAfter === '15:40' && old.squareOffTime === '15:40', old);
    },
    async live() {
        if (!isMarketOpen('NFO')) { out.push('skip live: no live exit is sent while the market is closed; run  MARKET_TIME=1 node algo2.mjs live'); return; }
        const live = liveBroker([], 150); const w = await start({ rules: [], rules2: [r2({}, { initialStopEnabled: true, stopBufferPts: 5 })], live }); await go(w, 100, 101); await sleep(700); const e = { ...w.open2() }; live.st.script.push({ fill: 0 }); await w.tick(A, 90); for (let i = 0; i < 10; i += 1) { await sleep(20); await w.tick(A, 89 - i / 10); } const during = [w.leg2(), live.st.orders.length]; await sleep(3400);
        check('live: one exit order at a time while prices go on; tried again until it is sold', e?.quantity === 1 && during[0] === 'EXITING' && during[1] === 2 && live.st.orders.filter((o) => o.transactiontype === 'SELL').length === 2 && !live.st.net[A] && w.log2().length === 2 && w.log2()[1][4] === 'INITIAL_STOP', { e, during, orders: live.st.orders.map((o) => [o.transactiontype, o.status, o.filledshares]), log: w.log2() });
    },
    async newDay() {
        const w = await start({ ...nothing, settings2: { risk: { universal_profit_mode: 'AMOUNT', universal_profit_value: 5, ctc_enabled: false } } }); await go(w, 100, 101, 200); const hit = !!w.algo2.universalHit; w.algo2.dayKey = '2020-01-01'; await w.algo2.refreshScheduleStates(); check('a new day starts with an empty list and a new goal', hit && !w.algo2.universalHit && w.log2().length === 0 && w.leg2() === 'SCANNING_GREEN_ENTRY' && w.algo2.trades.entriesToday.size === 0, { hit, leg: w.leg2(), log: w.log2() });
    },
    async oldFile() {
        const fs = await import('node:fs'); const path = await import('node:path'); const { HaHoldRuleStore } = await load('accounts/haHoldRuleStore.js'); const { dir } = await import('./algoworld.mjs'); const f = path.join(dir, 'old.json');
        const read = async (v, risk) => { fs.writeFileSync(f, JSON.stringify({ version: v, rules: [], settings: { risk } })); const s = new HaHoldRuleStore(f); await s.load(); return s.getSettings().risk; };
        const a = await read(1, { ctc_enabled: false, ctc_trigger_points: 10, ctc_lock_points: 0, universal_profit_value: 777 }); const b = await read(2, { ctc_enabled: true, ctc_trigger_points: 10, ctc_lock_points: 5 }); const c = await read(3, { ctc_enabled: false, ctc_trigger_points: 4 });
        check('C2C is on by default; an older "off" copied from Algo 1 is replaced, a choice is kept', a.ctc_enabled && a.ctc_trigger_points === 0 && a.universal_profit_value === 777 && b.ctc_trigger_points === 10 && b.ctc_lock_points === 5 && !c.ctc_enabled && c.ctc_trigger_points === 4, { a, b, c });
    }
};
const wanted = process.argv.slice(2); await Promise.all(Object.entries(parts).filter(([k]) => !wanted.length || wanted.includes(k)).map(([k, run]) => run().catch((e) => check(k, false, e.stack))));
finish();
