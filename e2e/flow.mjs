// Shared by the scripted UI tests: boots one isolated stack and gives price control, waiting and result logging.
import fs from 'node:fs';
import * as S from './stack.mjs';
import { offsetFor } from './clock.mjs';

// The frontend of a copy is built for its own ports (setup.sh), so these win over the ports in a script.
const COPY_PORTS = { r22: 2, r23: 3, r33: 3, r24: 4, repair: 10 };

export async function boot({ name, api, web, fake, start, title, day = '2026-12-24', hash = 'automation', env, beforeBackend, logs, viewport = { width: 1700, height: 1000 } }) {
    const own = COPY_PORTS[name];
    if (own) { api = 18080 + own; web = own === 10 ? 15190 : 15173 + own; fake = 19080 + own; }
    const s = S.paths(name, { api, web, fake, ...(logs ? { logs } : {}) });
    const off = offsetFor(start, day);
    const t = { s, off, results: [], pages: {} };
    t.now = () => Date.now() + off;
    t.ist = (ms = t.now()) => new Date(ms + 19_800_000).toISOString().slice(11, 23);
    t.at = (hms) => Date.parse(`${day}T${hms.length === 5 ? `${hms}:00` : hms}+05:30`);
    t.log = (m, x) => { const l = `${t.ist()} ${m}${x === undefined ? '' : ` ${typeof x === 'string' ? x : JSON.stringify(x)}`}`; console.log(l.slice(0, 700)); fs.appendFileSync(`${s.logs}/${title}.log`, `${l}\n`); };
    /** One row of the report. pass: true / false / null (not tested). */
    t.pictures = [];
    const save = () => fs.writeFileSync(`${s.logs}/${title}-results.json`, JSON.stringify(t.results, null, 1));
    t.check = (id, test, expected, actual, pass, proof, data) => {
        const r = { id, test, expected, actual, status: pass === null ? 'NOT TESTED' : pass ? 'PASS' : 'FAIL', proof, ...(data ? { data } : {}) };
        t.results.push(r); save();
        if (!/\.png$/.test(String(proof || ''))) { // every result needs a picture as well as the log: take one now, without waiting for it
            const p = t.page && !t.page.isClosed() ? t.page : t.ctx?.pages().find((x) => !x.isClosed());
            const f = `${title}-check-${id.replace(/\W+/g, '-')}`;
            if (p) t.pictures.push(p.screenshot({ path: `${s.logs}/${f}.png`, fullPage: true, timeout: 10_000 }).then(() => { r.data = r.data || proof; r.proof = `${name}/logs/${f}.png`; save(); }).catch(() => {}));
        }
        t.log(`${pass === null ? 'n/a ' : pass ? 'PASS' : 'FAIL'} ${id} ${test} | expected: ${expected} | actual: ${typeof actual === 'string' ? actual : JSON.stringify(actual)}`);
    };
    t.until = async (ms) => { while (t.now() < ms) await S.sleep(Math.min(1000, Math.max(5, ms - t.now()))); };
    /** Wait for second `sec` of the current minute, or of the next one if it has passed. */
    t.second = async (sec) => { const n = t.now(); const m = n - (n % 60_000) + sec * 1000; await t.until(m > n ? m : m + 60_000); };
    t.instruments = JSON.parse(fs.readFileSync(`${s.app}/backend/.cache/instruments.json`, 'utf8'));
    t.key = (sym) => { const i = t.instruments.find((x) => x.symbol === sym); if (!i) throw new Error(`no contract ${sym}`); return `${i.exchangeType}:${i.token}`; };
    /** Pin a price: sent at once as a tick and repeated twice a second. */
    t.price = async (sym, price) => { const r = await S.admin(s, 'price', { key: t.key(sym), price }); return r.sentAt; };
    t.fake = S.startFake(s, off, env);
    for (let i = 0; i < 120; i += 1) { await S.sleep(500); if (await S.admin(s, 'status').then(() => true, () => false)) break; } // slow to start on a busy computer
    await beforeBackend?.(t);
    t.be = await S.startBackend(s, off, env);
    t.webServer = await S.startWeb(s);
    t.browser = await S.launchBrowser();
    t.ctx = await t.browser.newContext({ viewport });
    t.open = async (h) => {
        const p = await S.openApp(s, t.ctx, off, h);
        p.dialogs = [];
        p.on('dialog', (d) => { p.dialogs.push(d.message()); d.accept(); });
        t.token = await p.evaluate(() => localStorage.getItem('dash_auth_token'));
        return p;
    };
    t.page = await t.open(hash);
    t.get = async (p) => { for (let i = 0; ; i += 1) try { return await fetch(`http://localhost:${s.api}${p}`, { headers: { Authorization: `Bearer ${t.token}` } }).then((x) => x.json()); } catch (e) { if (i >= 5) throw e; await S.sleep(2000); } }; // a backend that stands still drops the connection: ask again
    t.algo1 = () => t.get('/api/algo/status');
    t.algo2 = () => t.get('/api/ha-hold/status');
    /** Poll fn until it returns something truthy (or time runs out: returns null). */
    t.wait = async (fn, ms = 5000, every = 60) => { const end = Date.now() + ms; for (;;) { const r = await fn(); if (r) return r; if (Date.now() > end) return null; await S.sleep(every); } };
    t.balance = async (amount, page = t.page) => {
        await S.go(page, 'profile');
        await page.fill('#paperCoins', String(amount));
        await page.getByRole('button', { name: 'Save Paper Balance' }).click();
        await S.sleep(1200);
    };
    t.shot = async (nm, page = t.page) => { const f = `${title}-${nm}`; await S.shot(s, page, f); return `${name}/logs/${f}.png`; };
    t.sent = (sym) => { const k = `${t.key(sym)},`; return fs.readFileSync(`${s.logs}/sent.csv`, 'utf8').split('\n').filter((l) => l.startsWith(k)).map((l) => { const a = l.split(','); return { p: +a[2], at: +a[4] }; }); };
    t.restartBackend = async (downMs = 0) => { t.be.kill(); await S.sleep(500 + downMs); t.be = await S.startBackend(s, off, env); };
    t.timelines = () => { const f = `${s.app}/backend/.data/execution-timelines.jsonl`; return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []; };
    t.finish = async () => {
        await Promise.all(t.pictures);
        t.log(`orders that reached the (fake) broker: ${fs.existsSync(`${s.logs}/orders-reached-broker.jsonl`) ? 'YES' : 'none'}; blocked outside connections: ${fs.existsSync(`${s.logs}/blocked.log`) ? 'YES' : 'none'}`);
        const n = (x) => t.results.filter((r) => r.status === x).length;
        t.log(`DONE ${title}: ${n('PASS')} pass, ${n('FAIL')} fail, ${n('NOT TESTED')} not tested`);
        await t.browser.close().catch(() => {}); t.be.kill(); t.fake.kill();
        process.exit(0);
    };
    process.on('unhandledRejection', (e) => { t.log(`UNHANDLED ${e?.stack || e}`); });
    return t;
}
export { S };
