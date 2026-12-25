// A2: a CE + PE rule and one of the two legs cannot be bought. What happens to the other leg?
//   refused: the price quote of one contract is 3 % above the last price when the rule starts; the app refuses the order itself
//   waiting: the same quote on a contract the app has just subscribed: the order is accepted, but nobody sells at that price
//   money:   the paper balance is enough for one leg only
//   node oneleg.mjs   (~6 min)
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const E2 = 'NIFTY12JAN27', K = [25000, 25100, 25200, 25300, 25400];
const t = await boot({ name: process.env.RUN || 'func4', api: 18084, web: 15177, fake: 19084, start: '10:00:20', title: 'oneleg', beforeBackend: async (x) => { await x.price('Nifty 50', 25800); for (const k of K) for (const c of ['CE', 'PE']) await x.price(`${E2}${k}${c}`, 100); } });
const { page, s } = t;
const now = { entry: { mode: 'IMMEDIATE' }, exit: { mode: 'NONE' }, stop: '10:40', square: '10:45', max: 1 };
const minuteIn = (sec) => t.ist(Math.ceil((t.now() + sec * 1000) / 60_000) * 60_000).slice(0, 5);
const net = async (sym) => (await t.get('/api/account/snapshot')).positions.data.filter((p) => p.tradingsymbol === sym).reduce((a, p) => a + Number(p.netqty), 0);
const legs = async (id) => { const a = await t.algo1(); return Object.fromEntries(['CE', 'PE'].map((c) => [c, { appSaysOpen: !!a.activeEntries[`${id}:${c}`], state: a.ruleStates[`${id}:${c}`] }])); };
const allOff = async () => { for (const [i, r] of (await t.algo1()).rules.entries()) if (r.enabled) { await page.locator('button[title^="Switch this rule"]').nth(i).click(); await S.sleep(900); } };
await t.balance(1_000_000); await S.go(page, 'automation');

const run = async (id, kind, bad, strike) => {
    const good = bad === 'PE' ? 'CE' : 'PE', sym = (c) => `${E2}${strike}${c}`;
    await S.admin(s, 'quote', { key: t.key(sym(bad)), askPct: 3 });
    const start = kind === 'refused' ? minuteIn(14) : '10:00';
    const msg = await U.algo1Rule(page, { ...now, start, option: { type: 'BOTH', expiry: '12JAN2027', mode: 'EXACT_STRIKE', strike } }); if (!msg.startsWith('OK')) t.log('SAVE', msg);
    const rule = (await t.algo1()).rules.at(-1).id; await U.master(page, 'Automation', true); if (kind === 'refused') await t.until(t.at(start)); await S.sleep(9000);
    const l = await legs(rule); const tries = t.timelines().filter((x) => x.symbol === sym(bad)), g = t.timelines().filter((x) => x.symbol === sym(good));
    const order = (await t.get('/api/trade/orders')).data.filter((o) => o.tradingsymbol === sym(bad)).map((o) => o.status);
    const facts = { [good]: { ...l[good], held: await net(sym(good)) }, [bad]: { ...l[bad], held: await net(sym(bad)), tries: tries.length, order: order[0] || 'none', why: [...new Set(tries.map((x) => x.error || x.status))][0] } };
    const shot = await t.shot(id);
    // the quote is normal again
    await S.admin(s, 'quote', { key: t.key(sym(bad)), askPct: 0 }); const from = Date.now();
    const got = await t.wait(async () => (await net(sym(bad))) > 0, 70_000, 200); const sec = ((Date.now() - from) / 1000).toFixed(1); await S.sleep(1500);
    const after = { [good]: await net(sym(good)), [bad]: await net(sym(bad)) }; const risk = (await t.get('/api/risk/status')).positions.filter((p) => p.symbol === sym(bad)).map((p) => p.quantity)[0] ?? 0;
    const ok = kind === 'refused' ? l[good].appSaysOpen && facts[good].held === 65 && !l[bad].appSaysOpen && facts[bad].held === 0 : l[bad].appSaysOpen === (facts[bad].held > 0);
    t.check(id, kind === 'refused' ? `CE + PE rule, the ${bad} order is refused (its ask is 3 % above the price)` : `CE + PE rule, the ${bad} order is accepted but not filled`, kind === 'refused' ? `the ${good} leg is bought; the app shows the ${bad} leg as not bought; report what it does next` : `the app shows the ${bad} leg as open only when it is really bought`,
        { ...facts, afterTheQuoteIsNormal: got ? `${bad} leg bought ${sec} s later` : `${bad} leg not bought within 70 s`, heldAtTheEnd: after, riskRulesCount: risk, tries: tries.map((x) => t.ist(x.orderSentAt || x.conditionMatchedAt).slice(0, 8)) }, ok, shot);
    await allOff();
};
await run('A2b-PE', 'refused', 'PE', 25000);
await run('A2b-CE', 'refused', 'CE', 25100);
await run('A2e-PE', 'waiting', 'PE', 25200);
await run('A2e-CE', 'waiting', 'CE', 25300);

// money for one leg only: 65 x 100 = 6,500 for each leg
await page.getByRole('button', { name: /^Exit All/ }).click(); await S.sleep(5000);
await t.balance(9000); await S.go(page, 'automation'); await S.sleep(1500);
const resume = page.getByRole('button', { name: 'Resume Algo 1 Entries' }); if (await resume.count()) { await resume.click(); await S.sleep(1500); }
const said = await U.algo1Rule(page, { ...now, start: '10:00', option: { type: 'BOTH', expiry: '12JAN2027', mode: 'EXACT_STRIKE', strike: 25400 } });
const last = (await t.algo1()).rules.at(-1); await U.master(page, 'Automation', true); await S.sleep(9000);
const held = { CE: await net(`${E2}25400CE`), PE: await net(`${E2}25400PE`) };
const tried = t.timelines().filter((x) => x.symbol.startsWith(`${E2}25400`)).map((x) => `${x.symbol.slice(-2)} ${x.error || x.status}`);
t.check('A2d', 'CE + PE rule with a paper balance of ₹9,000: enough for one leg (₹6,500), not for two', 'one leg is bought, the other is refused because the money is not there', { savedRule: last.strikeSelection?.strikePrice, held, orders: tried, app: said.slice(0, 120) },
    last.strikeSelection?.strikePrice === 25400 ? (held.CE > 0) !== (held.PE > 0) : null, await t.shot('A2d'));
await t.finish();
