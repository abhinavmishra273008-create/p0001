// The Algo 1 tab in Recording mode shows the charts of the recorded contracts. No recording is opened: the session, its answers and its candles are made up here.
//   sh e2e/setup.sh a1ui 4921 4922 && node e2e/recordingchart.mjs   (~1 min)
import { boot, S } from './flow.mjs';

const t = await boot({ name: process.env.RUN || 'a1ui', api: 4921, web: 4922, fake: 4923, start: '10:04:10', title: 'recordingchart' });
const { page } = t;
const base = { underlying: 'SENSEX', expiry: '31DEC2026', strike: 82400, lotSize: 20, exchange: 'BFO' };
const contracts = ['CE', 'PE'].map((optionType, i) => ({ ...base, optionType, symbol: `SENSEX26DEC82400${optionType}`, token: String(i + 1) }));
const T0 = Math.floor(t.now() / 60_000) * 60;
const candles = Array.from({ length: 40 }, (_, i) => ({ time: T0 - (40 - i) * 60, open: 300 + i, high: 306 + i, low: 297 + i, close: i % 3 ? 304 + i : 298 + i, volume: 100, status: 'finalized' }));
let rules = [], more = {}, bad = 1;
try {
    await t.ctx.route('**/api/recording/session/**', (route) => {
        const req = route.request(), url = req.url();
        const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', headers: { 'access-control-allow-origin': 'http://localhost:4922', 'access-control-allow-credentials': 'true' }, body: JSON.stringify(body) });
        if (url.includes('/algo/status')) return json({ enabled: false, masterEnabled: false, activeRuleCount: 0, ruleStates: {}, legContracts: {}, entriesToday: {}, rules, ...more });
        if (url.includes('/underlyings')) return json({ ok: true, data: ['SENSEX'] });
        if (url.includes('/expiries')) return json({ ok: true, data: ['31DEC2026'] });
        if (url.includes('/resolve-strike')) {
            const b = req.postDataJSON();
            if (b.underlying !== 'SENSEX' || b.mode !== 'EXACT_STRIKE') return json({ ok: false, error: `Not recorded: ${b.underlying} ${b.moneyness}` }, 400);
            return json({ ok: true, contract: contracts[0], contracts: { CE: contracts[0], PE: contracts[1] }, spotInstrument: { symbol: 'SENSEX', token: '99919000', exchange: 'BSE' } });
        }
        return json({ ok: true, data: {} });
    });
    // The recording messages of the server, sent on the page's own socket.
    await page.addInitScript((bars) => {
        const Real = window.WebSocket;
        window.WebSocket = class extends Real {
            constructor(...a) { super(...a); window.sock = this; }
            send(text) {
                const m = JSON.parse(text);
                if (m.type !== 'recording:subscribe') return super.send(text);
                window.asked = [...(window.asked || []), m.symbol];
                setTimeout(() => window.push({ event: { type: 'chart:init', symbol: m.symbol, interval: m.interval, candles: bars, source: 'recording' } }), 50);
            }
        };
        window.push = (x) => window.sock.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'recording', ...x }) }));
    }, candles);
    const state = (id) => ({ state: { id, name: 'made-up.jsonl', day: '2026-12-24', symbols: contracts.map((c) => c.symbol), contracts, speeds: [1, 5], playing: false, speed: 1, ended: false, now: t.now(), from: t.now(), until: t.now() + 1e6 } });
    const look = async (id) => {
        await page.evaluate((x) => { window.asked = []; window.push(x); }, state(id));
        await S.sleep(3500);
        return page.evaluate(() => ({ asked: [...new Set(window.asked)], canvases: document.querySelectorAll('canvas').length, empty: document.body.innerText.includes('Select a symbol or an option strike'), recorded: document.body.innerText.includes('Recorded · SENSEX 82400 CE'), editing: /Editing: (.*)/.exec(document.body.innerText)?.[1] }));
    };
    const both = (x) => contracts.every((c) => x.asked.includes(c.symbol)) && x.canvases > 0 && !x.empty;
    await page.reload(); await page.getByRole('button', { name: 'Recording' }).first().click(); await S.sleep(1000);
    const a = await look('one');
    t.check('R1', 'no saved rule: charts of the recorded contracts, form set to them', 'CE and PE chart, SENSEX 82400', a, both(a) && /SENSEX.*82400/.test(a.editing), await t.shot('R1'));
    rules = [{ id: 'n', enabled: false, timeframe: 'ONE_MINUTE', strikeSelection: { enabled: true, underlying: 'NIFTY', expiry: '', optionType: 'BOTH', mode: 'ATM_OFFSET', moneyness: 'ATM' } }];
    const b = await look('two');
    t.check('R2', 'saved NIFTY rule that is not in the recording: its rule stays, the recorded charts are shown', 'CE and PE chart, labelled Recorded', b, both(b) && b.recorded && /NIFTY/.test(b.editing), await t.shot('R2'));
    const trade = (n, c, side, bar, price, x = {}) => ({ tradeId: `T${n}`, ruleId: 's', symbol: contracts[c].symbol, side, quantity: 20, price, time: candles[bar].time * 1000 + 5000, candleTime: candles[bar].time, exitReason: null, ...x });
    const sold = (netPnl) => ({ reason: 'ALGO_EXIT_TRIGGER', exitReason: 'ALGO_EXIT_TRIGGER', netPnl });
    rules = [{ id: 's', enabled: true, timeframe: 'ONE_MINUTE', strikeSelection: { enabled: true, underlying: 'SENSEX', expiry: '31DEC2026', optionType: 'BOTH', mode: 'EXACT_STRIKE', strikePrice: 82400 } }];
    more = { enabled: true, masterEnabled: true, tradeLog: [trade(1, 0, 'BUY', 15, 318), trade(1, 0, 'SELL', 22, 324, sold(80.5)), trade(2, 1, 'BUY', 18, 320), trade(2, 1, 'SELL', 25, 312, sold(-200.25)), trade(3, 0, 'BUY', 32, 333)],
        activeEntries: { 's:CE': { tradeId: 'T3', symbol: contracts[0].symbol, quantity: 20, entryPrice: 333, enteredAt: candles[32].time * 1000 + 5000 } } };
    await look('three');
    const rows = await page.locator('table', { hasText: 'Exit Reason' }).locator('tbody tr').allInnerTexts();
    const text = await page.locator('body').innerText();
    const chart = page.locator('text=Exact Chosen Strike / Instrument Graph').locator('xpath=../../..'); await chart.scrollIntoViewIfNeeded(); await chart.screenshot({ path: `${process.env.OUT || '.'}/arrows.png` });
    t.check('R3', 'trades of the rule', 'one history of all trades, newest first; the charts have arrows only', rows, rows.length === 3 && /^3\s.*CE[\s\S]*OPEN/.test(rows[0]) && /PE[\s\S]*Exit rule[\s\S]*-200\.25/.test(rows[1]) && /CE[\s\S]*\+₹80\.50/.test(rows[2]) && !/INITIAL|Automation Entry/i.test(text.split('Trade History')[0].split('Exact Chosen')[1]), await t.shot('R3'));
    bad = t.results.filter((x) => x.status !== 'PASS').length;
} catch (e) { t.log('EXCEPTION', e.stack); await t.shot('exception'); }
await Promise.all(t.pictures);
console.log(`${bad} bad of ${t.results.length}`);
await t.browser.close(); t.webServer?.close?.(); t.be.kill(); t.fake.kill();
process.exit(bad ? 1 : 0);
