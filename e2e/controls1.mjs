// Buttons and inputs of the shell, Live Terminal, Positions, Order History, Accounts and Settings screens.
// Each one is clicked or typed in the browser, then checked in the backend.   node controls1.mjs   (~9 min)
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const X = (k, k2 = 'CE') => `NIFTY12JAN27${k}${k2}`;
const [A, B, ALG, SHORT] = [X(26000), X(26050, 'PE'), X(26100), X(26150)];
const t = await boot({ name: process.env.RUN || 'func3', api: 18083, web: 15176, fake: 19083, start: '10:00:20', title: 'controls1', hash: 'terminal', beforeBackend: async (x) => { await x.price(A, 100); await x.price(B, 200); await x.price(ALG, 50); await x.price(SHORT, 80); } });
const { page, s } = t;
const P = (sym, p) => t.price(sym, p);
const btn = (name, p = page) => p.getByRole('button', { name, exact: typeof name === 'string' });
const orders = async () => (await t.get('/api/trade/orders')).data;
const net = async (sym) => (await t.get('/api/account/snapshot')).positions.data.filter((p) => p.tradingsymbol === sym).reduce((a, p) => a + Number(p.netqty), 0);
const body = () => page.locator('body').innerText();
const same = (a, b, d = 0.011) => Math.abs(a - b) < d;
const num = (x) => Number(String(x).replace(/[^\d.-]/g, ''));
const part = async (id, fn) => { if (process.env.ONLY && !new RegExp(process.env.ONLY).test(id)) return; try { await fn(); } catch (e) { t.log(`SCRIPT ERROR in ${id}: ${e.message.slice(0, 300)}`); await t.shot(`error-${id}`); } };

// ------------------------------------------------ login
await part('login', async () => {
    const ctx = await t.browser.newContext(); const p = await ctx.newPage();
    await p.goto(`http://localhost:${s.web}/#terminal`); await p.locator('input[type=password]').waitFor();
    await p.fill('input[type=password]', 'wrong-password'); await btn('Unlock Terminal', p).click(); await S.sleep(1500);
    const txt = await p.locator('body').innerText(); await p.screenshot({ path: `${s.logs}/controls1-login-wrong.png` });
    t.check('X-login-wrong', 'Login with a wrong password', 'refused with a message', txt.replace(/\s+/g, ' ').slice(0, 160), /incorrect|invalid|wrong/i.test(txt) && !/Paper trading active/.test(txt), 'controls1-login-wrong.png');
    await p.fill('input[type=password]', S.PASSWORD); await btn('Unlock Terminal', p).click();
    await p.getByText('Paper trading active').waitFor({ timeout: 15_000 });
    const no = await fetch(`http://localhost:${s.api}/api/algo/status`); const noOrder = await fetch(`http://localhost:${s.api}/api/trade/order`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    t.check('X-login-ok', 'Login with the right password; API without login', 'opens; API answers 401 without a login', { opened: true, statusWithoutLogin: no.status, orderWithoutLogin: noOrder.status }, no.status === 401 && noOrder.status === 401, 'controls1.log');
    // Logout ends this session at the backend too
    const token = await p.evaluate(() => localStorage.getItem('dash_auth_token'));
    await p.getByRole('button', { name: /Logout/ }).click(); await S.sleep(1500);
    const back = await p.locator('input[type=password]').count(); const old = await fetch(`http://localhost:${s.api}/api/algo/status`, { headers: { Authorization: `Bearer ${token}` } });
    t.check('X-logout', 'Logout', 'login form again; the old login no longer works', { loginForm: back > 0, oldTokenStatus: old.status }, back > 0 && old.status === 401, 'controls1.log');
    await ctx.close();
});

// ------------------------------------------------ tabs, Back, recorder button
await part('tabs', async () => {
    const want = [['Live Terminal', 'terminal', 'Market Watchlist'], ['Option Chain', 'options', 'Ladder'], ['Positions', 'positions', 'Virtual Balance'], ['Accounts', 'accounts', 'Multi-Account Trading'], ['Algo Automation', 'automation', 'Add Symbol / Option Rule'], ['Algo 2 – HA Hold', 'ha-hold', 'The chart draws Heikin-Ashi candles'], ['Replay Lab', 'replay', 'Chart Recorder & Replay Lab'], ['Order History', 'orders', 'Order Book ('], ['Settings', 'profile', 'Change Dashboard Password']];
    const got = {};
    for (const [name, hash, text] of want) { await page.locator('nav[aria-label=Sections]').getByRole('button', { name: new RegExp(`${name.replace(/[()]/g, '\\$&')}$`) }).click(); await S.sleep(1300); got[name] = (await page.evaluate(() => location.hash)) === `#${hash}` && (await body()).toLowerCase().includes(text.toLowerCase()); }
    t.check('X-tabs', '9 section tabs', 'each opens its own screen', got, Object.values(got).every(Boolean), 'controls1.log');
    await page.getByRole('button', { name: /Back$/ }).click(); await S.sleep(700); const h1 = await page.evaluate(() => location.hash);
    await page.getByRole('button', { name: /^REC:|REC:/ }).first().click(); await S.sleep(900); const h2 = await page.evaluate(() => location.hash);
    t.check('X-back-rec', 'Back button; REC button', 'Back: Order History again; REC: Replay Lab', { back: h1, rec: h2 }, h1 === '#orders' && h2 === '#replay', 'controls1.log');
});

// ------------------------------------------------ Paper / Real switch
await part('mode', async () => {
    await S.go(page, 'terminal'); const mode = async () => (await t.get('/api/broker/mode')).mode; const got = {};
    await page.getByRole('button', { name: /Real$/ }).first().click(); await S.sleep(600);
    got.dialog = await page.getByRole('dialog').count() === 1; await btn('Cancel').click(); await S.sleep(500); got.cancelCloses = await page.getByRole('dialog').count() === 0;
    await page.getByRole('button', { name: /Switch to Real Trade/ }).click(); await S.sleep(500); await page.keyboard.press('Escape'); await S.sleep(400); got.escCloses = await page.getByRole('dialog').count() === 0;
    await page.getByRole('button', { name: /Switch to Real Trade/ }).click(); await S.sleep(500);
    await btn('Yes, switch to real trading').click(); await S.sleep(1500);
    got.message = await page.getByRole('alert').first().innerText().catch(() => ''); const f = await t.shot('real-refused');
    await btn('Cancel').click(); await S.sleep(600); got.mode = await mode(); got.banner = /Paper trading active/.test(await body());
    t.check('X-real', 'Paper / Real switch with ENABLE_TRADING off', 'asks first; Cancel and Esc close it; Yes is refused with a message; stays PAPER', got, got.dialog && got.cancelCloses && got.escCloses && /disabled/i.test(got.message) && got.mode === 'PAPER' && got.banner, f);
});

// ------------------------------------------------ watchlist
const search = page.getByPlaceholder('Search e.g. TATA, INFY, SBIN...');
const list = async () => (await t.get('/api/watchlist')).data?.map((x) => x.symbol) || (await t.get('/api/watchlist')).watchlist?.map((x) => x.symbol) || [];
const wrow = (sym) => page.locator('div.cursor-pointer', { hasText: sym });
await part('watchlist', async () => {
    await S.go(page, 'terminal'); await t.balance(1_000_000); await S.go(page, 'terminal');
    await search.fill(A.slice(0, 14)); await S.sleep(1500); const n = await page.locator('div.z-30 button').count();
    await search.fill(A); await S.sleep(1500); await page.locator('div.z-30 button', { hasText: A }).first().click(); await S.sleep(2500);
    const a1 = await wrow(A).count(); const l1 = await list(); const p1 = num((await wrow(A).innerText()).split('\n').find((x) => /\d+\.\d\d/.test(x) && !/NIFTY/.test(x)) || 0);
    const at = await P(A, 101.25); const ok = await t.wait(async () => (await wrow(A).innerText()).includes('101.25'), 3000, 20); const ms = t.now() - at;
    t.check('X-watch-add', 'Watchlist: search, pick a suggestion', 'suggestions; row appears with the live price; a new price shows at once', { suggestions: n, row: a1, inBackend: l1.includes(A), price: p1, newPriceShownAfterMs: ok ? ms : 'not in 3 s' }, n > 0 && a1 === 1 && l1.includes(A) && same(p1, 100) && !!ok, await t.shot('watchlist'));
    await search.fill(B); await S.sleep(200); await btn('Add').click(); await S.sleep(2500); const l2 = await list();
    await search.fill('ABCDXYZ'); await S.sleep(900); await btn('Add').click(); await S.sleep(1800); const err = await page.locator('p.text-rose-400').first().innerText().catch(() => '');
    t.check('X-watch-type', 'Watchlist: type a full name + Add; an unknown name', 'added; unknown refused with a message', { added: l2.includes(B), unknown: err, unknownInList: (await list()).includes('ABCDXYZ') }, l2.includes(B) && !!err && !(await list()).includes('ABCDXYZ'), await t.shot('watchlist-unknown'));
    await search.fill(''); await wrow(B).click(); await S.sleep(2500);
    const sym = await page.getByPlaceholder('Search any stock, IPO, or F&O...').inputValue(); const chart = await page.locator('section', { has: page.locator('canvas') }).last().innerText();
    t.check('X-watch-select', 'Watchlist: click a row', 'order ticket and chart both change to it', { ticket: sym, chart: chart.includes(B) }, sym === B && chart.includes(B), await t.shot('select'));
    const depth = await body(); const has = [199.95, 200.05].every((v) => depth.includes(v.toFixed(2)));
    t.check('X-depth', 'Market depth of the selected contract', 'best bid 199.95 and best ask 200.05 as sent', { shown: has }, has, await t.shot('depth'));
    await wrow(B).getByRole('button', { name: '✕' }).click(); await S.sleep(1500);
    t.check('X-watch-remove', 'Watchlist: ✕', 'row and backend entry gone', { row: await wrow(B).count(), inBackend: (await list()).includes(B) }, await wrow(B).count() === 0 && !(await list()).includes(B), 'controls1.log');
});

// ------------------------------------------------ order ticket
const ticket = {
    async set({ side = 'BUY', sym, type = 'MARKET', price, product, lots }) {
        await btn(side).first().click();
        if (sym) { await page.getByPlaceholder('Search any stock, IPO, or F&O...').fill(sym); await S.sleep(900); const sug = page.locator('div.z-30 button', { hasText: sym }).first(); if (await sug.count()) await sug.click(); await S.sleep(700); }
        if (product) await S.field(page, 'Product', 'select').count().then(async (c) => (c ? S.field(page, 'Product', 'select').selectOption(product) : page.locator('select', { has: page.locator('option[value=DELIVERY]') }).selectOption(product)));
        await page.locator('select', { has: page.locator('option[value=LIMIT]') }).first().selectOption(type);
        if (lots) { await page.getByLabel('Lots').first().fill(String(lots)); await page.getByLabel('Lots').first().press('Tab'); }
        if (price !== undefined) await page.locator('input[type=number][step="0.05"][min="0"]').first().fill(String(price));
        await S.sleep(300);
    },
    async send({ cancel = false } = {}) {
        await page.locator('form button[type=submit]', { hasText: /PAPER|REAL/ }).click(); await S.sleep(400);
        const dlg = await page.locator('div.panel', { has: page.getByRole('button', { name: /^Confirm (BUY|SELL)$/ }) }).last().innerText().catch(() => '');
        if (cancel) await btn('Cancel').click(); else await page.getByRole('button', { name: /^Confirm (BUY|SELL)$/ }).click();
        await S.sleep(1200);
        return { dialog: dlg.replace(/\s+/g, ' '), msg: await page.locator('div.mb-4.rounded-lg.p-3').first().innerText().catch(() => '') };
    }
};
await part('ticket', async () => {
    await S.go(page, 'terminal'); await P(A, 100); await S.sleep(600); await ticket.set({ sym: A });
    await btn('+').click(); await btn('+').click(); await btn('-').click(); await S.sleep(400); const lots = await page.getByLabel('Lots').first().inputValue(); const txt = await body();
    t.check('X-lots', 'Lots + + −, units and estimated value', '2 lots = 130 units, ₹13,000.00', { lots, units: /130 units/.test(txt), value: /₹13000\.00/.test(txt) }, lots === '2' && /130 units/.test(txt) && /₹13000\.00/.test(txt), 'controls1.log');
    let n = (await orders()).length; let r = await ticket.send({ cancel: true });
    t.check('X-confirm-cancel', 'Confirm window: details, then Cancel', 'shows symbol, 130 units, ₹100.00; no order', { dialog: r.dialog.slice(0, 260), newOrders: (await orders()).length - n }, r.dialog.includes(A) && /130 units/.test(r.dialog) && (await orders()).length === n, 'controls1.log');
    r = await ticket.send(); let o = (await orders())[0]; const told = num(r.msg.match(/₹([\d.]+)/)?.[1]);
    t.check('X-buy-market', 'BUY Market, 2 lots', 'filled at the ask 100.05, 130 units', { status: o.status, qty: o.quantity, fill: o.averageprice, held: await net(A) }, o.status === 'complete' && o.quantity === 130 && same(o.averageprice, 100.05) && await net(A) === 130, await t.shot('buy-market'));
    t.check('X-buy-message', 'Price in the success message', 'the real fill price (100.05)', { message: r.msg }, same(told, 100.05), 'controls1-buy-market.png');
    await page.locator('form button[type=submit]', { hasText: /PAPER|REAL/ }).click(); await S.sleep(200); await page.getByRole('button', { name: /^Confirm/ }).click(); await S.sleep(3300);
    await ticket.send(); const n2 = (await orders()).length; r = await ticket.send();
    t.check('X-duplicate', 'The same order again within 3 seconds', 'refused with a message', { message: r.msg, newOrders: (await orders()).length - n2 }, /duplicate/i.test(r.msg) && (await orders()).length === n2, 'controls1.log');
    const heldNow = await net(A);
    await ticket.set({ sym: A, type: 'LIMIT', price: 95, lots: 1 }); r = await ticket.send(); o = (await orders())[0]; const rest = o.status; const h2 = await net(A);
    await P(A, 94.9); await S.sleep(1500); o = (await orders()).find((q) => q.orderid === o.orderid);
    t.check('X-limit', 'BUY Limit 95 with the price at 100', 'waits; fills at 95 or better when the price gets there', { message: r.msg, first: rest, heldBefore: heldNow, heldWhileWaiting: h2, then: o.status, fill: o.averageprice, heldAfter: await net(A) }, rest !== 'complete' && h2 === heldNow && o.status === 'complete' && o.averageprice <= 95 && await net(A) === heldNow + 65, await t.shot('limit'));
    const q = (await net(A)) / 65; await P(A, 110); await S.sleep(800); await ticket.set({ side: 'SELL', sym: A, lots: q }); r = await ticket.send(); o = (await orders())[0];
    t.check('X-sell', `SELL Market all ${q} lots`, 'filled at the bid 109.95, position 0', { status: o.status, side: o.transactiontype, fill: o.averageprice, held: await net(A) }, o.transactiontype === 'SELL' && same(o.averageprice, 109.95) && await net(A) === 0, await t.shot('sell'));
    await ticket.set({ sym: A, lots: 1, product: 'DELIVERY' }); r = await ticket.send(); o = (await orders())[0];
    t.check('X-product', 'Product: Delivery (CNC)', 'order row shows DELIVERY', { product: o.producttype, message: r.msg }, o.producttype === 'DELIVERY', 'controls1.log');
    n = (await orders()).length; await page.getByPlaceholder('Search any stock, IPO, or F&O...').fill('NOSUCHNAME'); await S.sleep(900); r = await ticket.send();
    t.check('X-bad-symbol', 'Order for an unknown symbol', 'refused with a message', { message: r.msg, newOrders: (await orders()).length - n }, /not found/i.test(r.msg) && (await orders()).length === n, 'controls1.log');
    await ticket.set({ side: 'SELL', sym: SHORT, lots: 1, product: 'INTRADAY' }); n = (await orders()).length; r = await ticket.send();
    t.check('X-short', 'SELL a contract you do not hold', 'report: opens a short position, or refused', { message: r.msg, quantity: await net(SHORT), newOrders: (await orders()).length - n }, Boolean(r.msg), await t.shot('short'));
    await ticket.set({ side: 'BUY', sym: SHORT, lots: 5000 }); n = (await orders()).length; r = await ticket.send();
    t.check('X-money', 'BUY 5,000 lots (₹2.6 crore) with ₹10 lakh', 'refused: not enough paper balance', { message: r.msg, newOrders: (await orders()).length - n, balance: Math.round((await t.get('/api/account/snapshot')).coins) }, (await orders()).length === n || (await orders())[0].status === 'rejected', await t.shot('no-money'));
    if (await net(SHORT) !== 0) { const k = await net(SHORT); await ticket.set({ side: k > 0 ? 'SELL' : 'BUY', sym: SHORT, lots: Math.abs(k) / 65 }); await ticket.send(); }
});

// ------------------------------------------------ order book + day P&L
await part('book', async () => {
    await S.go(page, 'terminal'); await ticket.set({ side: 'BUY', sym: A, lots: 1, product: 'INTRADAY' }); await ticket.send(); await P(A, 120); await S.sleep(1200);
    await S.go(page, 'orders'); await S.sleep(3500); const txt = await body(); const f = await t.shot('order-book');
    const snap = await t.get('/api/account/snapshot'); const open = snap.positions.data.reduce((a, p) => a + (Number(p.netqty) > 0 ? (Number(p.ltp) - Number(p.buyavgprice)) * Number(p.netqty) : 0), 0);
    const shownOpen = num(txt.match(/Open P&L \(live\)\s*([^\n]+)/)?.[1]); const shownBooked = num(txt.match(/Booked P&L\s*([^\n]+)/)?.[1]);
    t.check('X-order-book', 'Order History: number of orders, Booked P&L, Open P&L', 'as in the backend', { rows: num(txt.match(/Order Book \((\d+)\)/)?.[1]), backendRows: (await orders()).length, booked: shownBooked, backendBooked: Math.round(snap.realizedPnl * 100) / 100, open: shownOpen, backendOpen: Math.round(open * 100) / 100 }, num(txt.match(/Order Book \((\d+)\)/)?.[1]) === (await orders()).length && same(shownOpen, open, 1) && same(shownBooked, snap.realizedPnl, 1), f);
    const badge = num((txt.match(/P&L\s*([+-]?₹[\d,.]+|[+-]₹[\d,.-]+)/) || [])[1]);
    t.check('X-day-pnl', 'Day P&L badge at the top', 'net day P&L of the backend', { badge, backendNet: snap.netDayPnl }, same(badge, snap.netDayPnl, 2), f);
});

// ------------------------------------------------ positions, and Square Off on a trade that belongs to Algo 1
await part('positions', async () => {
    await S.go(page, 'automation'); t.log('algo1 rule', await U.algo1Rule(page, { symbol: ALG, start: '10:01', stop: '14:00', square: '15:15', max: 1, entry: { mode: 'IMMEDIATE' }, exit: { mode: 'CANDLE_RED_TICK_START' } }));
    await U.master(page, 'Automation', true); const e = await t.wait(async () => Object.values((await t.algo1()).activeEntries).find((x) => x.symbol === ALG), 8000);
    await S.go(page, 'positions'); await S.sleep(1500); await P(ALG, 52); await S.sleep(1500);
    const row = page.locator('tr', { hasText: ALG }).first(); const cells = (await row.innerText()).split(/\t|\n/).map((x) => x.trim()).filter(Boolean); const f = await t.shot('positions');
    const pnl = (52 - (e?.entryPrice || 0)) * 65;
    t.check('X-positions', 'Positions table: strike, type, expiry, buy price, quantity, live price, P&L', `26,100 CE 12JAN2027, ${e?.entryPrice}, 65, 52.00, ₹${pnl.toFixed(2)}`, cells.join(' | '), cells.some((c) => c === '26,100') && cells.some((c) => c === 'CE') && cells.some((c) => c.includes('52.00')) && cells.some((c) => same(num(c), pnl, 0.02)), f);
    for (const tab of ['Holdings', 'Margin', 'Positions']) { await page.getByRole('button', { name: new RegExp(`^(Demat )?${tab}`) }).last().click(); await S.sleep(500); if (tab === 'Margin') { const m = await body(); const snap = await t.get('/api/account/snapshot'); t.check('X-margin', 'Holdings and Margin tabs', 'open; Available Cash as in the backend', { cash: m.match(/Available Cash\s*\n?\s*(₹[\d,.]+)/)?.[1], backend: snap.margin.availableCash }, same(num(m.match(/Available Cash\s*\n?\s*(₹[\d,.]+)/)?.[1]), snap.margin.availableCash, 2), await t.shot('margin')); } }
    await row.getByRole('button', { name: 'Square Off' }).click(); await S.sleep(2500); const q1 = await net(ALG); const st = Object.values((await t.algo1()).activeEntries).filter((x) => x.symbol === ALG).length;
    // the algo's own exit comes later: it must not sell a second time
    await t.second(2); await P(ALG, 52); await S.sleep(500); await P(ALG, 49); await S.sleep(3000); const q2 = await net(ALG);
    const sells = (await orders()).filter((x) => x.tradingsymbol === ALG && x.transactiontype === 'SELL').map((x) => [t.ist(x.createdAt), x.quantity, x.averageprice]);
    t.check('X-square-off', 'Positions "Square Off" on a trade opened by Algo 1, then a red candle', 'sold once, quantity 0; the algo knows its trade is closed and does not sell again', { quantityAfterSquareOff: q1, algoStillThinksOpen: st > 0, quantityAfterRedCandle: q2, sells }, q1 === 0 && q2 === 0 && sells.length === 1, await t.shot('square-off'));
});

// ------------------------------------------------ accounts
await part('accounts', async () => {
    await S.go(page, 'terminal'); await ticket.set({ sym: A }); await S.go(page, 'accounts'); await S.sleep(800); const sig = () => t.get('/api/signals/status');
    await btn('STOP ALL Trading').click(); await S.sleep(1500); const st1 = (await sig()).stopAll; const f = await t.shot('stop-all');
    await S.go(page, 'terminal'); let n = (await orders()).length; await ticket.set({ side: 'BUY', sym: A, lots: 1 }); let r = await ticket.send(); const blocked = (await orders()).length === n;
    await S.go(page, 'accounts'); await btn('Resume Trading').first().click(); await S.sleep(1500); const st2 = (await sig()).stopAll;
    t.check('X-stop-all', 'STOP ALL Trading / Resume Trading', 'a new BUY is refused while stopped; Resume clears it', { stopped: st1, buyWhileStopped: blocked ? `refused: ${r.msg}` : `ACCEPTED: ${r.msg}`, resumed: !st2 }, st1 === true && blocked && !st2, f);
    const form = { 'Account label': 'Second', 'SmartAPI API key': 'TESTKEY2', 'Angel client code': 'TEST002', 'Trading PIN': '1111', 'TOTP secret': 'JBSWY3DPEHPK3PXP' };
    for (const [k, v] of Object.entries(form)) await page.getByPlaceholder(k).fill(v);
    await page.getByPlaceholder('Base lots').fill('2'); await btn('Authorize & Connect').click(); await S.sleep(3500);
    const acc = async () => (await t.get('/api/accounts')).accounts.find((a) => a.label === 'Second'); let a = await acc(); const f1 = await t.shot('account-added');
    t.check('X-account-add', 'Add account form + Authorize & Connect', 'account listed, 2 base lots, PAPER mode; no secret in the answer', { listed: !!a, quantity: a?.quantity, mode: a?.mode, secretsInAnswer: /1111|JBSWY|TESTKEY2/.test(JSON.stringify(a || {})) }, !!a && a.quantity === 2 && a.mode === 'PAPER' && !/1111|JBSWY|TESTKEY2/.test(JSON.stringify(a)), f1);
    const card = page.locator('div.panel', { hasText: 'Second' }).first();
    await card.locator('input[type=number]').fill('3'); await S.sleep(1200); a = await acc(); const l3 = a?.quantity;
    await card.locator('input[type=checkbox]').click(); await S.sleep(1200); a = await acc(); const off = a?.enabled; await card.locator('input[type=checkbox]').click(); await S.sleep(1200); a = await acc();
    t.check('X-account-edit', 'Account: Base Lots 3, Enabled off and on', 'stored each time', { lots: l3, afterUntick: off, afterTick: a?.enabled }, l3 === 3 && off === false && a?.enabled === true, 'controls1.log');
    page.dialogs.length = 0; await card.getByRole('button', { name: 'LIVE', exact: true }).click(); await S.sleep(1500); a = await acc(); const err = await page.locator('div.text-rose-300').first().innerText().catch(() => '');
    t.check('X-account-live', 'Account: LIVE button with ENABLE_TRADING off', 'asks first, then refused with a message; stays PAPER', { asked: page.dialogs[0], message: err, mode: a?.mode }, page.dialogs.length === 1 && /disabled/i.test(err) && a?.mode === 'PAPER', await t.shot('account-live'));
    await card.getByRole('button', { name: 'PAPER', exact: true }).click(); await card.getByRole('button', { name: 'Reconnect' }).click(); await S.sleep(1500); a = await acc();
    t.check('X-account-paper', 'Account: PAPER and Reconnect buttons', 'stays PAPER, no error', { mode: a?.mode, lastError: a?.lastError || null }, a?.mode === 'PAPER' && !a?.lastError, 'controls1.log');
    // central signal goes to every enabled account
    n = (await orders()).length; await btn('BUY').last().click(); await S.sleep(2000); const f2 = await t.shot('signal-buy'); const ex = (await sig()).recentExecutions?.[0];
    const e1 = await page.locator('div.text-rose-300').first().innerText().catch(() => '');
    t.check('X-signal-buy', 'Central Signal BUY', 'one order per enabled account with its own lots (3 lots = 195 for "Second")', { results: ex?.results?.map((q) => [q.label, q.status, q.quantity, q.error]), message: e1 }, !!ex && ex.results.some((q) => q.label === 'Second' && /SUBMITTED|FILLED/.test(q.status) && q.quantity === 195), f2);
    await S.sleep(3100); await btn('EXIT').click(); await S.sleep(2500); const ex2 = (await sig()).recentExecutions?.[0]; a = await acc();
    t.check('X-signal-exit', 'Central Signal EXIT', 'position of the account closed', { results: ex2?.results?.map((q) => [q.label, q.status, q.quantity, q.error]), openPositions: a?.snapshot?.positions?.length ?? 0 }, ex2?.side === 'EXIT' && ex2.results.some((q) => q.label === 'Second' && /SUBMITTED|FILLED/.test(q.status)), await t.shot('signal-exit'));
    await btn('SELL').last().click(); await S.sleep(2000); const ex3 = (await sig()).recentExecutions?.[0]; const e3 = await page.locator('div.text-rose-300').first().innerText().catch(() => '');
    t.check('X-signal-sell', 'Central Signal SELL with nothing held', 'report', { side: ex3?.side, results: ex3?.results?.map((q) => [q.label, q.status, q.quantity, q.error]), message: e3 }, Boolean(ex3), await t.shot('signal-sell'));
    await S.sleep(3100); await btn('EXIT').last().click(); await S.sleep(2500); await card.getByRole('button', { name: 'Remove' }).click(); await S.sleep(1500);
    t.check('X-account-remove', 'Account: Remove', 'gone (report: no question asked first)', { stillListed: !!(await acc()) }, !(await acc()), 'controls1.log');
});

// ------------------------------------------------ settings
await part('settings', async () => {
    await S.go(page, 'profile'); const msg = async () => (await page.locator('.text-red-800, .text-green-800').first().innerText({ timeout: 1500 }).catch(() => 'no message'));
    const change = async (o, n, c) => { await page.fill('#oldPassword', o); await page.fill('#newPassword', n); await page.fill('#confirmPassword', c); await btn('Update Password').click(); await S.sleep(1300); return msg(); };
    const got = { short: await change(S.PASSWORD, 'abc', 'abc'), different: await change(S.PASSWORD, 'new-password-1', 'new-password-2'), same: await change(S.PASSWORD, S.PASSWORD, S.PASSWORD) };
    await btn('Clear').click(); await S.sleep(300); got.clear = (await page.inputValue('#oldPassword')) + (await page.inputValue('#newPassword')) === '';
    t.check('X-password-checks', 'Change password: too short / two different / same as now / Clear', 'refused with a message each; Clear empties the fields', got, /8 char/.test(got.short) && /not match/.test(got.different) && /different/.test(got.same) && got.clear, await t.shot('password-checks'));
    const wrong = await change('not-my-password', 'new-password-1', 'new-password-1'); const kicked = await page.locator('#oldPassword').count() === 0; const f = await t.shot('password-wrong');
    t.check('X-password-wrong', 'Change password with a wrong current password', 'refused with a message; you stay logged in', { message: wrong, thrownOutToLogin: kicked }, /incorrect/i.test(wrong) && !kicked, f);
    if (kicked) { await page.reload(); await S.sleep(1500); const p = page.locator('input[type=password]'); if (await p.count() === 1) { await p.fill(S.PASSWORD); await btn('Unlock Terminal').click(); await page.getByText('Paper trading active').waitFor(); } await S.go(page, 'profile'); t.token = await page.evaluate(() => localStorage.getItem('dash_auth_token')); }
    const login = (p) => fetch(`http://localhost:${s.api}/api/dashboard/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: `http://localhost:${s.web}` }, body: JSON.stringify({ password: p }) }).then((r) => r.status);
    const okMsg = await change(S.PASSWORD, 'new-password-1', 'new-password-1'); const l1 = await login(S.PASSWORD), l2 = await login('new-password-1');
    t.check('X-password-ok', 'Change password', 'old one stops working, new one works, you stay logged in', { message: okMsg, oldPasswordStatus: l1, newPasswordStatus: l2, stillIn: await page.locator('#paperCoins').count() > 0 }, /success/i.test(okMsg) && l1 === 401 && l2 === 200 && await page.locator('#paperCoins').count() > 0, await t.shot('password-ok'));
    await page.fill('#paperCoins', '0'); await btn('Save Paper Balance').click(); await S.sleep(800); const zero = [await msg(), await page.locator('#paperCoins').evaluate((e) => e.validationMessage)];
    const before = (await t.get('/api/account/snapshot')).coins;
    await page.fill('#paperCoins', '250000'); await btn('Save Paper Balance').click(); await S.sleep(2500); const m2 = await msg(); const stored = (await t.get('/api/paper/settings')).startingCoins;
    const banner = async () => (await body()).match(/Trading with (₹[\d,.]+)/)?.[1]; const b1 = await banner(); const f3 = await t.shot('balance-banner'); await page.reload(); await S.sleep(3500); const b2 = await banner();
    t.check('X-balance', 'Starting Balance 0, then 250000 + Save Paper Balance', '0 refused; 250000 stored and used', { zero, message: m2, stored, before: Math.round(before), now: (await t.get('/api/account/snapshot')).coins }, stored === 250000 && (await t.get('/api/account/snapshot')).coins === 250000 && zero.join('').length > 0, f3);
    t.check('X-balance-banner', '"Trading with ₹…" banner after saving a new balance', '₹2,50,000 at once', { rightAfterSaving: b1, afterRefresh: b2 }, num(b1) === 250000, f3);
    // saving a balance while an algo trade is open
    await S.go(page, 'automation'); await U.algo1Rule(page, { symbol: B, start: '10:01', stop: '14:00', square: '15:15', max: 1, entry: { mode: 'IMMEDIATE' }, exit: { mode: 'CANDLE_RED_TICK_START' } });
    const e = await t.wait(async () => Object.values((await t.algo1()).activeEntries).find((x) => x.symbol === B), 8000); const q0 = await net(B); page.dialogs.length = 0;
    await t.balance(300_000); const q1 = await net(B); const algoOpen = Object.values((await t.algo1()).activeEntries).some((x) => x.symbol === B);
    await t.second(2); await P(B, 200); await S.sleep(500); await P(B, 190); await S.sleep(3000); const q2 = await net(B); await S.go(page, 'positions'); await S.sleep(1200);
    t.check('X-balance-open-trade', 'Save Paper Balance while an Algo 1 trade is open, then its exit fires', 'refused or asked first; never a wrong position', { entered: !!e, heldBefore: q0, warning: page.dialogs[0] || 'none', heldAfterSaving: q1, algoStillThinksOpen: algoOpen, quantityAfterTheAlgoExit: q2 }, q2 === 0, await t.shot('balance-open-trade'));
});
await t.finish();
