// Live only, found in the code: the app limits its own requests to Angel (open positions: 20 a minute, 200 an hour, 400 a day).
// Is that enough for a trading day, and what happens when it is used up?
// The app's own classes run here (request gate, LiveBroker, 30-second account poll, 30-second position check, tick pipeline, risk rules).
// Angel is a stub: nothing is sent anywhere, orders are only counted. The clock jumps from second to second, 09:15 to 15:30.
//   node livelimits.mjs   (~20 s, no browser)
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import * as S from './stack.mjs';

const s = S.paths(process.env.RUN || 'func4', { api: 18084, web: 15177, fake: 19084 });
if (!process.env.LIMITS_CHILD) { // one process for each case: the request gate is a single object for the whole app
    const run = (c) => new Promise((ok) => { const p = spawn(process.execPath, ['--max-old-space-size=160', '--import', pathToFileURL(`${S.E2E}/preload.mjs`).href, `${S.E2E}/livelimits.mjs`],
        { cwd: `${s.app}/backend`, env: { ...S.env(s, 0), PROBE_FILE: '', LIMITS_CHILD: JSON.stringify(c) }, stdio: ['ignore', 'pipe', 'inherit'] }); let out = ''; p.stdout.on('data', (d) => { out += d; }); p.on('exit', () => ok(JSON.parse(out.split('\n').find((l) => l.startsWith('RESULT ')).slice(7)))); });
    const off = await run({ ue: false, fall: '14:00:00' }), early = await run({ ue: true, fall: '09:40:00' }), late = await run({ ue: true, fall: '11:00:00' });
    const min = (a, b) => (Date.parse(`2026-12-24T${b}+05:30`) - Date.parse(`2026-12-24T${a}+05:30`)) / 60_000;
    const results = [
        { id: 'A3-live-limit', test: 'Live only (functions called directly, clock running fast): the 30-second account update and the 30-second position check, 09:15 to 15:30', expected: 'both go on until 15:30', actual: off, status: min(off.lastAccountUpdate, '15:30:00') < 2 && min(off.lastPositionCheck, '15:30:00') < 2 ? 'PASS' : 'FAIL', proof: 'livelimits-results.json' },
        { id: 'A3-live-universal', test: 'Live only (the same): Universal Exit is on, one open trade with a 5-point Stop Loss, the price falls 10 points', expected: 'the Stop Loss sells on the tick of the fall', actual: { fallAt0940: early, fallAt1100: late }, status: [early, late].every((x) => x.stopLossSentAt !== 'never' && min(x.priceFellAt, x.stopLossSentAt) < 0.1) ? 'PASS' : 'FAIL', proof: 'livelimits-results.json' }
    ];
    fs.writeFileSync(`${s.logs}/livelimits-results.json`, JSON.stringify(results, null, 1));
    for (const r of results) console.log(`${r.status} ${r.id} ${JSON.stringify(r.actual)}`);
    console.log(`blocked outside connections: ${fs.existsSync(`${s.logs}/blocked.log`) ? 'YES' : 'none'}`);
} else {
    const { ue, fall } = JSON.parse(process.env.LIMITS_CHILD);
    const app = (f) => import(pathToFileURL(`${s.app}/backend/src/${f}`).href);
    const { angelRateGate } = await app('broker/angelRateGate.js');
    const { LiveBroker } = await app('broker/liveBroker.js');
    const { AccountPollingService } = await app('services/accountPollingService.js');
    const { BrokerReconciliationService } = await app('services/brokerReconciliationService.js');
    const { RiskManagementService } = await app('services/riskManagementService.js');
    const { AutomationPipeline } = await app('automation/automationPipeline.js');
    const { MultiAccountManager } = await app('accounts/multiAccountManager.js');
    const { OrderFillTracker } = await app('services/orderFillTracker.js');

    const Real = Date, at = (hms) => Real.parse(`2026-12-24T${hms}+05:30`); let now = at('09:15:00');
    globalThis.Date = new Proxy(Real, { construct: (T, a, N) => Reflect.construct(T, a.length ? a : [now], N), get: (T, p) => (p === 'now' ? () => now : Reflect.get(T, p)) });
    const ist = (ms) => new Real(ms + 19_800_000).toISOString().slice(11, 19);
    let sleepers = []; angelRateGate.now = () => now; angelRateGate.sleep = (ms) => new Promise((r) => { sleepers.push([now + ms, r]); });

    const SYM = 'NIFTY12JAN2725000CE'; let price = 101, held = 65; const asked = [], orders = [];
    const list = () => ({ status: true, message: 'SUCCESS', data: held ? [{ tradingsymbol: SYM, symboltoken: '1', exchange: 'NFO', producttype: 'INTRADAY', netqty: String(held), buyqty: '65', sellqty: '0', buyavgprice: '100', sellavgprice: '0', ltp: String(price), pnl: String((price - 100) * held) }] : [] });
    const sdk = { getPosition: async () => { asked.push(now); return list(); }, getRMS: async () => ({ status: true, data: { net: '1000000', availablecash: '1000000' } }), getHolding: async () => ({ status: true, data: [] }), getOrderBook: async () => ({ status: true, data: [] }), getTradeBook: async () => ({ status: true, data: [] }) };
    const session = { getValidSession: async () => ({}), getSdk: () => sdk, credentials: { clientCode: 'TEST001' } };
    const live = new LiveBroker(session, () => true, () => false); // read functions only: its order functions stay locked
    const router = { isPaperMode: () => false, getMode: () => 'STUB', getAccountSummary: (o) => live.getAccountSummary(o), getPositions: (o) => live.getPositions(o), getOrderBook: (o) => live.getOrderBook(o), getTradeBook: (o) => live.getTradeBook(o),
        placeOrder: async (p) => { orders.push({ at: ist(now), side: p.transactiontype, quantity: Number(p.quantity), price }); held = 0; return { status: true, data: { orderid: 'STUB1', uniqueorderid: 'STUB1' } }; },
        getOrderStatus: async () => ({ status: true, data: { orderid: 'STUB1', uniqueorderid: 'STUB1', tradingsymbol: SYM, status: 'complete', orderstatus: 'complete', filledshares: orders[0].quantity, quantity: orders[0].quantity, averageprice: orders[0].price } }), cancelOrder: async () => ({ status: true }) };
    const account = new AccountPollingService(live, () => true); // the app polls it in live mode only
    const tracker = new OrderFillTracker({ ownClock: false }), manager = new MultiAccountManager({ store: { load: async () => [], save: async () => {} }, fillTracker: tracker });
    const risk = new RiskManagementService({ brokerRouter: router, accountManager: manager, stateFile: `${s.logs}/livelimits-risk-${ue}-${fall.slice(0, 2)}.json`, settingsStore: { getSettings: () => ({ settings: { risk: { sl_enabled: true, sl_points: 5, ue_enabled: ue, ue_max_loss: 5000 } } }) } });
    const recon = new BrokerReconciliationService({ brokerRouter: router, accountManager: manager, riskService: risk, fillTracker: tracker }); let lastCheck = 0, failedChecks = 0;
    const pipeline = new AutomationPipeline({ riskService: risk });
    risk.registerEntry({ symbol: SYM, side: 'BUY', quantity: 65, entryPrice: 100, exchange: 'NFO', token: '1', strategyId: 'algo1' });

    let ticksWaiting = 0, sent = 0, done = 0, longestWaitSec = 0; const oldest = [];
    const end = at('15:30:00'), falls = at(fall);
    for (let sec = 0; now <= end; sec += 1) {
        if (sec % 30 === 0) { void account.poll(); if (sec) void recon.reconcile().then((r) => { if (r.errors.positions) failedChecks += 1; else lastCheck = r.reconciledAt; }); } // as at the end of bootstrap() in server.js
        if (now >= falls) price = 90;
        tracker.runDue(now);
        const t0 = now; sent += 1; oldest.push(t0); pipeline.ingestTick({ symbol: SYM }, { ltp: price }, now);
        void (pipeline.queues.get(SYM) || Promise.resolve()).then(() => { done += 1; longestWaitSec = Math.max(longestWaitSec, (now - t0) / 1000); });
        for (let q = 0; q < 4; q += 1) { const due = sleepers.filter((x) => x[0] <= now); if (due.length) { sleepers = sleepers.filter((x) => x[0] > now); due.forEach((x) => x[1]()); } await new Promise((r) => setImmediate(r)); now += 250; }
    }
    ticksWaiting = sent - done;
    console.log(`RESULT ${JSON.stringify({ universalExit: ue ? 'on' : 'off', positionRequests: asked.length, lastPositionRequest: ist(asked.at(-1)), lastAccountUpdate: ist(account.snapshot.updatedAt), lastPositionCheck: ist(lastCheck), failedPositionChecks: failedChecks, priceFellAt: fall, stopLossSentAt: orders[0]?.at || 'never', orders: orders.length, longestWaitOfATickMin: Math.round(longestWaitSec / 6) / 10, ticksNeverHandled: ticksWaiting })}`);
    process.exit(0);
}
