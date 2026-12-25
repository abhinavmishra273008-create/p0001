// Fake AngelOne: login, candles, quotes and the binary SmartStream feed (real 379-byte mode-3 packets,
// so ticks go through the app's own parser -> pipeline). Every tick sent is logged for comparison.
//   node fakeBroker.mjs   env: FAKE_PORT, APP_ROOT, LOG_DIR, FAKE_OFFSET_MS, TICK_MS
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { installClock } from './clock.mjs';
import { bsDelta, oiOf } from './ref.mjs';

installClock(Number(process.env.FAKE_OFFSET_MS || 0));
const req = createRequire(path.join(process.env.APP_ROOT, 'backend', 'package.json'));
const { WebSocketServer } = req('ws');
const LOG = process.env.LOG_DIR;
const TICK_MS = Number(process.env.TICK_MS || 500);
const instruments = JSON.parse(fs.readFileSync(path.join(process.env.APP_ROOT, 'backend/.cache/instruments.json'), 'utf8'));
const byKey = new Map(instruments.map((i) => [`${i.exchangeType}:${i.token}`, i]));

const sentLog = fs.createWriteStream(path.join(LOG, 'sent.csv'), { flags: 'a' });
const note = (file, obj) => fs.appendFileSync(path.join(LOG, file), JSON.stringify({ t: Date.now(), ...obj }) + '\n');

const tick05 = (p) => Math.max(0.05, Math.round(p * 20) / 20);
const spotAt = (ms) => 25800 + 60 * Math.sin(ms / 600_000) + 25 * Math.sin(ms / 97_000) + 8 * Math.sin(ms / 13_000);
function modelPrice(key, ms) {
    const i = byKey.get(key);
    if (!i || !/OPT/.test(i.instrumentType)) return tick05(spotAt(ms));
    const s = spotAt(ms);
    const intrinsic = i.symbol.endsWith('CE') ? Math.max(0, s - i.strike) : Math.max(0, i.strike - s);
    return tick05(intrinsic + 150 * Math.exp(-Math.abs(s - i.strike) / 200) + 3 * Math.sin(ms / 7_000 + Number(i.token) % 7));
}

const manual = new Map(); // key -> pinned price (set by tests)
const quotes = new Map(); // key -> { askPct, bidPct }: wide quote, so a test can make one leg's order fail
const muted = new Set(); // keys that get no ticks
let autoTicks = true;
let masterMode = 'full'; // what the symbol list download returns: full / error / empty
let greeksOn = true;
const seqs = new Map();

// Scripted contracts: exact 1-minute bars that both the history and the live ticks follow.
// key -> [{ t0, bars: [[o,h,l,c,v], ...], cum: [volume before bar i] }], one segment per day.
const scripts = new Map();
const lerp = (a, b, x) => a + (b - a) * x;
function scripted(key, ms) {
    const seg = scripts.get(key)?.findLast((s) => ms >= s.t0);
    if (!seg) return null;
    const i = Math.floor((ms - seg.t0) / 60_000);
    if (i >= seg.bars.length) return { p: seg.bars.at(-1)[3], vol: seg.cum.at(-1) + seg.bars.at(-1)[4] };
    const [o, h, l, c, v] = seg.bars[i];
    const f = ((ms - seg.t0) % 60_000) / 60_000;
    const [a, b] = c >= o ? [l, h] : [h, l]; // open -> low -> high -> close (green), mirrored for red
    const p = f < 0.03 ? o : f < 0.25 ? lerp(o, a, (f - 0.03) / 0.22) : f < 0.28 ? a : f < 0.62 ? lerp(a, b, (f - 0.28) / 0.34)
        : f < 0.65 ? b : f < 0.93 ? lerp(b, c, (f - 0.65) / 0.28) : c;
    return { p: tick05(p), vol: Math.round(seg.cum[i] + v * Math.min(1, Math.max(0, (f - 0.1) / 0.8))) };
}
const price = (key, ms = Date.now()) => manual.get(key) ?? scripted(key, ms)?.p ?? modelPrice(key, ms);

function packet(key, ltp, seq, et, vol) {
    const [xt, token] = key.split(':');
    const b = Buffer.alloc(379);
    b.writeUInt8(3, 0);
    b.writeUInt8(Number(xt), 1);
    b.write(token, 2, 25, 'utf8');
    const p = (v) => BigInt(Math.round(v * 100));
    b.writeBigInt64LE(BigInt(seq), 27);
    b.writeBigInt64LE(BigInt(et), 35);
    b.writeBigInt64LE(p(ltp), 43);
    b.writeBigInt64LE(65n, 51);
    b.writeBigInt64LE(p(ltp), 59);
    b.writeBigInt64LE(BigInt(vol), 67);
    b.writeDoubleLE(100000, 75);
    b.writeDoubleLE(100000, 83);
    for (const [at, v] of [[91, ltp], [99, ltp * 1.05], [107, ltp * 0.95], [115, ltp]]) b.writeBigInt64LE(p(v), at);
    b.writeBigInt64LE(BigInt(Math.floor(et / 1000)), 123);
    b.writeBigInt64LE(BigInt(oiOf(token)), 131);
    for (let i = 0; i < 10; i += 1) {
        const s = 147 + i * 20;
        const buy = i < 5;
        b.writeInt16LE(buy ? 1 : 0, s);
        b.writeBigInt64LE(650n, s + 2);
        const wide = quotes.get(key);
        const base = tick05(ltp * (1 + (buy ? -(wide?.bidPct || 0) : (wide?.askPct || 0)) / 100));
        b.writeBigInt64LE(p(Math.max(0.05, base + (buy ? -0.05 * (i + 1) : 0.05 * (i - 4)))), s + 10);
        b.writeInt16LE(3, s + 18);
    }
    return b;
}

// ---- real mode (FAKE_LIVE=1): an order book, trades and positions like Angel's. Without it every order is refused.
const LIVE = process.env.FAKE_LIVE === '1';
const orders = [];
const net = new Map(); // symbol|product type -> row of getPosition
const plan = []; // how the next orders are answered: 'reject' | 'wait' | 'part' | 'lost' (filled, answer never sent) | 'gone' (never arrived)
const orderClients = new Set();
const istNow = () => new Date(Date.now() + 19_800_000).toISOString().slice(0, 19).replace('T', ' ');
function pushOrder(o) {
    note('orders.jsonl', o);
    if (process.env.FAKE_NO_ORDER_STREAM === '1') return;
    for (const ws of orderClients) if (ws.readyState === 1) ws.send(JSON.stringify({ 'user-id': 'TEST001', 'status-code': '200', 'order-status': 'AB05', 'error-message': '', orderData: { ...o, price: Number(o.price) } }));
}
function fillOrder(o, qty, at) {
    const done = Number(o.filledshares);
    o.averageprice = Number(((o.averageprice * done + at * qty) / (done + qty)).toFixed(4));
    o.filledshares = String(done + qty);
    o.unfilledshares = String(Number(o.quantity) - done - qty);
    if (done + qty >= Number(o.quantity)) o.status = o.orderstatus = 'complete';
    const p = net.get(`${o.tradingsymbol}|${o.producttype}`) || { exchange: o.exchange, symboltoken: o.symboltoken, producttype: o.producttype, tradingsymbol: o.tradingsymbol, buyqty: 0, sellqty: 0, buyamount: 0, sellamount: 0 };
    const side = o.transactiontype === 'BUY' ? 'buy' : 'sell';
    p[`${side}qty`] += qty; p[`${side}amount`] += qty * at;
    net.set(`${o.tradingsymbol}|${o.producttype}`, p);
}
function positions() {
    return [...net.values()].map((p) => {
        const ltp = price(`${{ NSE: 1, NFO: 2, BSE: 3, BFO: 4 }[p.exchange]}:${p.symboltoken}`); const n = p.buyqty - p.sellqty;
        const avg = (a, q) => (q ? (a / q).toFixed(2) : '0.00');
        return Object.fromEntries(Object.entries({ ...p, buyavgprice: avg(p.buyamount, p.buyqty), sellavgprice: avg(p.sellamount, p.sellqty), netqty: n, netprice: avg(n >= 0 ? p.buyamount : p.sellamount, n >= 0 ? p.buyqty : p.sellqty), ltp, pnl: (p.sellamount - p.buyamount + n * ltp).toFixed(2) }).map(([k, v]) => [k, String(v)]));
    });
}
/** Fill what the price allows: at the best price there is, never worse than the limit. */
function matchOrders() {
    for (const o of orders) {
        if (o.status !== 'open' || o.hold) continue;
        const ltp = price(`${{ NSE: 1, NFO: 2, BSE: 3, BFO: 4 }[o.exchange]}:${o.symboltoken}`);
        const at = o.transactiontype === 'BUY' ? ltp + 0.05 : ltp - 0.05;
        if (o.transactiontype === 'BUY' ? Number(o.price) < at - 1e-9 : Number(o.price) > at + 1e-9) continue;
        fillOrder(o, Number(o.unfilledshares), Number(at.toFixed(2))); pushOrder(o);
    }
}
if (LIVE) setInterval(matchOrders, 100);
/** Returns the answer, or null when none is sent. */
function liveOrder(p, json) {
    if (/cancelOrder/i.test(p)) {
        const o = orders.find((x) => x.orderid === json.orderid);
        if (!o || o.status !== 'open') return { status: false, message: 'Order already processed', errorcode: 'AB1013', data: null };
        o.status = o.orderstatus = 'cancelled'; pushOrder(o);
        return ok({ orderid: o.orderid, uniqueorderid: o.uniqueorderid });
    }
    if (!/placeOrder/i.test(p)) return { status: false, message: 'not in this test', errorcode: 'AB1000', data: null };
    const how = plan.shift();
    if (how === 'gone') return null;
    const n = orders.length + 1;
    const bad = how === 'reject' ? 'RMS: Margin Exceeds, Required:12345.00, Available:0.00' : json.ordertype !== 'LIMIT' ? 'MARKET orders are not allowed for algo orders' : !(Number(json.price) > 0) ? 'price missing' : '';
    const o = { ...json, orderid: `2612240000${String(n).padStart(4, '0')}`, uniqueorderid: `u-${n}-${json.symboltoken}`, averageprice: 0, filledshares: '0', unfilledshares: String(json.quantity), status: bad ? 'rejected' : 'open', orderstatus: bad ? 'rejected' : 'open', text: bad, updatetime: istNow(), exchtime: istNow(), hold: how === 'wait' || how === 'part' };
    orders.push(o); note('orders.jsonl', { how, ...o });
    if (how === 'part') fillOrder(o, 65, price(`2:${o.symboltoken}`));
    setTimeout(() => { pushOrder(o); matchOrders(); }, 40);
    return how === 'lost' ? null : ok({ script: o.tradingsymbol, orderid: o.orderid, uniqueorderid: o.uniqueorderid });
}

const clients = new Set();
let dropUntil = 0;
function send(ws, key, ltp) {
    const seq = (seqs.get(key) || 0) + 1;
    seqs.set(key, seq);
    const now = Date.now();
    const et = now - (now % 1000);
    const vol = 1000 + (scripted(key, now)?.vol ?? 0) + (manual.has(key) || !scripts.has(key) ? seq * 65 : 0); // a pinned price still trades
    ws.send(packet(key, ltp, seq, et, vol));
    sentLog.write(`${key},${seq},${ltp},${et},${now},${vol}\n`);
}
function broadcast(key, ltp) {
    let n = 0;
    for (const ws of clients) if (ws.subs.has(key) && ws.readyState === 1) { send(ws, key, ltp); n += 1; }
    return n;
}
setInterval(() => {
    if (!autoTicks) return;
    for (const ws of clients) for (const key of ws.subs) if (ws.readyState === 1 && !muted.has(key)) send(ws, key, price(key));
}, TICK_MS);

const jwt = `x.${Buffer.from(JSON.stringify({ exp: 2_000_000_000 })).toString('base64url')}.y`;
const ok = (data) => ({ status: true, message: 'SUCCESS', errorcode: '', data });
const IV = { ONE_MINUTE: 1, THREE_MINUTE: 3, FIVE_MINUTE: 5, TEN_MINUTE: 10, FIFTEEN_MINUTE: 15, THIRTY_MINUTE: 30, ONE_HOUR: 60, ONE_DAY: 1440 };
function candles({ exchange, symboltoken, interval, fromdate, todate }) {
    const xt = { NSE: 1, NFO: 2, BSE: 3, BFO: 4 }[exchange];
    const key = `${xt}:${symboltoken}`;
    const step = (IV[interval] || 1) * 60_000;
    const at = (s) => Date.parse(`${s.replace(' ', 'T')}:00+05:30`);
    const rows = [];
    const isoOf = (t) => new Date(t + 19_800_000).toISOString().slice(0, 19) + '+05:30';
    if (scripts.has(key)) {
        const out = new Map();
        for (const seg of scripts.get(key)) seg.bars.forEach(([o, h, l, c, v], i) => {
            const t = seg.t0 + i * 60_000;
            if (t < at(fromdate) || t > at(todate) || t + 60_000 > Date.now()) return;
            const open = Math.floor((t + 19_800_000) / 86_400_000) * 86_400_000 - 19_800_000 + 555 * 60_000; // candles start at 09:15 (Angel's own 10-minute example is 9:15 to 9:25)
            const k = open + Math.floor((t - open) / step) * step;
            const r = out.get(k);
            if (!r) out.set(k, [isoOf(k), o, h, l, c, v]);
            else { r[2] = Math.max(r[2], h); r[3] = Math.min(r[3], l); r[4] = c; r[5] += v; }
        });
        return [...out.values()];
    }
    for (let t = at(fromdate); t < Math.min(at(todate), Date.now() - step) && rows.length < 3000; t += step) {
        const mins = ((t + 19_800_000) % 86_400_000) / 60_000;
        if (mins < 555 || mins >= 930) continue;
        const s = [0, 0.25, 0.5, 0.75, 0.999].map((f) => modelPrice(key, t + f * step)); // pinned prices never change the past
        const iso = new Date(t + 19_800_000).toISOString().slice(0, 19) + '+05:30';
        rows.push([iso, s[0], Math.max(...s), Math.min(...s), s[4], 1000]);
    }
    return rows;
}

const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (c) => { body += c; });
    request.on('end', () => {
        const url = new URL(request.url, 'http://x');
        let json = {};
        try { json = JSON.parse(body || '{}'); } catch { /* form body */ }
        const reply = (obj) => {
            response.writeHead(200, { 'content-type': 'application/json', date: new Date().toUTCString() });
            response.end(JSON.stringify(obj));
        };
        const p = url.pathname;
        if (p.startsWith('/admin/')) {
            const cmd = p.slice(7);
            if (cmd === 'auto') autoTicks = json.on;
            else if (cmd === 'price') { // { key, price, emit=true } : set and (by default) send one tick now
                manual.set(json.key, json.price);
                return reply({ delivered: json.emit === false ? 0 : broadcast(json.key, json.price), sentAt: Date.now() });
            } else if (cmd === 'unpin') manual.delete(json.key);
            else if (cmd === 'clear') manual.clear();
            else if (cmd === 'quote') quotes.set(json.key, json);
            else if (cmd === 'master') masterMode = json.mode;
            else if (cmd === 'greeks') greeksOn = json.on;
            else if (cmd === 'plan') plan.push(...json.next);
            else if (cmd === 'close') { for (const p of net.values()) if (p.tradingsymbol === json.sym) { const n = p.buyqty - p.sellqty; p.sellqty += n; p.sellamount += n * 100; } } // closed in Angel's own app
            else if (cmd === 'orders') return reply({ orders, positions: positions() });
            else if (cmd === 'mute') { if (json.on) muted.add(json.key); else muted.delete(json.key); }
            else if (cmd === 'bars') { // { key, segments: [{ t0, bars }] }
                scripts.set(json.key, json.segments.map((seg) => {
                    let sum = 0;
                    return { ...seg, cum: seg.bars.map((b) => { const before = sum; sum += b[4]; return before; }) };
                }));
            }
            else if (cmd === 'drop') {
                dropUntil = Date.now() + json.ms;
                for (const ws of clients) ws.terminate();
                note('events.jsonl', { e: 'FEED_DROP', ms: json.ms });
            }
            return reply({ autoTicks, clients: clients.size, subs: [...new Set([...clients].flatMap((w) => [...w.subs]))] });
        }
        if (/placeOrder|modifyOrder|cancelOrder/i.test(p)) {
            note('orders-reached-broker.jsonl', { path: p, body });
            if (LIVE) {
                const answer = liveOrder(p, json);
                return answer ? reply(answer) : request.socket.destroy();
            }
            return reply({ status: false, message: 'test broker refuses orders' });
        }
        if (/loginByPassword|generateTokens/.test(p)) return reply(ok({ jwtToken: jwt, feedToken: 'feed', refreshToken: 'refresh' }));
        if (/getCandleData/.test(p)) return reply(ok(candles(json)));
        if (/ScripMaster/.test(p)) { // the public symbol list, in the broker's own format
            if (masterMode === 'error') { response.writeHead(500); return response.end('down'); }
            const x100 = (i) => /^OPT(IDX|STK)$/.test(i.instrumentType) || i.strike > 1000;
            return reply(masterMode === 'empty' ? [] : instruments.map((i) => ({ token: i.token, symbol: i.symbol, name: i.name, expiry: i.expiry, ...(i.strike == null ? {} : { strike: String(x100(i) ? i.strike * 100 : i.strike) }), lotsize: String(i.lotSize), instrumenttype: i.instrumentType, exch_seg: i.exchange, tick_size: '5' })));
        }
        if (/optionGreek/.test(p)) { // Greeks at 10 % volatility (the app's own fallback uses 14 %, so the two can be told apart)
            if (!greeksOn) return reply({ status: false, message: 'No Data Available', errorcode: 'AB9019', data: null });
            const s0 = price('1:99926000');
            return reply(ok(instruments.filter((i) => i.name === json.name && i.expiry === json.expirydate && i.instrumentType === 'OPTIDX')
                .map((i) => ({ name: i.name, expiry: i.expiry, strikePrice: i.strike.toFixed(6), optionType: i.symbol.slice(-2), delta: bsDelta(s0, i.strike, i.expiry, i.symbol.slice(-2), 0.1).toFixed(4), gamma: '0.0005', theta: '-10.1', vega: '12.2', impliedVolatility: '10.00', tradeVolume: '1000' }))));
        }
        if (LIVE && /getOrderBook/i.test(p)) return reply(ok(orders.length ? orders : null));
        if (LIVE && /getTradeBook/i.test(p)) return reply(ok(orders.filter((o) => Number(o.filledshares) > 0).map((o) => ({ ...o, fillprice: o.averageprice, fillsize: o.filledshares, filltime: o.updatetime }))));
        if (LIVE && /getPosition/i.test(p)) return reply(ok(net.size ? positions() : null));
        if (LIVE && /order\/v1\/details/i.test(p)) { const o = orders.find((x) => x.uniqueorderid === p.split('/').at(-1)); return reply(o ? ok(o) : { status: false, message: 'Order not found', errorcode: 'AB1018', data: null }); }
        if (LIVE && /getRMS/i.test(p)) return reply(ok({ net: '500000.00', availablecash: '500000.00', availableintradaypayin: '0', availablelimitmargin: '0', collateral: '0', m2munrealized: '0', m2mrealized: '0', utiliseddebits: '0' }));
        if (/quote/i.test(p)) {
            const fetched = Object.entries(json.exchangeTokens || {}).flatMap(([ex, tokens]) => tokens.map((token) => {
                const xt = { NSE: 1, NFO: 2, BSE: 3, BFO: 4 }[ex];
                const ltp = price(`${xt}:${token}`);
                return { exchange: ex, symbolToken: token, ltp, open: ltp, high: ltp, low: ltp, close: ltp, tradeVolume: 100000, opnInterest: oiOf(token), depth: { buy: [{ price: ltp - 0.05, quantity: 650 }], sell: [{ price: ltp + 0.05, quantity: 650 }] } };
            }));
            return reply(ok({ fetched, unfetched: [] }));
        }
        if (p.includes('api.ipify.org')) return reply({ ip: '127.0.0.1' });
        if (/getRMS/i.test(p)) return reply(ok({ net: '0', availablecash: '0' }));
        return reply(ok([]));
    });
});

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (request, socket, head) => {
    if (Date.now() < dropUntil) return socket.destroy();
    wss.handleUpgrade(request, socket, head, (ws) => {
        ws.subs = new Set();
        if (request.url.includes('smart-stream')) clients.add(ws);
        if (request.url.includes('smart-order-update')) { orderClients.add(ws); ws.on('close', () => orderClients.delete(ws)); }
        ws.on('close', () => clients.delete(ws));
        ws.on('message', (raw) => {
            const text = raw.toString();
            if (text === 'ping') return ws.send('pong');
            try {
                const m = JSON.parse(text);
                for (const group of m.params.tokenList) for (const token of group.tokens) {
                    const key = `${group.exchangeType}:${token}`;
                    if (m.action === 1) ws.subs.add(key); else ws.subs.delete(key);
                    note('events.jsonl', { e: m.action === 1 ? 'SUB' : 'UNSUB', key, sym: byKey.get(key)?.symbol });
                }
            } catch { /* ignore */ }
        });
    });
});
server.listen(Number(process.env.FAKE_PORT), '127.0.0.1', () => console.log('fake broker up', process.env.FAKE_PORT));
