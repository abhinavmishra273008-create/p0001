// Live only, found in the code: (1) what does the app conclude when Angel refuses or does not answer the request for the open positions?
// (2) What when an order reaches Angel but the answer is lost? (The order manager gets a stub here: nothing is sent anywhere.)
// There is no screen for this in paper mode, so the app's own classes are called directly in a test copy: SessionManager (login),
// LiveBroker.getPositions (read only), BrokerReconciliationService (runs every 30 s in the app) and RiskManagementService.
// Part 2 runs Algo 1 with a rule (see checks/algoworld.mjs). Angel is a small local server. No live mode, no order function is called.
//   node liveread.mjs   (~100 s)
import fs from 'node:fs';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import * as S from './stack.mjs';

const s = S.paths(process.env.RUN || 'func4', { api: 18084, web: 15177, fake: 19084 });
if (!process.env.LIVEREAD_CHILD) {
    const child = spawn(process.execPath, ['--import', pathToFileURL(`${S.E2E}/preload.mjs`).href, `${S.E2E}/liveread.mjs`],
        { cwd: `${s.app}/backend`, env: { ...S.env(s, S.offsetAt('11:00')), PROBE_FILE: '', LIVEREAD_CHILD: '1', APP_SRC: pathToFileURL(`${s.app}/backend/src/`).href }, stdio: 'inherit' });
    child.on('exit', (c) => process.exit(c));
} else {
    const app = (f) => import(pathToFileURL(`${s.app}/backend/src/${f}`).href);
    const { SessionManager } = await app('auth/sessionManager.js');
    const { LiveBroker } = await app('broker/liveBroker.js');
    const { BrokerReconciliationService } = await app('services/brokerReconciliationService.js');
    const { RiskManagementService } = await app('services/riskManagementService.js');
    const { MultiAccountManager } = await app('accounts/multiAccountManager.js');

    const SYM = 'NIFTY12JAN2725000CE';
    let mode = 'answers', orders = 0;
    const jwt = `x.${Buffer.from(JSON.stringify({ exp: 4_000_000_000 })).toString('base64url')}.y`;
    const position = { tradingsymbol: SYM, symboltoken: '1', exchange: 'NFO', producttype: 'INTRADAY', netqty: '65', buyqty: '65', sellqty: '0', buyavgprice: '100', sellavgprice: '0', ltp: '101' };
    const start = () => new Promise((ok) => {
        const srv = http.createServer((req, res) => {
            const say = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
            if (/placeOrder|modifyOrder|cancelOrder/i.test(req.url)) { orders += 1; return say(500, {}); }
            if (/loginByPassword|generateTokens/.test(req.url)) return say(200, { status: true, message: 'SUCCESS', data: { jwtToken: jwt, feedToken: 'f', refreshToken: 'r' } });
            if (/getPosition/i.test(req.url)) {
                if (mode === 'refused') return say(200, { status: false, message: 'Something Went Wrong, Please Try After Sometime', errorcode: 'AB1004', data: null });
                if (mode === 'error 500') return say(500, { message: 'Internal Server Error' });
                if (mode === 'too many requests') return say(403, { message: 'Access denied because of exceeding access rate' });
                return say(200, { status: true, message: 'SUCCESS', data: mode === 'really sold' ? [] : [position] });
            }
            return say(200, { status: true, message: 'SUCCESS', data: [] });
        });
        srv.listen(s.fake, '127.0.0.1', () => ok(srv));
    });
    let server = await start();
    const session = new SessionManager({ clientCode: 'TEST001' });
    const broker = new LiveBroker(session, () => true, () => false);
    broker.getMode = () => 'LIVE'; broker.isPaperMode = () => false; // the names the order router gives the rest of the app; order functions stay locked (3rd argument above)
    const manager = new MultiAccountManager({ store: { load: async () => [], save: async () => {} } });
    const risk = new RiskManagementService({ brokerRouter: broker, accountManager: manager, stateFile: `${s.logs}/liveread-risk.json`, settingsStore: { getSettings: () => ({ settings: { risk: { sl_enabled: true, sl_points: 5 } } }) } });
    let recon; const exits = []; risk.on('risk:exit', (e) => exits.push(e.reason));
    const watch = () => { risk.positions.clear(); exits.length = 0; risk.registerEntry({ symbol: SYM, side: 'BUY', quantity: 65, entryPrice: 100, exchange: 'NFO', token: '1', strategyId: 'algo1' }); risk.positions.get(SYM).changedAt = 0; recon = new BrokerReconciliationService({ brokerRouter: broker, accountManager: manager, riskService: risk, fillTracker: manager.fillTracker }); }; // each case is the first comparison after a start: that one decides at once
    await session.getValidSession();

    const out = []; const keepAlive = setInterval(() => {}, 1000); // with the server closed nothing else keeps the process running
    for (mode of ['answers', 'refused', 'error 500', 'no connection', 'too many requests']) {
        await S.sleep(5300); // the app keeps an answer for 5 s
        watch();
        if (mode === 'no connection') { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
        const within = (p, ms) => Promise.race([p, S.sleep(ms).then(() => null)]); // with "too many requests" the app waits and asks again by itself
        const raw = await within(broker.getPositions().then((x) => JSON.stringify(x), (e) => `error: ${e.message}`), 8000) || 'the app waits and asks again';
        const snap = await within(recon.reconcile({ fresh: true }), 15_000);
        const gone = !risk.positions.has(SYM) || exits.length > 0;
        out.push({ angel: mode, whatTheLibraryReturns: raw.slice(0, 130), appSawAnError: !snap || Boolean(snap.errors.positions), stopLossStillWatched: risk.positions.get(SYM)?.stopLoss ?? 'no: position dropped', theAppThinksTheTradeIsClosed: gone });
        console.log(JSON.stringify(out.at(-1)));
        if (mode === 'no connection') server = await start();
    }
    // The opposite: Angel really shows no position any more. While the app runs, two lists 60 s apart must say so.
    mode = 'answers'; watch(); await recon.reconcile({ fresh: true }); mode = 'really sold'; const kept = [];
    for (const wait of [5300, 62_000]) { await S.sleep(wait); await recon.reconcile({ fresh: true }); kept.push(risk.positions.has(SYM)); }
    out.push({ angel: 'sold outside the app', knownAfterTheFirstList: kept[0], knownAfterAList60sLater: kept[1], exits: [...exits] }); console.log(JSON.stringify(out.at(-1)));
    const sold = out.at(-1), soldRight = sold.knownAfterTheFirstList && !sold.knownAfterAList60sLater;
    const bad = out.filter((x) => !['answers', 'sold outside the app'].includes(x.angel) && x.theAppThinksTheTradeIsClosed);
    const r = { id: 'A3-live-positions', test: 'Live only (functions called directly): Angel refuses or does not answer the request for open positions', expected: 'open trades stay known and their stop loss stays active',
        actual: { positionForgottenWhenAngel: bad.map((x) => x.angel), keptWhenAngel: out.filter((x) => x.angel !== 'sold outside the app' && !x.theAppThinksTheTradeIsClosed).map((x) => x.angel), details: out }, status: bad.length || out[0].theAppThinksTheTradeIsClosed || !soldRight ? 'FAIL' : 'PASS', proof: 'liveread-results.json' };
    // (2) With a lost connection the library returns {} instead of an error (see "no connection" above). A rule of Algo 1 buys:
    //     once the order reached Angel, once it did not (then it may be sent again).
    const say = (x) => process.stdout.write(`${x}\n`);
    const { start: world, liveBroker, opt, RULE } = await import('./checks/algoworld.mjs');
    const buyLost = async (script) => {
        const live = liveBroker(script), O = opt(25500, 'CE'); const w = await world({ rules: [{ ...RULE, tradingsymbol: O, exchange: 'NFO' }], live });
        let asked = 0, sent = 0; const book = w.router.getOrderBook, place = w.router.placeOrder; w.router.getOrderBook = (...a) => { asked += 1; return book(...a); }; w.router.placeOrder = (...a) => { sent += 1; return place.apply(w.router, a); };
        await w.tick(O, 100); await S.sleep(5); for (let i = 0; i < 26; i += 1) { await w.tick(O, 101 + i / 10, { wait: false }); await S.sleep(500); } // prices go on, the candle stays green
        return { ordersSent: sent, orderBookAsked: asked, ordersAtAngel: live.st.orders.length, heldAtAngel: live.st.net[O] || 0, tradeInTheApp: w.open('r1')?.quantity ?? 'none', bookedBuys: w.log().map((x) => [x[1], x[2], x[3]]) };
    };
    const [arrived, neverArrived] = await Promise.all([buyLost([{ fill: 1, lose: true }]), buyLost([{ never: true }])]);
    const r2 = { id: 'A3-live-order-lost', test: 'Live only (Algo 1 with a pretended Angel): a buy reaches Angel, but the connection breaks before the answer', expected: 'the app looks into the order book, finds the buy and does not send it again',
        actual: { theBuyReachedAngel: arrived, theBuyNeverArrived: neverArrived }, status: arrived.ordersSent === 1 && arrived.orderBookAsked > 0 && arrived.heldAtAngel === 65 && arrived.tradeInTheApp === 65 && neverArrived.heldAtAngel <= 65 && neverArrived.heldAtAngel === (Number(neverArrived.tradeInTheApp) || 0) ? 'PASS' : 'FAIL', proof: 'liveread-results.json' };
    say(`${r2.status} ${r2.id} ${JSON.stringify(r2.actual)}`);
    fs.writeFileSync(`${s.logs}/liveread-results.json`, JSON.stringify([r, r2], null, 1));
    say(`${r.status} ${r.id} forgotten: ${bad.map((x) => x.angel).join(', ') || 'never'}; order requests: ${orders}; blocked outside connections: ${fs.existsSync(`${s.logs}/blocked.log`) ? 'YES' : 'none'}`);
    process.exit(0);
}
