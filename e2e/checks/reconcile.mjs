// Tries the comparison of the watched positions with the broker's list:  node reconcile.mjs   (~2 s)
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const B = 'file:///C:/Users/pp/OneDrive/Desktop/p001/p001/backend/src/';
const { BrokerReconciliationService } = await import(B + 'services/brokerReconciliationService.js');
const { RiskManagementService } = await import(B + 'services/riskManagementService.js');
const { MultiAccountManager } = await import(B + 'accounts/multiAccountManager.js');
const { PaperBroker } = await import(B + 'broker/paperBroker.js');
const { BrokerRouter } = await import(B + 'broker/brokerAdapter.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recon-')); const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
console.log = () => {}; let bad = 0; const lines = []; let n = 0;
const check = (name, ok, info) => { if (!ok) bad += 1; lines.push(`${ok ? 'ok  ' : 'BAD '} ${name}${ok ? '' : `  ${JSON.stringify(info)}`}`); };
const row = (net, buy = 100, more = {}) => ({ tradingsymbol: 'AAA', symboltoken: '1', exchange: 'NFO', producttype: 'INTRADAY', netqty: String(net), buyqty: String(net), buyavgprice: String(buy), sellqty: '0', sellavgprice: '0', ltp: '105', ...more });

function world({ live = false, file = null, paper = new PaperBroker(1_000_000) } = {}) {
    n += 1; const st = { rows: [], askedAt: Date.now(), fail: false };
    const router = live
        ? { paperBroker: paper, getMode: () => 'LIVE', isPaperMode: () => false, async getPositions() { if (st.fail) throw new Error('no answer'); return { status: true, data: st.rows, askedAt: st.askedAt }; } }
        : new BrokerRouter({ paperBroker: paper });
    const accountManager = new MultiAccountManager({ store: { load: async () => [], save: async () => {} } });
    const stateFile = file || path.join(dir, `r${n}.json`);
    const risk = new RiskManagementService({ brokerRouter: router, accountManager, stateFile, settingsStore: { getSettings: () => ({ settings: { risk: {} } }) } });
    const events = []; risk.on('risk:exit', (e) => events.push([e.strategyId, e.quantity, e.exitPrice, e.reason]));
    const service = new BrokerReconciliationService({ brokerRouter: router, accountManager, riskService: risk, fillTracker: accountManager.fillTracker });
    const enter = (quantity, entryPrice = 100, more = {}) => { risk.registerEntry({ symbol: 'AAA', side: 'BUY', quantity, entryPrice, exchange: 'NFO', token: '1', ...more }); risk.positions.get('AAA').changedAt = 0; };
    const pos = () => { const p = risk.positions.get('AAA'); return p ? [p.side, p.quantity, p.entryPrice, Object.keys(p.strategyOwners).join()] : null; };
    return { st, router, risk, events, service, enter, pos, stateFile, paper, accountManager, run: () => service.reconcile(), later: (s) => { st.askedAt += s * 1000; } };
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const parts = {
    async restartPaper() {
        const a = world(); a.paper.updateQuote('AAA', { ltp: 100, bid: 100, ask: 100 });
        await a.accountManager.executeOrder({ primaryRouter: a.router, riskService: a.risk, entryPrice: 100, params: { tradingsymbol: 'AAA', symboltoken: '1', exchange: 'NFO', transactiontype: 'BUY', quantity: '65', price: '100', ordertype: 'LIMIT', producttype: 'INTRADAY' } });
        await a.risk.save();
        const kept = world({ file: a.stateFile, paper: a.paper }); await kept.risk.init(); const before = [kept.pos(), kept.risk.unconfirmed.size]; await kept.run();
        check('paper restart: the position is watched again', same(before, [null, 1]) && kept.pos()?.[1] === 65 && kept.risk.unconfirmed.size === 0 && kept.events.length === 0, { before, now: kept.pos() });
        const gone = world({ file: path.join(dir, 'copy.json') }); fs.writeFileSync(gone.stateFile, JSON.stringify({ ...a.risk.toState() })); await gone.risk.init(); await gone.run();
        check('paper restart without the paper account: the position is closed, price unknown', !gone.pos() && same(gone.events, [['algo1', 65, null, 'CLOSED_WHILE_APP_WAS_OFF']]), gone.events);
    },
    async paperLeftAlone() {
        const w = world(); w.paper.updateQuote('AAA', { ltp: 100, bid: 100, ask: 100 });
        const order = w.accountManager.executeOrder({ primaryRouter: w.router, riskService: w.risk, entryPrice: 100, params: { tradingsymbol: 'AAA', symboltoken: '1', exchange: 'NFO', transactiontype: 'BUY', quantity: '65', price: '100', ordertype: 'LIMIT', producttype: 'INTRADAY' } });
        await Promise.all([order, w.run(), w.run()]); await w.run();
        check('a comparison during a buy does not count it twice', w.pos()?.[1] === 65 && w.events.length === 0, w.pos());
    },
    async failedRead() {
        const w = world({ live: true }); w.enter(65); w.st.fail = true; const r = await w.run();
        check('live: no answer changes nothing and is reported', w.pos()?.[1] === 65 && r.errors.positions === 'no answer', r);
    },
    async liveDifference() {
        const w = world({ live: true }); w.enter(65); w.st.rows = [row(65)]; await w.run(); w.st.rows = []; w.later(30); await w.run(); const once = w.pos()?.[1]; await w.run(); const sameList = w.pos()?.[1]; w.later(90); await w.run();
        check('live: a missing position is closed only after a second list', once === 65 && sameList === 65 && !w.pos() && same(w.events, [['algo1', 65, null, 'CLOSED_OUTSIDE_APP']]), w.events);
        const b = world({ live: true }); b.enter(65); b.st.rows = [row(65)]; await b.run(); b.st.rows = []; b.later(30); await b.run(); b.st.rows = [row(65)]; b.later(90); await b.run(); b.st.rows = []; b.later(90); await b.run();
        check('live: a list that was wrong once does not count', b.pos()?.[1] === 65, b.pos());
    },
    async liveLate() {
        const w = world({ live: true }); w.risk.registerEntry({ symbol: 'AAA', side: 'BUY', quantity: 65, entryPrice: 100 }); w.st.askedAt = Date.now() - 1000; await w.run();
        check('live: a list from before the fill is not used', w.pos()?.[1] === 65, w.pos());
    },
    async partAndPrice() {
        const w = world({ live: true }); w.enter(130); w.st.rows = [row(65, 100, { buyqty: '130', sellqty: '65', sellavgprice: '110' })]; await w.run();
        check('a part sold outside: the rest stays, at the real sell price', w.pos()?.[1] === 65 && same(w.events, [['algo1', 65, 110, 'CLOSED_OUTSIDE_APP']]), [w.pos(), w.events]);
    },
    async more() {
        const w = world({ live: true }); w.enter(65, 100, { strategyId: 'haHold' }); w.st.rows = [row(130, 105)]; await w.run(); const p = w.risk.positions.get('AAA');
        check('more bought outside: added as a manual part at its own price', p.quantity === 130 && p.strategyOwners.haHold.quantity === 65 && p.strategyOwners.algo1.quantity === 65 && p.strategyOwners.algo1.entryPrice === 110, p.strategyOwners);
        const x = world({ live: true }); x.st.rows = [row(65, 98)]; await x.run(); check('a position the app does not know is watched', same(x.pos(), ['BUY', 65, 98, 'algo1']), x.pos());
        const y = world({ live: true }); y.enter(65); y.st.rows = [row(-65, 0, { sellqty: '130', sellavgprice: '90', buyqty: '65' })]; await y.run(); check('the side changed: the old one is closed, the new one watched', y.pos()?.[0] === 'SELL' && y.pos()[1] === 65 && y.pos()[2] === 90 && y.events.length === 1, [y.pos(), y.events]);
        const z = world({ live: true }); z.st.rows = [row(65, 100), row(65, 110, { producttype: 'CARRYFORWARD' })]; await z.run(); check('two product types of a contract count together', z.pos()?.[1] === 130 && z.pos()[2] === 105, z.pos());
    },
    async otherMode() {
        const a = world({ live: true }); a.enter(65); a.risk.positions.get('AAA').mode = 'LIVE'; await a.risk.save(); const w = world({ file: a.stateFile }); await w.risk.init(); await w.run();
        check('a live position stays "not visible" while the app is in paper mode', w.risk.unconfirmed.size === 1 && w.events.length === 0, w.events);
    },
    async exiting() {
        const w = world({ live: true }); w.enter(65); w.risk.exitingQuantity = () => 65; await w.run(); check('a contract that is being sold is left alone', w.pos()?.[1] === 65 && w.events.length === 0, w.events);
    }
};
await Promise.all(Object.entries(parts).map(([k, f]) => f().catch((e) => check(k, false, String(e.stack).slice(0, 400))))); await sleep(200);
fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); process.stdout.write(`${lines.join('\n')}\n${bad} bad of ${lines.length}\n`); process.exit(bad ? 1 : 0);
