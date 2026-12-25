// Walks through every screen in all its states and writes down every visible button, input, list and tick box.
// controls-map.mjs was made from the code; this checks in the real browser that nothing is missing there.
//   node inventory.mjs   (~4 min)   -> logs/inventory.json
import fs from 'node:fs';
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const A = 'NIFTY12JAN2726000CE', H = 'NIFTY12JAN2726050CE';
const t = await boot({ name: process.env.RUN || 'func4', api: 18084, web: 15177, fake: 19084, start: '10:00:30', title: 'inventory', hash: 'terminal', beforeBackend: async (x) => { for (const k of [A, H]) await x.price(k, 100); } });
const { page } = t;
const found = new Map(); // screen -> Map("kind|name" -> an example)
const btn = (n) => page.getByRole('button', { name: n });
const click = async (n, last) => { const b = btn(n); if (!(await b.count())) { t.log('no button', String(n)); return false; } await (last ? b.last() : b.first()).click({ timeout: 4000 }).catch((e) => t.log('not clicked', `${n}: ${String(e.message).split('\n')[0]}`)); await S.sleep(500); return true; };

/** Every visible control with the words a user reads next to it. Numbers and contract names are shortened, so that rows of a table count once. */
const collect = async (screen) => {
    const list = await page.evaluate(() => {
        const seen = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
        const clean = (x) => (x || '').replace(/\s+/g, ' ').trim();
        const without = (n) => { const c = n.cloneNode(true); c.querySelectorAll('select,input,textarea,button,option').forEach((x) => x.remove()); return clean(c.textContent); };
        const near = (e) => { for (let p = e.parentElement, k = 0; p && k < 4; p = p.parentElement, k += 1) { const x = without(p); if (x) return x; } return ''; };
        return [...document.querySelectorAll('button, input, select, textarea, a[href], summary, [role=button], [role=tab], [role=switch]')].filter(seen).map((e) => {
            const press = !/^(INPUT|SELECT|TEXTAREA)$/.test(e.tagName); const label = e.labels?.[0] || e.closest('label');
            const name = press ? clean(e.innerText) || clean(e.getAttribute('aria-label')) || clean(e.title) : (label && without(label)) || clean(e.placeholder) || clean(e.title) || clean(e.getAttribute('aria-label')) || near(e);
            return [press ? 'button' : e.tagName === 'INPUT' ? e.type : e.tagName.toLowerCase(), name, e.tagName === 'SELECT' ? e.options.length : undefined];
        });
    });
    const m = found.get(screen) || found.set(screen, new Map()).get(screen); let fresh = 0;
    for (const [kind, name, options] of list) {
        const short = name.slice(0, 90).replace(/\b(NIFTY|BANKNIFTY|FINNIFTY|MIDCPNIFTY)\d\w+/g, 'CONTRACT').replace(/\d[\d,.:]*/g, '#').replace(/\b(#[A-Z]{3}#|#-#-#)/g, 'DATE'); const k = `${kind}|${short}`;
        if (!m.has(k)) { m.set(k, { kind, name: short, example: name.slice(0, 90), ...(options ? { options } : {}) }); fresh += 1; }
    }
    return fresh;
};
/** Choose every entry of every list on the screen once: some fields appear only for certain choices. */
const lists = async (screen) => {
    const n = await page.locator('select:visible').count(); let steps = 0;
    for (let i = 0; i < n; i += 1) {
        const s = page.locator('select:visible').nth(i); if (!(await s.count()) || !(await s.isEnabled().catch(() => false))) continue;
        const values = await s.evaluate((e) => [...e.options].filter((o) => !o.disabled).map((o) => o.value)); const was = await s.inputValue();
        for (const v of values.length > 24 ? values.slice(0, 4) : values) { await s.selectOption(v).catch(() => {}); await S.sleep(120); steps += 1; await collect(screen); }
        await s.selectOption(was).catch(() => {}); await S.sleep(150);
    }
    return steps;
};
const part = async (name, fn) => { try { await fn(); } catch (e) { t.log(`ERROR ${name}`, String(e.stack || e).slice(0, 300)); } };

await t.balance(1_000_000);
await part('algo 1', async () => {
    await S.go(page, 'automation'); await S.sleep(1500); await collect('Algo Automation');
    await click('+ Add Symbol / Option Rule'); await click('Option Chain Strike (CE / PE)'); await collect('Algo Automation');
    for (const x of ['BOTH (CE+PE)', 'CE (Call)', 'PE (Put)', 'BOTH (CE+PE)']) { await click(x); await collect('Algo Automation'); }
    t.log('list entries tried (option form)', await lists('Algo Automation'));
    for (const e of await page.locator('summary:visible').all()) { await e.click().catch(() => {}); await S.sleep(200); await collect('Algo Automation'); }
    t.log('rule', await U.algo1Rule(page, { symbol: A, start: '10:00', stop: '10:30', square: '10:35', entry: { mode: 'IMMEDIATE' }, exit: { mode: 'NONE' } })); await collect('Algo Automation');
    await U.master(page, 'Automation', true); await t.wait(async () => Object.keys((await t.algo1()).activeEntries).length, 15_000, 300); await S.sleep(2500); await collect('Algo Automation');
    t.log('list entries tried (contract form)', await lists('Algo Automation')); await page.reload(); await S.sleep(3000); await collect('Algo Automation');
    if (await click(/^⚙ Indicators/)) { for (const x of ['Inputs', 'Style', 'Visibility']) { await click(x); await collect('Chart: Indicators window'); } await click(/^(OK|×)$/); }
    await page.locator('button[title*="ettings"], button:has-text("⚙")').nth(1).click({ timeout: 2000 }).catch(() => {}); await S.sleep(500); await collect('Chart: one indicator'); await page.keyboard.press('Escape');
    await page.reload(); await S.sleep(2500);
    for (const x of ['Renko', 'Line Break', 'Point & Figure', 'Candle']) { await click(x); await collect('Algo Automation'); }
    // every pause message with its own button
    await click(/^Exit All/); await S.sleep(3000); await collect('Algo Automation'); await t.shot('algo1');
});
await part('algo 2', async () => {
    await S.go(page, 'ha-hold'); await S.sleep(1500); await collect('Algo 2 - HA Hold');
    await click('+ New HA Hold Rule'); await click('Option Strike (CE / PE / BOTH)'); await S.sleep(2000); await collect('Algo 2 - HA Hold'); t.log('list entries tried (Algo 2)', await lists('Algo 2 - HA Hold'));
    for (const x of ['Show Chain', 'Hide Chain', /Show .*Chain/, /Hide .*Chain/]) if (await btn(x).count()) { await click(x); await collect('Algo 2 - HA Hold'); }
    t.log('rule', await U.algo2Rule(page, { symbol: H, start: '10:00', stop: '10:30', square: '10:35', c2c: [0, 0], stopPts: 20 })); await U.master(page, 'HA Hold', true); await t.second(2); await t.price(H, 101); await S.sleep(3500); await collect('Algo 2 - HA Hold');
    t.log('trade open', Object.keys((await t.algo2()).activeEntries).length); await click('Candles'); await collect('Algo 2 - HA Hold'); await click(/Raw HA/); await collect('Algo 2 - HA Hold'); await t.shot('algo2');
    await click(/^Exit All/); await S.sleep(2500); await collect('Algo 2 - HA Hold');
});
await part('terminal', async () => {
    await S.go(page, 'terminal'); await S.sleep(1500); await collect('Live Terminal'); t.log('list entries tried (terminal)', await lists('Live Terminal'));
    for (const x of ['BUY', 'SELL']) { await click(x); await collect('Live Terminal'); }
    await S.go(page, 'positions'); await S.sleep(1200); await collect('Positions'); for (const x of [/^Demat Holdings/, /^Margin Limits/, /^Positions \(/]) { await click(x); await collect('Positions'); }
    await S.go(page, 'orders'); await S.sleep(1200); await collect('Order History'); await lists('Order History');
    await S.go(page, 'profile'); await S.sleep(1200); await collect('Settings');
    await S.go(page, 'accounts'); await S.sleep(1200); await collect('Accounts');
    for (const [k, v] of Object.entries({ 'Account label': 'Second', 'SmartAPI API key': 'TESTKEY2', 'Angel client code': 'TEST002', 'Trading PIN': '1111', 'TOTP secret': 'JBSWY3DPEHPK3PXP' })) await page.getByPlaceholder(k).fill(v);
    await click('Authorize & Connect'); await S.sleep(3500); await collect('Accounts'); await t.shot('accounts');
});
await part('option chain', async () => {
    await S.go(page, 'options'); await S.sleep(4000); await collect('Option Chain'); await click('CE + PE Charts'); await S.sleep(2500); await collect('Option Chain'); await click(/^Put \(PE\)$/); await S.sleep(1500); await collect('Option Chain'); await t.shot('option-chain');
});
await part('replay', async () => {
    await S.go(page, 'replay'); await S.sleep(2500); await collect('Replay Lab'); const load = btn(/^Load & Replay$/);
    if (await load.count()) { await load.first().click(); await t.wait(async () => /Tested with the|Replay (took|failed|stopped)/.test(await page.evaluate(() => document.body.innerText)), 60_000, 500); await S.sleep(1500); await collect('Replay Lab'); for (const e of await page.locator('summary:visible').all()) { await e.click().catch(() => {}); await S.sleep(200); await collect('Replay Lab'); } await lists('Replay Lab'); } else t.log('no recording to load');
    await t.shot('replay');
});
await part('top bar', async () => {
    await click(/Real$/); await collect('Window: real trading'); await click('Cancel'); await click(/Logout/); await S.sleep(1500); await collect('Login'); await t.shot('login');
});
const out = Object.fromEntries([...found].map(([s, m]) => [s, [...m.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name))]));
fs.writeFileSync(`${t.s.logs}/inventory.json`, JSON.stringify(out, null, 1));
t.log('controls found', Object.fromEntries(Object.entries(out).map(([s, l]) => [s, l.length])));
await t.finish();
