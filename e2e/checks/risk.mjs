// Tries the new risk service with the real paper broker and account manager, then with a pretended live broker.
//   node risk.mjs        (about 40 s, parts run at the same time)
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const B = 'file:///C:/Users/pp/OneDrive/Desktop/p001/p001/backend/src/';
const { MultiAccountManager } = await import(B + 'accounts/multiAccountManager.js');
const { PaperBroker } = await import(B + 'broker/paperBroker.js');
const { BrokerRouter } = await import(B + 'broker/brokerAdapter.js');
const { RiskManagementService } = await import(B + 'services/riskManagementService.js');
const { DurableOrderStore } = await import(B + 'services/durableOrderStore.js');
const { isMarketOpen } = await import(B + 'services/historicalCandleService.js');
const { BrokerReconciliationService } = await import(B + 'services/brokerReconciliationService.js');
const { EventEmitter } = await import('node:events');
const keep = setInterval(() => {}, 1000);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
console.log = ((log) => (...a) => { if (!/^RISK |^\{?\s*$/.test(String(a[0]))) log(...a); })(console.log);
let bad = 0; const out = [];
const check = (name, ok, info) => { if (!ok) bad += 1; out.push(`${ok ? 'ok  ' : 'BAD '} ${name}  ${JSON.stringify(info)}`); };
let n = 0;

function world({ settings = {}, live = null, file = null, validFrom = () => 0, paper = new PaperBroker(1_000_000, { pricesValidFrom: validFrom }) } = {}) {
    const id = n += 1;
    const router = live ? live(paper) : new BrokerRouter({ paperBroker: paper });
    const manager = new MultiAccountManager({ store: { load: async () => [], save: async () => {} }, durableOrderStore: new DurableOrderStore({ filePath: path.join(dir, `o${id}.json`) }) });
    const stateFile = file || path.join(dir, `r${id}.json`);
    const risk = new RiskManagementService({ brokerRouter: router, accountManager: manager, stateFile, settingsStore: { getSettings: () => ({ settings: { risk: settings } }) } });
    const events = []; for (const e of ['risk:exit', 'risk:locked', 'risk:unlocked']) risk.on(e, (x) => events.push([e.slice(5), x?.strategyId || x?.reason || '', x?.quantity ?? '', x?.exitPrice ?? null, x?.reason || '']));
    let t = 0;
    const w = {
        paper, router, manager, risk, events, stateFile, settings,
        price: async (p, sym = 'AAA', spread = 0) => { paper.updateQuote(sym, { ltp: p, bid: p - spread, ask: p + spread }); await risk.processTick(sym, p); },
        order: (side, price, q = 65, o = {}) => manager.executeOrder({ primaryRouter: router, riskService: risk, entryPrice: price, tradeId: `T${t += 1}`, strategyId: o.strategyId || 'algo1', manageOwnStops: o.own || false, params: { tradingsymbol: o.sym || 'AAA', transactiontype: side, quantity: String(q), price: String(price), ordertype: 'LIMIT', automated: !o.manual, producttype: 'INTRADAY', exchange: o.exchange || 'NFO', symboltoken: '1' } }),
        pos: (sym = 'AAA') => { const p = risk.positions.get(sym); return p ? { q: p.quantity, avg: p.entryPrice, sl: p.stopLoss, own: Object.fromEntries(Object.values(p.strategyOwners).map((o) => [o.strategyId, o.quantity])) } : null; },
        types: () => risk.eventLog.map((e) => e.type).reverse()
    };
    return w;
}

const paperParts = {
    // The main account and an added account hold the same contract: two positions, not one.
    async twoAccounts() {
        const settings = { sl_enabled: true, sl_points: 5 };
        const w = world({ settings }); const paper2 = new PaperBroker(1_000_000);
        w.manager.accounts.set('acc2', { id: 'acc2', label: 'Second', enabled: true, quantity: 1, credentials: {}, brokerRouter: new BrokerRouter({ paperBroker: paper2 }) });
        const price = async (p) => { paper2.updateQuote('AAA', { ltp: p, bid: p, ask: p }); await w.price(p); await sleep(5); };
        const buy2 = (q = 195) => w.manager.executeOrder({ accountId: 'acc2', primaryRouter: w.router, riskService: w.risk, entryPrice: 101, tradeId: `S${Math.random()}`, params: { tradingsymbol: 'AAA', transactiontype: 'BUY', quantity: String(q), price: '101', ordertype: 'LIMIT', automated: true, producttype: 'INTRADAY', exchange: 'NFO', symboltoken: '1' } });
        const reconcile = () => new BrokerReconciliationService({ brokerRouter: w.router, accountManager: w.manager, riskService: w.risk, fillTracker: w.manager.fillTracker }).reconcile();
        const list = () => [...w.risk.positions.values()].map((p) => `${p.accountId}:${p.symbol}:${p.quantity}`).sort().join(' ');
        const held = () => [w.paper.netQuantity('AAA'), paper2.netQuantity('AAA')];
        await price(100); await w.order('BUY', 101, 130); await buy2(); const both = list(); await reconcile(); const after = list();
        check('same contract in two accounts: two entries, the comparison with the accounts changes nothing', both === 'PRIMARY:AAA:130 acc2:AAA:195' && after === both && w.events.length === 0, { both, after, events: w.events });
        const exit = await w.risk.exitPosition({ symbol: 'AAA', quantity: 195, reason: 'SIGNAL_EXIT', price: 100, contract: { token: '1', exchange: 'NFO', side: 'BUY', accountId: 'acc2' } }); await exit?.ended;
        check('EXIT of the added account sells only there', exit?.quantity === 195 && list() === 'PRIMARY:AAA:130' && held().join() === '130,0', { list: list(), held: held() });
        await buy2(); await w.risk.save(); const v = world({ file: w.stateFile, paper: w.paper, settings }); await v.risk.init(); const saved = [...v.risk.unconfirmed.values()].map((p) => `${p.accountId}:${p.quantity}`).sort().join(' ');
        check('both are saved and read again after a restart', saved === 'PRIMARY:130 acc2:195', saved);
        await price(95); check('the stop loss closes both, each in its own account', list() === '' && held().join() === '0,0' && w.events.filter((e) => e[4] === 'SL_HIT').length === 2, { held: held(), events: w.events });
        await price(100); await w.order('BUY', 101, 65); await buy2(65); const r = await w.risk.exitAll(); await sleep(5);
        check('Exit All closes both', list() === '' && held().join() === '0,0' && r.closed.length === 2 && r.waiting.length === 0, { r, held: held() });
    },
    async stopLoss() {
        const w = world({ settings: { sl_enabled: true, sl_points: 5, csl_enabled: true, csl_max_count: 2 } });
        await w.price(100); await w.order('BUY', 101); const p = w.pos(); await w.price(96); const still = w.pos()?.q; await w.price(95); await sleep(5);
        check('stop loss closes once', p.sl === 95 && still === 65 && !w.pos() && w.paper.netQuantity('AAA') === 0 && w.events.length === 1, { p, events: w.events, types: w.types() });
        await w.price(100); await w.order('BUY', 101); await w.price(94); await sleep(5);
        const r = await w.order('BUY', 95);
        check('second stop loss stops trading', w.risk.haltReason === 'CONSECUTIVE_SL_LIMIT' && r.status === 'REJECTED', { reason: r.error, events: w.events });
    },
    async twins() {
        const w = world({ settings: { sl_enabled: true, sl_points: 5 } });
        await w.price(100); await w.order('BUY', 101); await w.price(110); await w.order('BUY', 111, 65, { strategyId: 'haHold', own: true }); const both = w.pos();
        await w.price(95); await sleep(5); const left = w.pos();
        check('stop of Algo 1 leaves the contracts of Algo 2 alone', both.q === 130 && both.sl === 95 && left?.q === 65 && left.avg === 110 && w.paper.netQuantity('AAA') === 65, { both, left, events: w.events });
        const again = () => w.risk.exitPosition({ symbol: 'AAA', strategyId: 'haHold', owner: 'haHold:leg', quantity: 65, reason: 'TARGET', price: 95, silent: true });
        const [a, b] = await Promise.all([again(), again()]); const c = await (await again()).ended;
        const end = await a.ended;
        check('own exit of Algo 2: one order, second call does nothing, no event', b === null && c.status === 'NOT_HELD' && end.filledQty === 65 && w.paper.netQuantity('AAA') === 0 && w.events.length === 1, { end, events: w.events });
    },
    async ctcAndLock() {
        const w = world({ settings: { sl_enabled: true, sl_points: 5, ctc_enabled: true, ctc_trigger_points: 4, ctc_lock_points: 1 } });
        await w.price(100); await w.order('BUY', 101); await w.price(104); const armed = w.pos().sl; await w.price(101.5); const open = !!w.pos(); await w.price(101); await sleep(5);
        check('cost to cost', armed === 101 && open && !w.pos() && w.events[0]?.[4] === 'CTC_COST_EXIT', { armed, events: w.events });
        const v = world({ settings: { pl_enabled: true, pl_trigger_amount: 500, pl_lock_amount: 200 } });
        await v.price(100); await v.order('BUY', 101); await v.price(108); await v.price(104); const open2 = !!v.pos(); await v.price(103); await sleep(5);
        check('profit lock', open2 && !v.pos() && v.events[0]?.[4] === 'PROFIT_LOCK_EXIT', { events: v.events, types: v.types() });
    },
    async exitAll() {
        const w = world();
        await w.price(100); await w.price(50, 'BBB'); await w.order('BUY', 101); await w.order('BUY', 51, 65, { sym: 'BBB', strategyId: 'haHold', own: true });
        const waits = await w.order('BUY', 80, 65, { manual: true }); const sell = await w.order('SELL', 120, 65, { manual: true });
        const t0 = Date.now(); const r = await w.risk.exitAll();
        const book = (await w.paper.getOrderBook()).data.map((o) => `${o.transactiontype} ${o.tradingsymbol} ${o.status}`);
        check('Exit All closes both and cancels the waiting orders', waits.pending && sell.pending && r.closed.length === 2 && r.waiting.length === 0 && r.cancelled === 2 && w.paper.positions.length === 0, { ms: Date.now() - t0, r, book, events: w.events });
        await w.price(121); check('nothing is bought or sold afterwards', w.paper.positions.length === 0, {});
    },
    async exitAllEntryUnderWay() {
        const w = world(); await w.price(100); w.paper.configureSimulation({ fillDelayMs: 300 });
        const e = w.order('BUY', 101); await sleep(20); const r = await w.risk.exitAll(); const end = await (await e).settled; await sleep(600);
        check('Exit All while a buy is under way', w.paper.netQuantity('AAA') === 0 && !w.pos(), { r, end: [end.status, end.reason], events: w.events });
    },
    async universal() {
        const w = world({ settings: { ue_enabled: true, ue_max_loss: 1000, csl_enabled: true, csl_max_count: 1, sl_enabled: true, sl_points: 2 } });
        await w.price(100); await w.price(50, 'BBB'); await w.order('BUY', 101); await w.order('BUY', 51, 650, { sym: 'BBB', strategyId: 'haHold', own: true });
        await w.price(98); await sleep(5); const first = w.risk.haltReason; await sleep(1050); await w.price(48, 'BBB'); await sleep(30);
        check('daily max loss still works after a stop by consecutive losses', first === 'CONSECUTIVE_SL_LIMIT' && w.risk.haltReason === 'UNIVERSAL_MAX_LOSS' && w.paper.positions.length === 0, { day: w.risk.getStatus().dayPnl, events: w.events });
        const v = world({ settings: { ue_enabled: true, ue_max_loss: 1000 } });
        await v.price(100); await v.order('BUY', 101, 650); v.paper.updateQuote('AAA', { ltp: 98, bid: 98, ask: 98 }); v.risk.positions.get('AAA').lastLtp = 98; const r = await v.order('BUY', 99); await sleep(30);
        check('a new order that meets the max loss is refused and everything is closed', r.status === 'REJECTED' && v.paper.positions.length === 0, { error: r.error, types: v.types() });
        const u = world({ settings: { ue_enabled: true, ue_max_loss: 1000 } });
        await u.price(100); await u.order('BUY', 101, 650); await u.price(103); await u.order('SELL', 102, 650); await sleep(5); await u.order('BUY', 104, 650); await sleep(1050); await u.price(101.2); await sleep(20);
        check('loss of one trade after a bigger profit is no max loss', !u.risk.halted && !!u.pos(), { day: u.risk.getStatus().dayPnl });
    },
    async restart() {
        const w = world({ settings: { sl_enabled: true, sl_points: 5 } }); await w.price(100); await w.order('BUY', 101); await w.order('BUY', 101, 65, { strategyId: 'haHold', own: true });
        w.router.placeOrder = async () => ({ status: false, message: 'refused' }); await w.price(95); await sleep(50); await w.risk.save();
        const saved = JSON.parse(fs.readFileSync(w.stateFile, 'utf8'));
        const v = world({ settings: { sl_enabled: true, sl_points: 5 }, file: w.stateFile, paper: w.paper }); v.router = new BrokerRouter({ paperBroker: w.paper }); v.risk.brokerRouter = v.router; await v.risk.init();
        const before = { unwatched: v.risk.getStatus().unwatched.length, watched: v.risk.positions.size }; await v.price(97); const untouched = w.paper.netQuantity('AAA');
        v.risk.confirmPosition('AAA'); await v.price(97); await sleep(20);
        check('an exit interrupted by a restart is finished', saved.pendingExits.length === 1 && before.unwatched === 1 && before.watched === 0 && untouched === 130 && v.pos()?.q === 65 && v.pos().own.haHold === 65 && w.paper.netQuantity('AAA') === 65, { pending: saved.pendingExits.map((p) => [p.owner.slice(0, 11), p.quantity, p.reason]), before, after: v.pos(), events: v.events });
    },
    async feedDown() {
        let from = 0; const w = world({ settings: {}, validFrom: () => from }); await w.price(100); await w.order('BUY', 101); from = Infinity;
        const p = w.risk.exitAll(); await sleep(400); const during = { q: w.pos().q, exiting: w.risk.getStatus().positions[0].exiting }; from = Date.now(); await w.price(80); const r = await p;
        check('Exit All while the feed is down sells at the first new price', during.q === 65 && during.exiting === 65 && r.closed.length === 1 && w.events[0]?.[3] === 80, { during, r, events: w.events });
    },
    async manualSell() {
        const w = world(); await w.price(100); await w.order('BUY', 101, 65, { strategyId: 'haHold', own: true }); await w.order('BUY', 101); const wait = await w.order('SELL', 110, 65, { manual: true }); await w.order('SELL', 99, 65, { manual: true });
        const a = w.pos(); await w.order('SELL', 99, 65, { manual: true }); await sleep(10);
        check('manual sells take the manual contracts first, and a waiting sell is cancelled when nothing is left', wait.pending && a.own.haHold === 65 && !a.own.algo1 && !w.pos() && w.paper.waitingOrders.size === 0, { a, events: w.events, types: w.types().slice(-4) });
    }
};

// ---- a pretended live broker: orders are answered after 20 ms and filled as the script says
function liveBroker(script) {
    const st = { orders: [], net: 0, calls: { positions: 0, status: 0, book: 0 }, script };
    const make = (paper) => ({
        st, paperBroker: paper, getMode: () => 'LIVE', isPaperMode: () => false, accountChanged() {},
        async placeOrder(p) { await sleep(20); const s = st.script.shift() || { fill: 1 }; if (s.refuse) return { status: false, message: s.refuse }; const o = { orderid: `L${st.orders.length + 1}`, uniqueorderid: `U${st.orders.length + 1}`, tradingsymbol: p.tradingsymbol, transactiontype: p.transactiontype, quantity: Number(p.quantity), price: Number(p.price), ordertag: p.ordertag, status: 'open', filledshares: 0, averageprice: 0 }; st.orders.push(o); const q = Math.round(o.quantity * (s.fill ?? 1) / 65) * 65; if (q > 0) { o.filledshares = q; o.averageprice = o.price; o.status = q >= o.quantity ? 'complete' : 'open'; st.net += p.transactiontype === 'BUY' ? q : -q; } if (s.lose) return {}; return { status: true, data: { orderid: o.orderid, uniqueorderid: o.uniqueorderid } }; },
        async cancelOrder({ orderid }) { await sleep(20); const o = st.orders.find((x) => x.orderid === orderid); if (o && o.status === 'open') o.status = 'cancelled'; return { status: true }; },
        async getOrderStatus(u) { st.calls.status += 1; await sleep(20); const o = st.orders.find((x) => x.uniqueorderid === u); return { status: true, data: { ...o, orderstatus: o.status } }; },
        async getOrderBook() { st.calls.book += 1; return { status: true, data: st.orders.map((o) => ({ ...o })) }; },
        async getPositions() { st.calls.positions += 1; return { status: true, askedAt: Date.now(), data: st.net ? [{ tradingsymbol: 'AAA', netqty: String(st.net), producttype: 'INTRADAY', pnl: '0' }] : [] }; },
        async getAccountSummary() { return { rms: null, positions: null }; }
    });
    return { st, make };
}
const liveParts = {
    async partSold() {
        const l = liveBroker([{ fill: 1 }, { fill: 0.5 }, { fill: 1 }]); const w = world({ live: l.make, settings: { sl_enabled: true, sl_points: 5 } });
        await w.price(100); const b = await w.order('BUY', 101, 130, { exchange: 'MCX' }); const atOnce = w.pos(); await b.settled; const held = w.pos()?.q;
        w.paper.updateQuote('AAA', { ltp: 95, bid: 95, ask: 95 }); await w.risk.processTick('AAA', 95); for (const p of [94, 93]) await w.risk.processTick('AAA', p); await sleep(6000);
        check('live: entry is booked only when filled; a half sold exit is finished', atOnce === null && held === 130 && l.st.net === 0 && !w.pos() && w.events.length === 1, { orders: l.st.orders.map((o) => `${o.transactiontype} ${o.quantity} ${o.price} ${o.status} ${o.filledshares}`), events: w.events, calls: l.st.calls });
    },
    async soldElsewhere() {
        const l = liveBroker([{ fill: 1 }, { refuse: 'no position' }]); const w = world({ live: l.make, settings: { sl_enabled: true, sl_points: 5 } });
        await w.price(100); await (await w.order('BUY', 101, 65, { exchange: 'MCX' })).settled; l.st.net = 0; await w.risk.processTick('AAA', 94); await sleep(3000);
        check('live: refused exit finds out that the position is gone', !w.pos() && l.st.orders.length === 1 && w.events[0]?.[3] === null, { events: w.events, types: w.types(), calls: l.st.calls });
    },
    async lostAnswer() {
        const l = liveBroker([{ fill: 1, lose: true }]); const w = world({ live: l.make }); await w.price(100); const r = await w.order('BUY', 101, 65, { exchange: 'MCX' }); const end = await r.settled;
        check('live: lost answer, order found by its tag, bought once', r.status === 'UNKNOWN' && end.status === 'FILLED' && w.pos()?.q === 65 && l.st.orders.length === 1, { end: [end.status, end.avgPrice, end.waitedMs] });
    },
    async exitAllOnTheWire() {
        const l = liveBroker([{ fill: 0 }]); const w = world({ live: l.make }); await w.manager.durableOrderStore.load(); await w.price(100); const e = w.order('BUY', 101, 65, { exchange: 'MCX' }); await sleep(5); const r = await w.risk.exitAll(); const end = await (await e).settled;
        check('live: Exit All while a buy is on its way to the broker', end.status === 'NOT_FILLED' && l.st.orders[0].status === 'cancelled' && r.cancelled === 1, { r, end: [end.status, end.reason] });
    }
};
const only = process.argv[2]; const parts = { ...paperParts, ...(isMarketOpen('MCX') ? liveParts : {}) };
if (!isMarketOpen('MCX')) out.push('live parts skipped: MCX is closed now');
await Promise.all(Object.entries(parts).filter(([k]) => !only || k === only).map(([k, f]) => f().catch((e) => check(k, false, String(e.stack).slice(0, 400)))));
clearInterval(keep); fs.rmSync(dir, { recursive: true, force: true });
process.stdout.write(`${out.join('\n')}\n${bad} bad of ${out.length}\n`); process.exit(0);
