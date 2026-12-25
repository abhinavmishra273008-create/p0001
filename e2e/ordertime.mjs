// Two things without a screen, with the app's own classes:
//   A4 orders: how long does an order wait between "condition matched" and "sent"? From the timelines of the 72-rule runs of both rounds.
//   A4 log:    is "Order sent" in the trade log the moment the order really leaves, also when the disk is slow (300 ms added here)?
//   X-clock-alarm slow app: what does the clock warning say when the app handles its ticks 5 s late, and when the clock is really wrong?
//   node ordertime.mjs   (~8 s; writes evidence2/ordertime/logs/ordertime-results.json)
import fs from 'node:fs';
import { start, opt, RULE, sleep, load } from './checks/algoworld.mjs';
const E = 'C:/Users/pp/p001-e2e-run', OUT = `${E}/evidence2/ordertime/logs`; fs.mkdirSync(OUT, { recursive: true });
const waits = (f) => { const v = fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.conditionMatchedAt && x.orderSentAt).map((x) => x.orderSentAt - x.conditionMatchedAt).sort((a, b) => a - b); return { orders: v.length, middleMs: v[v.length >> 1], slowestMs: v.at(-1), over1s: v.filter((x) => x > 1000).length }; };
const one = waits(`${E}/evidence/a3-run1/execution-timelines.jsonl`), two = waits(`${E}/evidence2/a3/execution-timelines.jsonl`);

const O = opt(25500, 'CE'), w = await start({ rules: [{ ...RULE, tradingsymbol: O, exchange: 'NFO' }] });
const store = w.accounts.durableOrderStore, create = store.createIntent.bind(store); store.createIntent = async (x) => { await sleep(300); return create(x); };
const left = [], place = w.router.placeOrder.bind(w.router); w.router.placeOrder = (...a) => { left.push(Date.now()); return place(...a); };
await w.tick(O, 100); await sleep(5); await w.tick(O, 101); await sleep(900); const decided = w.decisions.length;
const rows = w.algo1.trades.log.map((r) => ({ side: r.side, triggerAt: r.triggerAt, orderSentAt: r.orderSentAt, reallyLeftAt: left[0], differenceMs: left[0] - r.orderSentAt, waitedForTheDiskMs: r.orderSentAt - r.triggerAt }));

const { ClockSyncMonitor } = await load('services/clockSyncMonitor.js');
/** 40 s of ticks, 10 a second. `late`: ms between the exchange time and the handling; `clock`: error of the computer's clock. */
const alarm = async (late, clock) => {
    const seen = [], m = new ClockSyncMonitor({ onAlert: (a) => seen.push(a.message) }); const real = m.checkHttpDate.bind(m);
    m.checkHttpDate = () => real('http://stub', async () => ({ headers: { get: () => new Date(Date.now() - clock).toUTCString() } }));
    const t = Date.now() - 40_000; for (let i = 0; i < 400; i += 1) { const at = t + i * 100; m.recordExchangeSample(at - late(i) - clock, at); } await sleep(50); return seen;
};
const clock = { normal: await alarm(() => 100, 0), someTicksLate: await alarm((i) => (i % 10 ? 5000 : 100), 0), appAlways5sLate: await alarm(() => 5000, 0), clock5sWrong: await alarm(() => 100, 5000) };

const proof = 'ordertime-results.json', results = [
    { id: 'A4 orders', test: '72 rules at once: wait between "condition matched" and "order sent"', expected: 'no order waits for the disk: all sent within 1 s', actual: { round1: one, round2: two }, status: two.over1s === 0 && two.orders > 500 ? 'PASS' : 'FAIL', proof },
    { id: 'A4 log', test: '"Order sent" in the trade log while the disk is 300 ms slower', expected: 'the moment the order really leaves', actual: { rows, decided }, status: rows.length === 1 && Math.abs(rows[0].differenceMs) <= 5 && rows[0].waitedForTheDiskMs >= 295 ? 'PASS' : 'FAIL', proof },
    { id: 'X-clock-alarm slow app', test: 'The clock warning when the app is behind, and when the clock is wrong', expected: 'the clock is blamed only when it is wrong', actual: clock, status: !clock.normal.length && !clock.someTicksLate.length && clock.appAlways5sLate.length > 0 && clock.appAlways5sLate.every((x) => /app is behind/.test(x)) && clock.clock5sWrong.length > 0 && clock.clock5sWrong.every((x) => /run NTP sync/.test(x)) ? 'PASS' : 'FAIL', proof }
];
fs.writeFileSync(`${OUT}/ordertime-results.json`, JSON.stringify(results, null, 1));
const text = results.map((r) => `${r.status} ${r.id} ${JSON.stringify(r.actual)}`).join('\n'); fs.writeFileSync(`${OUT}/run.out`, text); process.stdout.write(`${text}\n`); process.exit(0);
