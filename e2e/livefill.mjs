// Live only: what does the app do when Angel does not fill an order at once, or when the answer to an exit is lost?
//   parts:   a buy of 130 is filled in two parts               cut:  65 of 130 are filled, the rest is cancelled
//   waiting: a buy / an exit is accepted, but nobody trades with it
//   lost:    an exit is filled at Angel, but the connection breaks before the answer (the Angel library then returns {}, see liveread.mjs)
// The app's own classes run here (candles, pipeline, both algos, risk rules, order function, fill tracker, order store; see checks/algoworld.mjs).
// Prices go in through the same path as the live feed. Angel is a stub: nothing is sent anywhere, no live mode, no connection.
//   node livefill.mjs   (~15 s, no browser)
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import * as S from './stack.mjs';

const s = S.paths(process.env.RUN || 'func4', { api: 18084, web: 15177, fake: 19084 });
if (!process.env.LIVEFILL_CHILD) {
    const child = spawn(process.execPath, ['--max-old-space-size=200', '--import', pathToFileURL(`${S.E2E}/preload.mjs`).href, `${S.E2E}/livefill.mjs`],
        { cwd: `${s.app}/backend`, env: { ...S.env(s, S.offsetAt('11:00')), PROBE_FILE: '', LIVEFILL_CHILD: '1', APP_SRC: pathToFileURL(`${s.app}/backend/src/`).href }, stdio: 'inherit' });
    child.on('exit', (c) => process.exit(c));
} else {
    const { start, liveBroker, opt, RULE, RULE2 } = await import('./checks/algoworld.mjs');
    const SYM = opt(25500, 'CE');
    const base = { lots: 2, tradingsymbol: SYM, exchange: 'NFO' };
    const algo2Rule = { ...RULE2, ...base, reentryDelaySec: 3600, haHold: { initialStopEnabled: true, stopBufferPts: 5, targetPts: 0 } };
    /** An own small app for each case. `script`: how the stub answers the orders, one after the other. */
    const world = (script, o = {}) => { const live = liveBroker(script); return start({ rules: [], rules2: [algo2Rule], settings2: { risk: { ctc_enabled: false } }, live, ...o }).then((w) => Object.assign(w, { st: live.st })); };
    const buy = async (w) => { await w.tick(SYM, 100); await S.sleep(5); await w.tick(SYM, 101); };
    const fill = (w, o, shares, avg, status) => { w.st.net[o.tradingsymbol] = (w.st.net[o.tradingsymbol] || 0) + (o.transactiontype === 'BUY' ? 1 : -1) * (shares - o.filledshares); Object.assign(o, { filledshares: shares, averageprice: avg, status }); };
    const stream = (w, o) => w.accounts.fillTracker.handleOrderUpdate({ orderData: { ...o, orderstatus: o.status } }); // the message of Angel's order stream, as in server.js
    const trade = (w) => { const e = w.open2(); return e ? { quantity: e.quantity, cost: e.initialPoint } : 'no trade'; };
    const watched = (w) => { const p = w.risk.positions.get(SYM); return p ? { quantity: p.quantity, price: p.entryPrice } : 'nothing'; };
    const saved = async (w) => { await w.algo2.trades.save(); const all = fs.readdirSync(w.own).filter((f) => f.startsWith('ha-hold-state')).map((f) => fs.readFileSync(`${w.own}/${f}`, 'utf8')).join(''); return { found: all.length > 0, quantity65: /"quantity":\s*65\b/.test(all), quantity130: /"quantity":\s*130\b/.test(all) }; };
    const orders = (w) => w.st.orders.map((o) => `${o.transactiontype} ${o.quantity} ${o.status} ${o.filledshares}`);
    const sells = (w) => w.st.orders.filter((o) => o.transactiontype === 'SELL').length;
    const held = (w) => w.st.net[SYM] || 0;
    const errors = (w) => w.pipeline.stats.errors;
    /** Cost-to-Cost is switched on, the price goes 2 points above cost and back below it. */
    const costToCost = async (w, cost) => { await w.algo2.saveSettings({ risk: { ctc_enabled: true, ctc_trigger_points: 0, ctc_lock_points: 0 } }); await w.tick(SYM, cost + 2); await w.tick(SYM, cost - 0.5); await S.sleep(400); return { trade: trade(w), soldBecause: w.log2().at(-1)[4], reallyHeld: held(w) }; };

    async function parts() {
        const w = await world([{ fill: 0 }]); await buy(w); await S.sleep(500); const o = w.st.orders[0];
        const before = trade(w); fill(w, o, 65, 101, 'open'); stream(w, o); await S.sleep(200); const between = { trade: trade(w), rule: w.leg2() };
        fill(w, o, 130, 101.2, 'complete'); await S.sleep(1200);
        return { before, between, after: trade(w), watched: watched(w), c2c: await costToCost(w, 101.2), errors: errors(w), orders: orders(w) };
    }
    async function cut() {
        const w = await world([{ fill: 0 }]); await buy(w); await S.sleep(200); const o = w.st.orders[0];
        let streamError = 'none'; fill(w, o, 65, 101, 'cancelled'); try { stream(w, o); } catch (e) { streamError = e.message; } await S.sleep(300);
        return { streamError, after: trade(w), watched: watched(w), savedOnDisk: await saved(w), c2c: await costToCost(w, 101), errors: errors(w), orders: orders(w) };
    }
    async function waiting() {
        const w = await world([{ fill: 0 }]); await buy(w); await S.sleep(1500);
        const during = { trade: trade(w), rule: w.leg2(), watched: watched(w), order: w.st.orders[0].status }; await S.sleep(5000);
        return { during, afterTheTimeLimit: { trade: trade(w), rule: w.leg2(), orders: orders(w), reallyHeld: held(w) }, errors: errors(w) };
    }
    async function exitWaits() {
        const w = await world([{ fill: 1 }, { fill: 0 }]); await buy(w); await S.sleep(600); const bought = trade(w);
        await w.tick(SYM, 94, { wait: false }); await S.sleep(1000);
        const during = { trade: trade(w), rule: w.leg2(), watched: watched(w), exitOrder: w.st.orders[1]?.status, booked: w.log2().filter((r) => r[1] === 'SELL').length };
        for (let i = 0; i < 6; i += 1) { await w.tick(SYM, 93, { wait: false }); await S.sleep(500); }
        return { bought, during, atTheEnd: { trade: trade(w), sellsBooked: w.log2().filter((r) => r[1] === 'SELL'), orders: orders(w), reallyHeld: held(w) }, errors: errors(w) };
    }
    async function lost(o) {
        const w = await world([{ fill: 1 }, { fill: 1, lose: true }], o); await buy(w); await S.sleep(600); const heldBefore = held(w);
        for (let i = 0; i < 14; i += 1) { await w.tick(SYM, 94 - i / 10, { wait: false }); await S.sleep(500); } // prices go on
        const log = o ? w.log() : w.log2();
        return { heldBefore, sellOrders: sells(w), reallyHeld: held(w), booked: log.filter((r) => r[1] === 'SELL').map((r) => [r[2], r[3], r[4]]), watched: watched(w), errors: errors(w) };
    }
    const [p, c, b, x, l2, l1] = await Promise.all([parts(), cut(), waiting(), exitWaits(), lost(), lost({ rules: [{ ...RULE, ...base }], rules2: null, settings2: null, settings: { sl_enabled: true, sl_points: 5 } })]);

    const row = (id, test, expected, actual, ok) => ({ id, test: `Live only (the app's own classes with a pretended Angel): ${test}`, expected, actual, status: ok ? 'PASS' : 'FAIL', proof: 'livefill-results.json' });
    const right = (t, q, cost) => t.quantity === q && Math.abs((t.cost ?? t.price) - cost) < 1e-6;
    const closed = (r) => r.heldBefore === 130 && r.sellOrders === 1 && r.reallyHeld === 0 && r.booked.length === 1 && r.watched === 'nothing';
    const results = [
        row('A3-live-part-fill', 'an Algo 2 buy of 130 is filled in two parts; another one is cut to 65', 'the trade has the quantity and price really filled, no error, and Cost-to-Cost works afterwards', { inTwoParts: p, cutTo65: c },
            !p.errors && !c.errors && c.streamError === 'none' && right(p.after, 130, 101.2) && right(p.watched, 130, 101.2) && right(c.after, 65, 101) && right(c.watched, 65, 101) && c.savedOnDisk.quantity65 && [p, c].every((r) => r.c2c.trade === 'no trade' && r.c2c.reallyHeld === 0)),
        row('A3-live-buy-waits', 'an Algo 2 buy is accepted, but nobody sells', 'no open trade until it is filled', b, b.during.trade === 'no trade' && b.during.watched === 'nothing' && b.afterTheTimeLimit.trade === 'no trade' && b.afterTheTimeLimit.reallyHeld === 0),
        row('A3-live-exit-waits', 'the Initial Stop order of Algo 2 is accepted, but nobody buys', 'the trade stays open and watched until it is sold', x, x.during.trade.quantity === 130 && x.during.watched.quantity === 130 && x.during.booked === 0 && x.atTheEnd.trade === 'no trade' && x.atTheEnd.reallyHeld === 0),
        row('A3-live-exit-lost', 'an exit is filled, but the answer is lost', 'the app asks Angel before it sells again', { initialStopOfAlgo2: l2, stopLossOfTheRiskRules: l1 }, closed(l2) && closed(l1))
    ];
    fs.writeFileSync(`${s.logs}/livefill-results.json`, JSON.stringify(results, null, 1));
    for (const r of results) process.stdout.write(`${r.status} ${r.id} ${JSON.stringify(r.actual)}\n`);
    process.stdout.write(`blocked outside connections: ${fs.existsSync(`${s.logs}/blocked.log`) ? 'YES' : 'none'}\n`);
    process.exit(0);
}
