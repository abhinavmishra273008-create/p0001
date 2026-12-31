// Tries the new Algo 1:  node algo1.mjs [part ...]   (ALL=1 shows all details, LOG=1 the app's log)
import { start, check, finish, sleep, RULE, strike, opt, EXP, liveBroker } from './algoworld.mjs';
const parts = {
    async atOnce() {
        const w = await start(); await w.tick('AAA-EQ', 100); const none = w.log().length; await w.tick('AAA-EQ', 101);
        const e = w.open('r1'); await w.tick('AAA-EQ', 99); await w.tick('AAA-EQ', 102);
        const r = w.rows; const d = w.decisions.filter((x) => ['ENTRY', 'EXIT'].includes(x.action));
        check('buy on green, sell on red, real prices, and at once the next trade on the same candle', none === 0 && e.fillPrice === 101.05 && e.triggerPrice === 101 && r.length === 3 && r[1].fillPrice === 98.95 && r[1].grossPnl === -2.1 && r[1].tradeId === r[0].tradeId && r[2].side === 'BUY' && r[2].fillPrice === 102.05 && r[2].candleTime === r[1].candleTime && w.leg('r1') === 'IN_POSITION' && w.paper.netQuantity('AAA-EQ') === 1,
            { log: w.log(), states: w.states, d: d.map((x) => [x.action, x.result, x.latencyMs, x.processingMs]), row: r[1] });
        check('times are in order', r[0].triggerAt <= r[0].orderSentAt && r[0].orderSentAt <= r[0].fillAt && d.every((x) => x.latencyMs >= 0 && x.processingMs > 0), d.map((x) => [x.latencyMs, x.processingMs]));
    },
    async waits() {
        const w = await start(); await w.tick('AAA-EQ', 100); w.paper.configureSimulation({ fillDelayMs: 200 }); await w.tick('AAA-EQ', 101); const during = [w.leg('r1'), w.log().length];
        await w.tick('AAA-EQ', 101.1); await w.tick('AAA-EQ', 101.2); await sleep(400); check('an order that waits: nothing is booked before the fill, no second order', during[0] === 'ENTERING' && during[1] === 0 && w.leg('r1') === 'IN_POSITION' && w.log().length === 1 && w.paper.orders.length === 1, { during, log: w.log(), leg: w.leg('r1') });
    },
    async noMoney() {
        const w = await start({ money: 50 }); await w.tick('AAA-EQ', 100); await w.tick('AAA-EQ', 101); const note = w.algo1.getStatus().legNotes.r1; for (let i = 0; i < 20; i += 1) await w.tick('AAA-EQ', 101 + i / 100);
        check('no money: refused, with a reason on the screen, and a pause', w.leg('r1') === 'SCANNING_GREEN_ENTRY' && /refused/.test(note?.text) && w.paper.orders.length === 1 && w.log().length === 0, { note, orders: w.paper.orders.length, leg: w.leg('r1') });
    },
    async twins() {
        const w = await start({ rules: [RULE, { ...RULE, id: 'r2', lots: 2, exitTrigger: { mode: 'RISK_ONLY' } }] }); await w.tick('AAA-EQ', 100); await w.tick('AAA-EQ', 101); const both = w.paper.netQuantity('AAA-EQ'); await w.tick('AAA-EQ', 99);
        check('two rules on one contract: each sells only its own', both === 3 && w.paper.netQuantity('AAA-EQ') === 2 && !w.open('r1') && w.open('r2').quantity === 2 && w.risk.positions.get('AAA-EQ').quantity === 2, { both, left: w.paper.netQuantity('AAA-EQ'), log: w.log() });
        const all = await w.risk.exitAll(); check('Exit All closes the rest and books it', w.paper.netQuantity('AAA-EQ') === 0 && !w.open('r2') && w.leg('r2') !== 'IN_POSITION' && w.log().length === 4 && w.log()[3][2] === 2, { all, log: w.log() });
    },
    async ruleOff() {
        const w = await start(); await w.tick('AAA-EQ', 100); await w.tick('AAA-EQ', 101); await w.algo1.saveRule({ ...RULE, enabled: false }); const off = [w.leg('r1'), !!w.open('r1'), w.algo1.getRequiredInstruments().map((i) => i.symbol)]; await w.tick('AAA-EQ', 99);
        const after = w.leg('r1'); await sleep(5); await w.tick('AAA-EQ', 103);
        check('a rule that is switched off still sells its open trade, and buys no more', off[0] === 'IN_POSITION' && off[1] && off[2].includes('AAA-EQ') && !w.open('r1') && after === 'DISABLED' && w.log().length === 2, { off, after, log: w.log() });
        let refused; await w.algo1.saveRule(RULE); await w.algo1.setMasterEnabled(false); await w.algo1.saveRule({ ...RULE, enabled: false }); await w.algo1.setMasterEnabled(true).catch((e) => { refused = e.message; });
        check('the master switch does not switch a rule on', !refused && w.algo1.ruleStore.rules[0].enabled === false && w.algo1.isMasterEnabled(), { refused });
    },
    async bothLegs() {
        const w = await start({ rules: [{ ...RULE, ...strike(), entryTrigger: { mode: 'IMMEDIATE' }, exitTrigger: { mode: 'RISK_ONLY' } }] }); const first = w.algo1.getStatus().legNotes; await sleep(1020); await w.tick('Nifty 50', 25410); await w.algo1.refreshScheduleStates(); await sleep(1020);
        const [CE, PE] = [opt(25400, 'CE'), opt(25400, 'PE')]; const subs = w.subs.slice(); await w.tick(CE, 120); await w.tick(PE, 90); await w.algo1.refreshScheduleStates();
        const a = w.open('r1:CE'); const b = w.open('r1:PE');
        check('CE and PE of the nearest expiry are bought', /no live price of NIFTY/.test(first['r1:CE']?.text) && subs.includes(CE) && subs.includes(PE) && a?.symbol === CE && b?.symbol === PE && a.quantity === 65 && a.optionType === 'CE' && b.optionType === 'PE', { first, subs, log: w.log(), leg: [w.leg('r1:CE'), w.leg('r1:PE'), w.leg('r1')], gap: b?.orderSentAt - a?.orderSentAt });
        const r = await w.risk.exitAll(); check('Exit All closes both', w.paper.positions.length === 0 && r.closed.length === 2 && w.algo1.trades.open.size === 0, r);
        const drop = await w.algo1.saveRule({ ...RULE, ...strike({ optionType: 'CE' }) }).then(() => 'saved', (e) => e.message); check('without open trades the side can be changed', drop === 'saved' && !w.leg('r1:CE'), { drop, states: [...w.algo1.ruleStates] });
    },
    async sameTime() {
        const w = await start({ rules: [{ ...RULE, ...strike(), entryTrigger: { mode: 'IMMEDIATE' }, exitTrigger: { mode: 'RISK_ONLY' } }], live: liveBroker([], 100) }); await sleep(1020); await w.tick('Nifty 50', 25410); await w.algo1.refreshScheduleStates(); await sleep(1020); w.latest[opt(25400, 'CE')] = { tick: { ltp: 120 } }; w.latest[opt(25400, 'PE')] = { tick: { ltp: 90 } };
        await w.algo1.refreshScheduleStates(); await sleep(600); const [a, b] = [w.open('r1:CE'), w.open('r1:PE')]; check('live: both orders leave together', a && b && Math.abs(a.orderSentAt - b.orderSentAt) <= 20, { gap: b?.orderSentAt - a?.orderSentAt, log: w.log() });
        const e = await w.algo1.saveRule({ ...RULE, ...strike({ optionType: 'CE' }) }).then(() => 'saved', (x) => `${x.statusCode} ${x.message}`); check('a side with an open trade cannot be removed', /^409.*still open/.test(e), e);
    },
    async spotFlip() {
        const w = await start({ rules: [{ ...RULE, ...strike(), signalSource: 'SPOT' }] }); const [CE, PE] = [opt(25400, 'CE'), opt(25400, 'PE')]; await sleep(1020); await w.tick('Nifty 50', 25410); const noPrice = w.log().length; await w.tick('Nifty 50', 25412); const note = w.algo1.getStatus().legNotes['r1:CE']?.text; await w.tick(CE, 120); await w.tick(PE, 90); await sleep(1020); await w.tick('Nifty 50', 25413);
        const a = w.open('r1:CE'); await w.tick('Nifty 50', 25405); const b = w.open('r1:PE');
        check('index candles: the price is that of the option, then the flip from CE to PE', noPrice === 0 && /no live price/.test(note) && a?.fillPrice === 120.05 && b?.fillPrice === 90.05 && !w.open('r1:CE') && w.log().length === 3, { note, log: w.log() });
    },
    async restart() {
        const w = await start({ rules: [{ ...RULE, maxEntriesPerDay: 1 }] }); await w.tick('AAA-EQ', 100); await w.tick('AAA-EQ', 101); await w.stop(); const v = await start({ from: w }); const kept = v.open('r1'); const leg = v.leg('r1'); await v.tick('AAA-EQ', 100); await v.tick('AAA-EQ', 99);
        const closed = v.log(); await v.tick('AAA-EQ', 101); await v.tick('AAA-EQ', 102); check('after a restart the trade goes on, and the daily limit still counts', kept?.fillPrice === 101.05 && leg === 'IN_POSITION' && closed.length === 2 && closed[1][1] === 'SELL' && v.leg('r1') === 'MAX_TRADES_DONE' && v.log().length === 2, { kept, leg, log: v.log(), now: v.leg('r1') });
        await v.stop(); const u = await start({ from: v }); check('the counter is still there after one more restart', u.algo1.trades.entriesToday.get('r1') === 1 && u.leg('r1') === 'MAX_TRADES_DONE', { n: [...u.algo1.trades.entriesToday], leg: u.leg('r1') });
    },
    async closedMeanwhile() {
        const w = await start(); await w.tick('AAA-EQ', 100); await w.tick('AAA-EQ', 101); await w.stop(); await w.paper.placeOrder({ tradingsymbol: 'AAA-EQ', transactiontype: 'SELL', quantity: '1', price: '95', ordertype: 'LIMIT', producttype: 'INTRADAY', exchange: 'NSE' }); const v = await start({ from: w });
        check('a trade that was closed while the app was off: price UNKNOWN and an alert', !v.open('r1') && v.log()[1][3] === 'UNKNOWN' && v.log()[1][4] === 'CLOSED_DURING_DOWNTIME' && v.risk.eventLog.some((e) => e.type === 'EXIT_FILL_UNKNOWN') && v.leg('r1') === 'SCANNING_GREEN_ENTRY', { log: v.log(), leg: v.leg('r1') });
    },
    async exitAllDuringEntry() {
        const w = await start(); await w.tick('AAA-EQ', 100); w.paper.configureSimulation({ fillDelayMs: 200 }); await w.tick('AAA-EQ', 101); await w.algo1.pauseEntries(); const r = await w.risk.exitAll(); await sleep(400);
        check('Exit All while an entry is on its way: nothing is left, nothing is booked', w.paper.netQuantity('AAA-EQ') === 0 && w.algo1.trades.open.size === 0 && w.log().length === 0 && w.leg('r1') === 'PAUSED' && w.algo1.inFlightRules.size === 0, { r, log: w.log(), leg: w.leg('r1'), note: w.algo1.getStatus().legNotes });
        w.paper.configureSimulation({ fillDelayMs: 0 }); await w.algo1.resumeEntries(); await w.algo1.refreshScheduleStates(); await w.tick('AAA-EQ', 102); check('after Resume it trades again', w.leg('r1') === 'IN_POSITION', { leg: w.leg('r1'), d: w.decisions.slice(-2) });
    },
    async riskStop() {
        const w = await start({ settings: { sl_enabled: true, sl_points: 2 }, rules: [{ ...RULE, exitTrigger: { mode: 'RISK_ONLY' } }] }); await w.tick('AAA-EQ', 100); await w.tick('AAA-EQ', 101); await w.tick('AAA-EQ', 98); const log = w.log(); const leg = w.leg('r1');
        check('a stop loss is booked once with its real price', log.length === 2 && log[1][3] === 97.95 && log[1][4] === 'SL_HIT' && leg === 'DISABLED' && w.decisions.every((d) => d.reason !== 'SL_HIT'), { log, leg });
        const on = () => w.algo1.saveRule({ ...w.algo1.getStatus().rules[0], enabled: true }); await w.tick('AAA-EQ', 104); const bought = w.log().length; await on(); await w.tick('AAA-EQ', 103); await w.tick('AAA-EQ', 104); check('nothing is bought until the rule is switched ON again', bought === 2 && w.leg('r1') === 'IN_POSITION', { log: w.log(), last: w.decisions.slice(-2).map((d) => [d.action, d.reason]) });
        await w.risk.halt('TEST'); check('a halt leaves the open trade alone', w.leg('r1') === 'IN_POSITION' && !!w.open('r1'), {}); await w.tick('AAA-EQ', 90); await on(); await w.tick('AAA-EQ', 110); check('while halted nothing is bought', w.leg('r1') === 'RISK_LOCKED' && !w.open('r1'), { leg: w.leg('r1'), log: w.log() });
        await w.risk.resetHalt(); await w.algo1.refreshScheduleStates(); await w.tick('AAA-EQ', 111); check('after the reset it trades again', w.leg('r1') === 'IN_POSITION', { leg: w.leg('r1') });
    },
    async newDay() {
        const w = await start({ rules: [{ ...RULE, maxEntriesPerDay: 1 }] }); await w.tick('AAA-EQ', 100); await w.tick('AAA-EQ', 101); w.algo1.dayKey = '2020-01-01'; w.algo1.resetDayIfNeeded();
        check('a new day: counters empty, the open trade stays', !!w.open('r1') && w.log().length === 0 && w.algo1.trades.entriesToday.size === 0 && w.leg('r1') === 'IN_POSITION', { log: w.log(), leg: w.leg('r1') });
    },
    async expiry() {
        const old = '24DEC2020'; const w = await start({ rules: [{ ...RULE, ...strike({ expiry: old }) }] }); await w.tick('Nifty 50', 25410); await w.algo1.refreshScheduleStates(); const s = w.algo1.getStatus();
        check('a rule with a passed expiry says so and does not trade', /has passed/.test(s.legNotes['r1:CE']?.text) && w.log().length === 0, s.legNotes);
        const say = (r) => w.algo1.saveRule(r).then((x) => x.strikeSelection.expiry, (e) => `${e.statusCode} ${e.message}`); await sleep(1020);
        const a = await say({ ...RULE, ...strike({ expiry: old }) }); const b = await say({ ...RULE, ...strike({ expiry: old }), enabled: false }); const c = await say({ ...RULE, ...strike() }); const d = await say({ ...RULE, ...strike({ mode: 'EXACT_STRIKE', strikePrice: 25410 }) }); const e = await say({ ...RULE, ...strike({ expiry: EXP[1] }) }); const f = await say({ ...RULE, tradingsymbol: 'NOPE' });
        check('saving: passed expiry refused, off can always be saved, nearest stays nearest', /^400.*has passed/.test(a) && b === old && c === '' && /^400.*not listed.*25400 and 25450/.test(d) && e === EXP[1] && /^400 Symbol not found: NOPE/.test(f), { a, b, c, d, e, f });
    },
    async live() {
        const live = liveBroker([{ fill: 0 }, { refuse: 'Margin is too low' }, { fill: 0.5 }, { fill: 1 }]); const w = await start({ live, rules: [{ ...RULE, lots: 20, tradingsymbol: 'CRUDE', exchange: 'MCX' }] }); await w.tick('CRUDE', 100); await w.tick('CRUDE', 101); await sleep(100); const wait = [w.leg('r1'), w.log().length]; await sleep(5200); const after = [w.leg('r1'), w.algo1.trades.notes.get('r1')?.text, live.st.orders[0].status];
        check('live: not filled in 5 s: cancelled, nothing booked, leg free', wait[0] === 'ENTERING' && wait[1] === 0 && after[0] === 'SCANNING_GREEN_ENTRY' && /not filled in time/.test(after[1]) && after[2] === 'cancelled', { wait, after });
        await w.tick('CRUDE', 101.5); await sleep(60); const refused = [w.leg('r1'), w.algo1.trades.notes.get('r1')?.text]; await w.tick('CRUDE', 101.6); await sleep(60); check('live: refused by the broker: reason and a longer pause', /Margin is too low/.test(refused[1]) && live.st.orders.length === 1 && live.st.script.length === 2, { refused, orders: live.st.orders.length });
        w.algo1.trades.pausedUntil.clear(); await w.tick('CRUDE', 101.7); await sleep(5400); const part = w.open('r1'); check('live: half filled, the rest cancelled: the real quantity is booked', part?.quantity === 100 && w.risk.positions.get('CRUDE')?.quantity === 100 && live.st.net.CRUDE === 100, { part, risk: w.risk.positions.get('CRUDE')?.quantity, log: w.log() });
        await w.tick('CRUDE', 99); await sleep(1500); check('live: the exit sells exactly that', live.st.net.CRUDE === 0 && !w.open('r1') && w.log().length === 2 && w.log()[1][2] === 100, { net: live.st.net, log: w.log(), leg: w.leg('r1') });
    },
    async liveLost() {
        const live = liveBroker([{ fill: 1, lose: true }]); const w = await start({ live, rules: [{ ...RULE, tradingsymbol: 'CRUDE', exchange: 'MCX' }] }); await w.tick('CRUDE', 100); await w.tick('CRUDE', 101); await sleep(60); const first = w.leg('r1'); for (let i = 0; i < 5; i += 1) { await w.tick('CRUDE', 101 + i / 10); await sleep(20); } await sleep(9000);
        check('live: the answer got lost, but the order was placed: found again, no second order', first === 'ENTERING' && live.st.orders.length === 1 && w.leg('r1') === 'IN_POSITION' && w.log().length === 1, { first, leg: w.leg('r1'), orders: live.st.orders.length, log: w.log(), notes: [...w.algo1.trades.notes] });
    },
    async closeWhileBusy() {
        const w = await start({ rules: [{ ...RULE, exitTrigger: { mode: 'CANDLE_RED_CLOSE' } }] }); await w.tick('AAA-EQ', 100); w.paper.configureSimulation({ fillDelayMs: 150 }); await w.tick('AAA-EQ', 101); const c = { time: Math.floor(Date.now() / 60000) * 60, open: 100, high: 101, low: 95, close: 96 };
        await w.algo1.processCandleEvent({ type: 'candle:final', symbol: 'AAA-EQ', interval: 'ONE_MINUTE', candle: c, receivedAt: Date.now(), boundaryMs: Date.now() }); const during = w.leg('r1'); w.paper.configureSimulation({ fillDelayMs: 0 }); await sleep(400);
        check('a candle that closed while the order was on its way is judged afterwards', during === 'ENTERING' && w.log().length === 2 && !w.open('r1'), { during, log: w.log(), leg: w.leg('r1') });
    },
    async signals() {
        const w = await start(); const { BrokerRouter } = await import('file:///C:/Users/pp/OneDrive/Desktop/p001/p001/backend/src/broker/brokerAdapter.js'); const { PaperBroker } = await import('file:///C:/Users/pp/OneDrive/Desktop/p001/p001/backend/src/broker/paperBroker.js'); const paper = new PaperBroker(100000);
        w.accounts.accounts.set('acc1', { id: 'acc1', label: 'One', enabled: true, credentials: {}, quantity: 2, lotSize: 1, paperBroker: paper, brokerRouter: new BrokerRouter({ paperBroker: paper }) }); const none = (await w.algo1.executeSignal({ symbol: 'AAA-EQ', side: 'BUY' })).results[0]; await sleep(3001);
        await w.tick('AAA-EQ', 100); paper.updateQuote('AAA-EQ', { ltp: 100, bid: 99.95, ask: 100.05 }); const [a, b] = await Promise.all([w.algo1.executeSignal({ symbol: 'AAA-EQ', side: 'BUY' }), w.algo1.executeSignal({ symbol: 'AAA-EQ', side: 'BUY' })]); const c = await w.algo1.executeSignal({ symbol: 'aaa-eq', side: 'EXIT' }); const d = await w.algo1.executeSignal({ symbol: 'AAA-EQ', side: 'EXIT', signalId: 'x' });
        check('multi-account signal: real result, a double click is one order, EXIT closes', none.status === 'REJECTED' && /no live price/.test(none.error) && a.results[0]?.status === 'FILLED' && b.duplicate && c.results[0]?.status === 'FILLED' && paper.positions.length === 0 && d.results[0].status !== 'FILLED', { none, a, b, c, d });
    }
};
const wanted = process.argv.slice(2); await Promise.all(Object.entries(parts).filter(([k]) => !wanted.length || wanted.includes(k)).map(([k, run]) => run().catch((e) => check(k, false, e.stack))));
finish();
