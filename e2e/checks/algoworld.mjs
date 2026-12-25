// A small app without a server: real rule store, candles, pipeline, risk service, account manager and paper broker.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
// APP_SRC: the src folder of a test copy (as a file URL); without it the project itself.
const B = process.env.APP_SRC || 'file:///C:/Users/pp/OneDrive/Desktop/p001/p001/backend/src/';
export const load = (file) => import(B + file);
const { MultiAccountManager } = await load('accounts/multiAccountManager.js');
const { PaperBroker } = await load('broker/paperBroker.js');
const { BrokerRouter } = await load('broker/brokerAdapter.js');
const { RiskManagementService } = await load('services/riskManagementService.js');
const { DurableOrderStore } = await load('services/durableOrderStore.js');
const { InstrumentMasterService } = await load('services/instrumentMasterService.js');
const { ExecutionTimelineTracker } = await load('services/executionTimelineTracker.js');
const { CandleAggregator } = await load('stream/candleAggregator.js');
const { AutomationPipeline } = await load('automation/automationPipeline.js');
const { CentralSignalManager } = await load('accounts/signalManager.js');
const { AlgoRuleStore } = await load('accounts/algoRuleStore.js');
const { HaHoldManager } = await load('accounts/haHoldManager.js');
const { HaHoldRuleStore } = await load('accounts/haHoldRuleStore.js');
const { istMinutes } = await load('services/istTime.js');
const { cloneDefaultIndicatorSettings } = await load('services/indicatorSettingsStore.js').then((m) => m.cloneDefaultIndicatorSettings ? m : load('automation/replayEngine.js').catch(() => ({}))).then((m) => ({ cloneDefaultIndicatorSettings: m.cloneDefaultIndicatorSettings || (() => ({})) }));
export const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'algo-'));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const keep = setInterval(() => {}, 1000);
let bad = 0; export const out = [];
export const check = (name, ok, info) => { if (!ok) bad += 1; out.push(`${ok ? 'ok  ' : 'BAD '} ${name}  ${ok && !process.env.ALL ? '' : JSON.stringify(info)}`); };
export const finish = () => { for (const line of out) process.stdout.write(line + '\n'); process.stdout.write(`${bad} bad of ${out.length}\n`); process.exit(bad ? 1 : 0); };
const print = console.log; console.log = (...a) => { if (process.env.LOG) print(...a); };
const day = (d) => `${String(d.getDate()).padStart(2, '0')}${['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'][d.getMonth()]}${d.getFullYear()}`;
export const EXP = [day(new Date(Date.now() + 4 * 864e5)), day(new Date(Date.now() + 11 * 864e5))];
const short = (e) => e.slice(0, 5) + e.slice(7);
export const opt = (strike, type, e = EXP[0]) => `NIFTY${short(e)}${strike}${type}`;
export function master() {
    const m = new InstrumentMasterService(); let token = 40000; const rows = [];
    const add = (symbol, o) => rows.push({ symbol, token: String(token += 1), name: symbol, expiry: '', strike: null, lotSize: 1, instrumentType: '', exchangeType: 1, exchange: 'NSE', ...o });
    add('Nifty 50', { name: 'NIFTY', instrumentType: 'AMXIDX', token: '99926000' }); add('AAA-EQ', { name: 'AAA' }); add('BBB-EQ', { name: 'BBB' }); add('CRUDE', { exchange: 'MCX', exchangeType: 5, lotSize: 10 });
    for (const e of EXP) for (let s = 25000; s <= 26000; s += 50) for (const t of ['CE', 'PE']) add(opt(s, t, e), { name: 'NIFTY', expiry: e, strike: s, lotSize: 65, instrumentType: 'OPTIDX', exchange: 'NFO', exchangeType: 2 });
    m.symbols = rows; m.indexSymbols(); return m;
}
let n = 0;
export const RULE = { id: 'r1', enabled: true, lots: 1, tradingsymbol: 'AAA-EQ', exchange: 'NSE', entryTrigger: { mode: 'CANDLE_GREEN_TICK' }, exitTrigger: { mode: 'CANDLE_RED_TICK_START' } };
export const RULE2 = { id: 'h1', enabled: true, lots: 1, tradingsymbol: 'AAA-EQ', exchange: 'NSE', maxEntriesPerDay: 20, reentryDelaySec: 0, allowSameCandleReentry: true, entryTrigger: { mode: 'CANDLE_GREEN_TICK' }, haHold: { initialStopEnabled: false, targetPts: 0 } };
export const strike = (o = {}) => ({ tradingsymbol: '', strikeSelection: { enabled: true, underlying: 'NIFTY', expiry: '', optionType: 'BOTH', mode: 'ATM_OFFSET', moneyness: 'ATM', ...o } });
/** Everything of the app that belongs to one start. Pass \`from\` (an earlier world) for a restart on the same files. */
export async function start({ settings = {}, rules = [RULE], live = null, from = null, money = 1_000_000, rules2 = null, settings2 = null, synced = true, chain = null, minute = 600 } = {}) {
    const id = from?.id || (n += 1); const own = path.join(dir, String(id)); fs.mkdirSync(own, { recursive: true });
    const instruments = from?.instruments || master(); const latest = from?.latest || {}; const subs = [];
    const paper = from?.paper || new PaperBroker(money, { instrumentService: instruments });
    const router = live ? live(paper) : new BrokerRouter({ paperBroker: paper });
    const accounts = new MultiAccountManager({ store: { load: async () => [], save: async () => {} }, durableOrderStore: new DurableOrderStore({ filePath: path.join(own, 'orders.json') }) });
    const settingsStore = { getSettings: () => ({ settings: { ...cloneDefaultIndicatorSettings(), risk: settings } }) };
    const timeline = new ExecutionTimelineTracker({ filePath: path.join(own, 'timeline.jsonl') });
    const risk = new RiskManagementService({ brokerRouter: router, accountManager: accounts, instrumentService: instruments, stateFile: path.join(own, 'risk.json'), settingsStore, timelineTracker: timeline, getLiveLtp: (s) => latest[s]?.tick?.ltp || 0 });
    await risk.init(); if (from) for (const s of [...risk.unconfirmed.keys()]) if (paper.netQuantity(s)) risk.confirmPosition(s); else { const q = risk.unconfirmed.get(s).quantity; risk.confirmPosition(s); risk.reducePosition(s, { quantity: q, reason: 'CLOSED_WHILE_APP_WAS_OFF' }); }
    const candles = new CandleAggregator(path.join(own, 'candles')); candles.persistLiveCandle = async () => {};
    const shared = { accountManager: accounts, primaryRouter: router, instrumentService: instruments, getLatestTicks: () => latest, riskService: risk, indicatorStore: settingsStore, candleAggregator: candles, historicalCandleService: null, optionChainService: chain, subscribeSymbol: async (i) => { subs.push(i.symbol); }, timelineTracker: timeline };
    const algo1 = new CentralSignalManager({ ...shared, ruleStore: new AlgoRuleStore(path.join(own, 'algo-rules.json')) });
    const algo2 = rules2 ? new HaHoldManager({ ...shared, ruleStore: new HaHoldRuleStore(path.join(own, 'algo-rules-haHold.json')) }) : null;
    const w = { id, own, instruments, latest, subs, paper, router, accounts, risk, candles, algo1, algo2, timeline, settings, decisions: [], decisions2: [], states: [], rows: [] };
    /** Sets the time of day of both algos (minutes since midnight); it goes on from there. */
    w.clock = (m) => { const shift = m - istMinutes(); for (const a of [algo1, algo2]) if (a) a.minutesOfDay = (at) => istMinutes(at) + shift; };
    w.clock(minute);
    const pipeline = w.pipeline = new AutomationPipeline({ candleAggregator: candles, signalManager: algo1, extraManagers: algo2 ? [algo2] : [], riskService: risk, onTick: (ref, tick, at) => { latest[ref.symbol] = { tick, updatedAt: at, stale: false }; paper.updateQuote(ref.symbol, tick); } }).start();
    algo1.on('algo:decision', (d) => w.decisions.push(d)); algo2?.on('algo:decision', (d) => w.decisions2.push(d)); algo2?.on('algo:transition', (d) => w.states.push(`${d.legKey}:${d.to}(${d.reason})`)); algo1.on('algo:transition', (d) => w.states.push(`${d.legKey}:${d.to}(${d.reason})`)); for (const a of [algo1, algo2]) a?.on('trade:recorded', (r) => w.rows.push(r));
    w.ref = (sym) => instruments.getBySymbol(sym);
    /** One price through the same path as the live feed. */
    w.tick = async (sym, ltp, { wait = true, spread = 0.05 } = {}) => { pipeline.ingestTick(w.ref(sym), { ltp, bid: ltp - spread, ask: ltp + spread }, Date.now()); if (wait) { await pipeline.idle(); await new Promise((r) => setImmediate(r)); await pipeline.idle(); } };
    w.leg = (key) => algo1.ruleStates.get(key); w.open = (key) => algo1.trades.open.get(key); w.log = () => algo1.trades.log.map((r) => [r.legKey, r.side, r.quantity, r.fillPrice, r.reason]);
    w.stop = async () => { pipeline.stop(); algo1.stopScheduleClock(); algo2?.stopScheduleClock(); accounts.fillTracker.stop(); await Promise.all([risk.save(), algo1.trades.save(), algo2?.trades?.save(), accounts.durableOrderStore.flush()]); };
    w.leg2 = (key = 'h1') => algo2.ruleStates.get(key); w.open2 = (key = 'h1') => algo2.trades.open.get(key); w.log2 = () => algo2.trades.log.map((r) => [r.legKey, r.side, r.quantity, r.fillPrice, r.reason]);
    if (!from) { for (const rule of rules) await algo1.ruleStore.saveRule(rule); if (algo2) { for (const rule of rules2) await algo2.ruleStore.saveRule(rule); if (settings2) await algo2.ruleStore.saveSettings(settings2); } }
    await algo1.init(); algo1.setStartupSynced(synced); if (algo2) { await algo2.init(); algo2.setStartupSynced(synced); }
    await algo1.refreshScheduleStates(); await algo2?.refreshScheduleStates();
    return w;
}
/** A pretended live broker: orders are answered after \`ms\`, and filled as the script says ({ fill: 0..1, refuse, lose }). */
export function liveBroker(script = [], ms = 20) {
    const st = { orders: [], net: {}, script };
    const live = (paper) => ({
        st, paperBroker: paper, getMode: () => 'LIVE', isPaperMode: () => false, accountChanged() {},
        async placeOrder(p) { await sleep(ms); const s = st.script.shift() || { fill: 1 }; if (s.refuse) return { status: false, message: s.refuse }; const o = { orderid: `L${st.orders.length + 1}`, uniqueorderid: `U${st.orders.length + 1}`, tradingsymbol: p.tradingsymbol, transactiontype: p.transactiontype, quantity: Number(p.quantity), price: Number(p.price), ordertag: p.ordertag, status: 'open', filledshares: 0, averageprice: 0, at: Date.now() }; if (s.never) return {}; st.orders.push(o); const q = Math.floor(o.quantity * (s.fill ?? 1)); if (q > 0) { o.filledshares = q; o.averageprice = o.price; o.status = q >= o.quantity ? 'complete' : 'open'; st.net[o.tradingsymbol] = (st.net[o.tradingsymbol] || 0) + (o.transactiontype === 'BUY' ? q : -q); } if (s.reject) { o.status = 'rejected'; o.text = s.reject; } if (s.lose) return {}; return { status: true, data: { orderid: o.orderid, uniqueorderid: o.uniqueorderid } }; },
        async cancelOrder({ orderid }) { await sleep(ms); const o = st.orders.find((x) => x.orderid === orderid); if (o?.status === 'open') o.status = 'cancelled'; return { status: true }; },
        async getOrderStatus(u) { await sleep(ms); const o = st.orders.find((x) => x.uniqueorderid === u); return { status: true, data: { ...o, orderstatus: o.status } }; },
        async getOrderBook() { await sleep(ms); return { status: true, data: st.orders.map((o) => ({ ...o })), askedAt: Date.now() }; },
        async getPositions() { await sleep(ms); return { status: true, data: Object.entries(st.net).filter(([, q]) => q).map(([s, q]) => ({ tradingsymbol: s, netqty: String(q) })), askedAt: Date.now() }; },
        async getAccountSummary() { return { rms: { availablecash: '1000000' }, positions: { status: true, data: null } }; }
    });
    live.st = st; return live;
}
