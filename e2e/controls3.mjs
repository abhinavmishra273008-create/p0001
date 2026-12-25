// The remaining buttons of the two algo panels, each pressed in the browser and checked in the backend.
//   node controls3.mjs   (~14 min)
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';
import * as R from './ref.mjs';

const E1 = 'NIFTY05JAN27', E2 = 'NIFTY12JAN27', SPOT = 'Nifty 50', BANK = 'Nifty Bank';
const D1 = `${E1}25500CE`, D2 = `${E1}25400CE`, D3 = `${E1}25300CE`, H1 = `${E1}26000CE`, H2 = `${E1}26100CE`, H3 = `${E1}26200CE`, D4 = `${E1}25200CE`, BC = `${E1}25700CE`, BP = `${E1}25700PE`;
const t = await boot({ name: process.env.RUN || 'func3', api: 18083, web: 15176, fake: 19083, start: '10:00:20', title: 'controls3', hash: 'automation',
    beforeBackend: async (x) => { await x.price(SPOT, 25800); await x.price(BANK, 58010); for (const k of [D1, D2, D3, D4, H1, H2, H3, BC, BP]) await x.price(k, 100); } });
const { page, s } = t;
const last = {};
const P = async (k, p) => { last[k] = p; return t.price(k, p); };
const body = (p = page) => p.locator('body').innerText();
const btn = (name) => page.getByRole('button', { name, exact: typeof name === 'string' });
const part = async (id, fn) => { if (process.env.ONLY && !new RegExp(process.env.ONLY).test(id)) return; try { await fn(); } catch (e) { t.log(`SCRIPT ERROR in ${id}: ${e.message.slice(0, 300)}`); await t.shot(`error-${id.replace(/\W+/g, '-')}`); } };
const msg = async () => (await page.locator('p.text-emerald-300, p.text-rose-300').allInnerTexts()).join(' | ').slice(0, 300);
const rules1 = async () => (await t.algo1()).rules; const rules2 = async () => (await t.algo2()).rules;
const open1 = async (sym) => Object.values((await t.algo1()).activeEntries).find((e) => e.symbol === sym) || null;
const open2 = async (sym) => Object.values((await t.algo2()).activeEntries || {}).find((e) => e.symbol === sym) || null;
const log1 = async (sym) => (await t.algo1()).tradeLog.filter((r) => r.symbol === sym);
const log2 = async (sym) => (await t.algo2()).tradeLog.filter((r) => r.symbol === sym);
const held = async (sym) => (await t.get('/api/account/snapshot')).positions.data.filter((q) => q.tradingsymbol === sym).reduce((n, q) => n + +q.netqty, 0);
/** A green tick in a fresh candle: the entry signal of every rule used here. */
const green = async (...syms) => { await t.second(2); for (const k of syms) await P(k, Math.round(((last[k] || 100) + 1) * 20) / 20); };
const card = (sym) => page.locator('div.rounded-lg', { has: page.locator('button.text-left', { hasText: sym }) }).filter({ has: page.getByRole('button', { name: /^(ON|OFF)$/ }) }).last();
const sw = (sym) => card(sym).getByRole('button', { name: /^(ON|OFF)$/ });
const contracts = (name, exp) => t.instruments.filter((i) => i.name === name && i.expiry === exp && i.instrumentType === 'OPTIDX');
const tick = { start: '10:01', stop: '11:00', square: '11:05', max: 9, entry: { mode: 'CANDLE_GREEN_TICK' }, exit: { mode: 'CANDLE_RED_TICK_START' } };

await t.balance(5_000_000); await S.go(page, 'automation');

// ------------------------------------------------------------------ Algo 1: symbol list, strikes, delta
await part('sync', async () => {
    await btn('↻ Sync IPOs & Symbols').click(); const ok = await t.wait(async () => /Synced [\d,]+ symbols/.test(await body()) && msg(), 60_000, 500);
    const n = Number(ok?.match(/Synced ([\d,]+)/)?.[1].replace(/,/g, '')); const f = await t.shot('sync');
    await S.admin(s, 'master', { mode: 'error' }); await btn('↻ Sync IPOs & Symbols').click(); const bad = await t.wait(async () => /fail|error|50\d/i.test(await msg()) && msg(), 20_000, 300); await S.admin(s, 'master', { mode: 'full' });
    const found = (await t.get('/api/instruments/search?q=NIFTY05JAN2725500CE').catch(() => null)); const still = JSON.stringify(found || '').includes('NIFTY05JAN2725500CE');
    t.check('Y-sync', '↻ Sync IPOs & Symbols: a good download, then the broker is down', `${t.instruments.length} symbols loaded; then an error is shown and the old list stays`, { message: ok, whenDown: bad, listStillWorks: still }, n === t.instruments.length && !!bad && still, f);
});
await part('strikes', async () => {
    await btn('+ Add Symbol / Option Rule').click(); await btn('Option Chain Strike (CE / PE)').click(); await S.sleep(800);
    await btn('BOTH (CE+PE)').click(); await S.field(page, 'Strike Selection Mode', 'select').selectOption('ATM_OFFSET');
    const exps = [...new Set(t.instruments.filter((i) => i.name === 'NIFTY' && i.instrumentType === 'OPTIDX').map((i) => i.expiry))].map((e) => [e, Date.parse(`${e.slice(0, 2)} ${e.slice(2, 5)} ${e.slice(5)} GMT+0530`)]).filter((e) => e[1] >= t.at('00:00')).sort((a, b) => a[1] - b[1]);
    const shown = (await S.field(page, 'Expiry Date', 'select').locator('option').allInnerTexts()).slice(1);
    const legs = async () => { const b = await body(); return [b.match(/CALL: (\S+)/)?.[1], b.match(/PUT: (\S+)/)?.[1]]; };
    const nearest = await t.wait(async () => { const l = await legs(); return l[0] && l; }, 8000, 200);
    await S.field(page, 'Expiry Date', 'select').selectOption('05JAN2027');
    const wrong = {}; const steps = ['ATM', ...[1, 2, 3, 4, 5].flatMap((n) => [`ITM${n}`, `OTM${n}`])];
    for (const m of steps) {
        await S.field(page, 'ITM / ATM / OTM Step', 'select').selectOption(m); const d = m === 'ATM' ? 0 : (m[0] === 'I' ? -50 : 50) * +m[3]; const want = [`${E1}${25800 + d}CE`, `${E1}${25800 - d}PE`];
        const got = await t.wait(async () => { const l = await legs(); return l.join() === want.join() && l; }, 5000, 150); if (!got) wrong[m] = { got: await legs(), want };
    }
    t.check('Y-strike-steps', 'ATM, ITM1-5 and OTM1-5 for CE and PE (spot 25,800), expiry list, "Nearest Active Expiry"', 'the right strike each time; expiries as listed; nearest = the first one', { steps: steps.length, wrong, expiriesShown: shown.length, expiriesListed: exps.length, nearest, nearestExpected: exps[0][0] }, !Object.keys(wrong).length && shown.length === exps.length && nearest?.[0].includes(`${exps[0][0].slice(0, 5)}${exps[0][0].slice(7)}`), await t.shot('strike-steps'));
    // exact strike, an unlisted strike, Preview Strike
    await S.field(page, 'Strike Selection Mode', 'select').selectOption('EXACT_STRIKE'); await btn('CE (Call)').click(); await S.field(page, 'Strike Price', 'input').fill('26050'); await btn('Preview Strike').click();
    const ex = await t.wait(async () => (await body()).match(/Selected Strike: (\S+)/)?.[1] === `${E1}26050CE`, 6000, 200);
    await S.field(page, 'Strike Price', 'input').fill('25825'); await btn('Preview Strike').click(); await S.sleep(2500); const odd = (await body()).match(/Selected Strike: \S+|[^\n]*(?:not listed|not found|No option|No .*strike)[^\n]*/i)?.[0];
    t.check('Y-strike-exact', 'Exact Strike 26050, then 25825 (not listed); Preview Strike', 'NIFTY05JAN2726050CE; then a clear message', { exact: !!ex, unlisted: odd }, !!ex && !!odd && !/Selected Strike/.test(odd), await t.shot('strike-exact'));
    // another underlying, picked from the list and typed in the quick filter
    await page.getByPlaceholder('Quick filter e.g. SBIN, RELIANCE...').fill('BANKNIFTY'); await S.sleep(2500); await S.field(page, 'Strike Selection Mode', 'select').selectOption('ATM_OFFSET'); await S.field(page, 'ITM / ATM / OTM Step', 'select').selectOption('OTM1'); await btn('Preview Strike').click(); await S.sleep(3000);
    const bn = (await body()).match(/Selected Strike: (\S+)/)?.[1]; const list = contracts('BANKNIFTY', [...new Set(t.instruments.filter((i) => i.name === 'BANKNIFTY' && i.instrumentType === 'OPTIDX').map((i) => i.expiry))].map((e) => [e, Date.parse(`${e.slice(0, 2)} ${e.slice(2, 5)} ${e.slice(5)} GMT+0530`)]).sort((a, b) => a[1] - b[1])[0][0]).filter((i) => i.symbol.endsWith('CE')).sort((a, b) => a.strike - b.strike);
    const ai = list.reduce((a, i, n) => (Math.abs(i.strike - 58010) < Math.abs(list[a].strike - 58010) ? n : a), 0);
    t.check('Y-underlying', 'Underlying typed in "Quick filter": BANKNIFTY (spot 58,010), OTM1 CE', list[ai + 1]?.symbol, bn, bn === list[ai + 1]?.symbol, await t.shot('underlying'));
});
await part('delta', async () => {
    await page.getByPlaceholder('Quick filter e.g. SBIN, RELIANCE...').fill('NIFTY'); await S.sleep(2000); await S.field(page, 'Expiry Date', 'select').selectOption('12JAN2027'); await btn('BOTH (CE+PE)').click(); await S.field(page, 'Strike Selection Mode', 'select').selectOption('DELTA'); await S.sleep(1500);
    const best = (type, q) => contracts('NIFTY', '12JAN2027').filter((i) => i.symbol.endsWith(type)).map((i) => [i.symbol, Math.abs(R.bsDelta(25800, i.strike, i.expiry, type, 0.1, t.now()))]).sort((a, b) => Math.abs(a[1] - q) - Math.abs(b[1] - q))[0];
    const box = page.locator('div').filter({ hasText: /^Target Delta/ }).last(); const out = {};
    for (const q of [0.2, 0.3, 0.5, 0.7, 0.1, 0.05]) {
        if (q >= 0.2) await box.getByRole('button', { name: q.toFixed(1), exact: true }).click(); else { await box.locator('input').first().fill(String(q)); await box.locator('input').first().press('Tab'); }
        await S.sleep(400); await btn('Preview Strike').click(); await S.sleep(2300); const b = await body(); const got = [b.match(/CALL: (\S+)[^\n]*?Δ (-?[\d.]+)/)?.slice(1, 3), b.match(/PUT: (\S+)[^\n]*?Δ (-?[\d.]+)/)?.slice(1, 3)];
        const w = [best('CE', q), best('PE', q)]; out[q] = got[0]?.[0] === w[0][0] && got[1]?.[0] === w[1][0] ? 'ok' : { got: got.map((x) => x?.join(' Δ')), expected: w.map((x) => `${x[0]} Δ ${x[1].toFixed(2)}`) };
    }
    const f = await t.shot('delta');
    t.check('Y-delta', 'By Delta: buttons 0.2, 0.3, 0.5, 0.7', 'the listed contract with that delta (broker Greeks)', { 0.2: out[0.2], 0.3: out[0.3], 0.5: out[0.5], 0.7: out[0.7] }, [0.2, 0.3, 0.5, 0.7].every((q) => out[q] === 'ok'), f);
    t.check('Y-delta-low', 'By Delta: 0.10 and 0.05 typed (the form allows 0.05 to 0.95)', 'the listed contract with that delta', { 0.1: out[0.1], 0.05: out[0.05] }, out[0.1] === 'ok' && out[0.05] === 'ok', f);
});

// ------------------------------------------------------------------ Algo 1: save, cards, switches, delete
await part('save off', async () => {
    const m = await U.algo1Rule(page, { ...tick, symbol: D1 }, { save: 'Save Rule' });
    const lots = page.locator('label', { hasText: 'Lots (1 lot' }); for (const x of [1, 1, 1, 0]) await lots.locator('button').nth(x).click(); const shown = await S.field(page, 'Lots (1 lot', 'input').inputValue(); await U.press(page, 'Save Rule', 'Saved:');
    const r = (await rules1()).at(-1);
    t.check('Y-save-rule', 'Save Rule on a new rule; Lots + + + −', 'stored, switched OFF, 3 lots', { message: m, screenLots: shown, stored: { enabled: r.enabled, lots: r.lots } }, m.startsWith('OK') && !r.enabled && r.lots === 3 && shown === '3', await t.shot('save-off'));
    // a click on the words beside the field must not change it
    await lots.click({ position: { x: 20, y: 6 } }); await S.sleep(300); const afterClick = await S.field(page, 'Lots (1 lot', 'input').inputValue();
    t.check('Y-lots-label', 'Click on the words "Lots (1 lot = broker lot size)"', 'lots stay 3', `lots are ${afterClick}`, afterClick === '3', await t.shot('lots-label'));
    // edit without saving, then click the card: the stored values come back
    await S.field(page, 'Stop New Entries').fill('12:34'); await U.openRule(page, D1); await S.sleep(500); const back = await S.field(page, 'Stop New Entries').inputValue();
    t.check('Y-card-click', 'Click a rule card after an unsaved edit', 'the form shows the stored rule (11:00)', back, back === '11:00', 'controls3.log');
    // master ON with an edited rule that is OFF
    if (await btn(/^Automation ON/).count()) await U.master(page, 'Automation', false); // it is ON in a fresh app
    await S.field(page, 'Max trades per day').fill('8'); await btn(/^Automation OFF/).click(); await S.sleep(2500); const r2 = (await rules1()).at(-1); const mm = await msg();
    t.check('Y-master-saves', 'Automation switched ON while a rule that is OFF is open on screen with an unsaved edit', 'the rule stays OFF (nobody switched it on) and the edit is not saved by itself', { message: mm, ruleNow: { enabled: r2.enabled, max: r2.maxEntriesPerDay } }, !r2.enabled && r2.maxEntriesPerDay === 9, await t.shot('master-saves'));
    if (r2.enabled) { await sw(D1).click(); await S.sleep(800); }
});
await part('save: all rules off', async () => {
    await U.master(page, 'Automation', false); await U.algo1Rule(page, { ...tick, symbol: D4 }, { save: 'Save Rule' }); const list = async () => (await rules1()).map((r) => `${r.tradingsymbol} ${r.enabled ? 'ON' : 'OFF'}`); const was = await list();
    await U.master(page, 'Automation', true); await S.sleep(1200); const m = await msg(); const now = await list();
    t.check('Y-master-all-off', 'Two saved rules, both OFF, nothing edited; Automation switched ON', 'both rules stay OFF and the app says that no rule is on', { before: was, message: m, after: now }, was.length === 2 && now.every((x) => x.endsWith('OFF')), await t.shot('master-all-off'));
    await page.getByRole('button', { name: new RegExp(`^Delete rule .*${D4}`) }).click(); await S.sleep(1200); if ((await rules1())[0].enabled) { await sw(D1).click(); await S.sleep(800); }
});
await part('switches', async () => {
    await green(D1); await S.sleep(3000); const off = await open1(D1);
    t.check('Y-rule-off', 'Rule OFF, master ON, green candle', 'no trade', { traded: !!off }, !off, 'controls3.log');
    await sw(D1).click(); await S.sleep(900); const m = await msg(); await S.sleep(1500); await P(D1, last[D1] + 0.5); const e = await t.wait(() => open1(D1), 4000);
    t.check('Y-rule-on', 'Rule switched ON on its card, candle still green', 'trades without a restart, 195 pieces', { message: m, quantity: e?.quantity }, e?.quantity === 195, await t.shot('rule-on'));
    // rule OFF with an open trade: is the exit rule still followed?
    await sw(D1).click(); await S.sleep(900); await t.second(2); await P(D1, last[D1] - 1); await S.sleep(3000); const l = await log1(D1); const st = !!(await open1(D1));
    t.check('Y-off-open', 'Rule switched OFF with a trade open, then its exit condition (red candle) comes', 'report: is the exit rule still followed?', { stillOpen: st, lastRow: l.at(-1) && [l.at(-1).side, l.at(-1).exitReason], textOnCard: (await card(D1).innerText()).split('\n').slice(0, 3) }, !st, await t.shot('off-open'));
    await sw(D1).click(); await S.sleep(900); if (st) { await t.second(2); await P(D1, last[D1] - 1); await S.sleep(2500); }
    // master OFF with a trade open
    await green(D1); await t.wait(() => open1(D1), 4000); await btn(/^Automation ON/).click(); await S.sleep(1200); const m2 = await msg(); const had = !!(await open1(D1)); await t.second(2); await P(D1, last[D1] - 1); await S.sleep(3000); const st2 = !!(await open1(D1));
    t.check('Y-master-off-open', 'Automation switched OFF with a trade open, then its exit condition comes', 'report: is the exit rule still followed?', { hadTrade: had, message: m2, stillOpen: st2 }, had && !st2, await t.shot('master-off-open'));
    await green(D1); await S.sleep(2500); const n = (await log1(D1)).filter((r) => r.side === 'BUY').length; await P(D1, last[D1] + 0.5); await S.sleep(1500);
    t.check('Y-master-off', 'Automation OFF, green candle', 'no new trade', { newBuys: (await log1(D1)).filter((r) => r.side === 'BUY').length - n }, (await log1(D1)).filter((r) => r.side === 'BUY').length === n, 'controls3.log');
    await U.master(page, 'Automation', true);
});
await part('delete', async () => {
    t.log('SL', await U.riskRules(page, { sl: 5 }));
    await U.algo1Rule(page, { ...tick, symbol: D2, exit: { mode: 'NONE' } }); await green(D2); const e = await t.wait(() => open1(D2), 5000); await S.sleep(3000);
    await page.getByRole('button', { name: new RegExp(`^Delete rule .*${D2}`) }).click(); await S.sleep(1500); const dlg = page.dialogs.at(-1); const gone = !(await rules1()).some((r) => r.tradingsymbol === D2); const answer = (await body()).match(/[^\n]*Close the trade first[^\n]*/)?.[0]; const q1 = await held(D2);
    await P(D2, last[D2] - 3); await S.sleep(1200); const q2 = await held(D2); await P(D2, last[D2] - 3); await S.sleep(2500); const q3 = await held(D2); const a = await t.algo1();
    t.check('Y-delete-open', '✕ on an Algo 1 rule with a trade open; then the price falls through the 5-point Stop Loss', 'says that the trade must be closed first; the rule stays; Stop Loss still sells once', { bought: e?.quantity, question: dlg?.slice(0, 150), answer, ruleGone: gone, heldAfterDelete: q1, heldAt3PointsDown: q2, heldAt6PointsDown: q3, lastRow: a.tradeLog.filter((r) => r.symbol === D2).slice(-1).map((r) => [r.side, r.exitReason, r.fillPrice]) }, !!answer && !gone && q1 === e?.quantity && q2 === q1 && q3 === 0, await t.shot('delete-open'));
    t.log('SL off', await U.riskRules(page, { sl: false }));
    await U.algo1Rule(page, { ...tick, symbol: D3 }, { save: 'Save Rule' }); await page.getByRole('button', { name: new RegExp(`^Delete rule .*${D3}`) }).click(); await S.sleep(1200);
    t.check('Y-delete', '✕ on an Algo 1 rule without a trade', 'asks first; rule gone', { question: page.dialogs.at(-1)?.slice(0, 80), left: (await rules1()).filter((r) => r.tradingsymbol === D3).length }, /Delete/.test(page.dialogs.at(-1)) && !(await rules1()).some((r) => r.tradingsymbol === D3), 'controls3.log');
});
await part('chart views', async () => {
    await U.algo1Rule(page, { ...tick, option: { type: 'BOTH', expiry: '05JAN2027', mode: 'EXACT_STRIKE', strike: 25700 } }, { save: 'Save Rule' }); await S.sleep(5000);
    const n = () => page.getByRole('group', { name: 'Timeframe' }).count(); const strips = async () => ((await body()).match(/\d\d\/\d\d\/\d{4}, \d\d:\d\d:\d\d OHLC [\d.]+ \/ [\d.]+ \/ [\d.]+ \/ ([\d.]+)/g) || []).map((x) => +x.split('/ ').at(-1));
    const got = {}; await P(BC, 111); await P(BP, 122); await S.sleep(1500);
    for (const [k, re] of [['both', /^Both Call \+ Put/], ['call', /25700 CE/], ['put', /25700 PE/], ['spot', /^Spot · NIFTY/], ['both again', /^Both Call \+ Put/]]) { await page.locator('div', { hasText: 'Exact Chosen Strike / Instrument Graph' }).last().locator('..').getByRole('button', { name: re }).first().click(); await S.sleep(3500); got[k] = { charts: await n(), close: await strips() }; if (k !== 'both again') await t.shot(`view-${k}`); }
    t.check('Y-chart-views', 'Chart buttons Both / Call / Put / Spot', '2 charts (111 and 122), then 1 (111), 1 (122), 1 (spot 25800), 2 again', got, got.both.charts === 2 && got.both.close.join() === '111,122' && got.call.close.join() === '111' && got.put.close.join() === '122' && got.spot.close.join() === '25800' && got['both again'].charts === 2, 'controls3-view-both.png');
});
await part('resume', async () => {
    await S.go(page, 'accounts'); await btn(/STOP ALL/).first().click(); await S.sleep(1500); await S.go(page, 'automation'); const txt = (await body()).match(/[^\n]*(?:Stop All|STOP ALL)[^\n]*/)?.[0]; const n0 = (await log1(D1)).length;
    await green(D1); await S.sleep(2500); const during = (await log1(D1)).length - n0; const f = await t.shot('stop-all'); await btn('Resume Trading').click(); await S.sleep(1500); await green(D1); const e = await t.wait(() => open1(D1), 5000);
    t.check('Y-resume-trading', 'STOP ALL (Accounts), then Resume Trading (Algo Automation)', 'no trade while stopped; trades again after Resume', { banner: txt, tradesWhileStopped: during, afterResume: !!e }, during === 0 && !!e, f);
    await btn(/^Exit All/).click(); await S.sleep(2500); const closed = !(await open1(D1)); await green(D1); await S.sleep(2500); const blocked = !(await open1(D1)); const b = await btn('Resume Algo 1 Entries').count(); await btn('Resume Algo 1 Entries').click(); await S.sleep(1200); const m = await msg(); await green(D1); const e2 = await t.wait(() => open1(D1), 5000);
    t.check('Y-resume-algo1', 'Exit All, then Resume Algo 1 Entries', 'closed and blocked; trades again after Resume', { closed, blocked, button: b, message: m, afterResume: !!e2 }, closed && blocked && b === 1 && !!e2, await t.shot('resume-algo1'));
});

// ------------------------------------------------------------------ Algo 2 panel
const c2 = () => page.locator('table').filter({ hasText: 'Strike · Both' });
await part('algo2 chain', async () => {
    await S.go(page, 'ha-hold'); if (await btn('Resume Algo 2').count()) await btn('Resume Algo 2').click(); await btn('+ New HA Hold Rule').click(); await btn('Option Strike (CE / PE / BOTH)').click(); await S.sleep(500); await S.field(page, 'Expiry', 'select').selectOption('05JAN2027'); await S.field(page, 'Strike Mode', 'select').selectOption('ATM_OFFSET');
    const legs = async () => { const b = await body(); return [b.match(/\bCE: (NIFTY\S+)/)?.[1], b.match(/\bPE: (NIFTY\S+)/)?.[1]]; }; const wrong = {};
    for (const m of ['ATM', ...[1, 2, 3, 4, 5].flatMap((n) => [`ITM${n}`, `OTM${n}`])]) { await S.field(page, 'Step', 'select').selectOption(m); const d = m === 'ATM' ? 0 : (m[0] === 'I' ? -50 : 50) * +m[3]; const want = [`${E1}${25800 + d}CE`, `${E1}${25800 - d}PE`]; if (!(await t.wait(async () => (await legs()).join() === want.join(), 6000, 150))) wrong[m] = { got: await legs(), want }; }
    await c2().waitFor({ timeout: 10_000 }); await S.sleep(1500);
    const rows = await c2().locator('tbody tr').evaluateAll((a) => a.map((r) => { const b = [...r.querySelectorAll('button')].map((x) => x.title); const c = [...r.querySelectorAll('td')].map((x) => x.innerText.replace(/[₹,]/g, '')); return { ce: b.find((x) => /\(CE\)$/.test(x))?.split(' ')[1], pe: b.find((x) => /\(PE\)$/.test(x))?.split(' ')[1], ceLtp: parseFloat(c[2]), peLtp: parseFloat(c[6]) }; }));
    const now = t.now(); const bad = []; let n = 0; for (const r of rows) for (const [k, v] of [[r.ce, r.ceLtp], [r.pe, r.peLtp]]) { if (!k) continue; const q = t.sent(k).filter((x) => x.at > now - 4000).map((x) => x.p); if (!q.length) continue; n += 1; if (!q.includes(v)) bad.push([k, v, q.at(-1)]); }
    await btn('Hide Chain').click(); await S.sleep(400); const hidden = await c2().count(); await btn('Show Chain').click(); await S.sleep(800); const again = await c2().count();
    t.check('Z-chain', 'Algo 2 form: ATM / ITM1-5 / OTM1-5, option chain prices, Hide Chain, Show Chain', 'right strikes; ladder prices = prices sent; table goes away and comes back', { wrong, strikes: rows.length, pricesCompared: n, different: bad.slice(0, 3), hidden: hidden === 0, shownAgain: again === 1 }, !Object.keys(wrong).length && n > 6 && !bad.length && hidden === 0 && again === 1, await t.shot('algo2-chain'));
    const pick = async (title) => { await c2().locator(`button[title="${title}"]`).click(); await S.sleep(900); return { mode: await S.field(page, 'Strike Mode', 'select').inputValue(), type: await S.field(page, 'Option Type', 'select').inputValue(), strike: await S.field(page, 'Strike Price', 'input').inputValue() }; };
    const g = { ce: await pick(`Select ${E1}25900CE (CE)`), pe: await pick(`Select ${E1}25650PE (PE)`), both: await pick('Select BOTH CE + PE at strike 25700') };
    t.check('Z-pick', 'Pick buttons CE, PE and the strike (both)', 'form set to 25900 CE; 25650 PE; 25700 BOTH', g, JSON.stringify(Object.values(g).map((x) => [x.mode, x.type, x.strike])) === JSON.stringify([['EXACT_STRIKE', 'CE', '25900'], ['EXACT_STRIKE', 'PE', '25650'], ['EXACT_STRIKE', 'BOTH', '25700']]), await t.shot('algo2-pick'));
    await S.field(page, 'Strike Mode', 'select').selectOption('DELTA'); await S.field(page, 'Target Delta', 'input').fill('0.3'); const w = ['CE', 'PE'].map((ty) => contracts('NIFTY', '05JAN2027').filter((i) => i.symbol.endsWith(ty)).map((i) => [i.symbol, Math.abs(R.bsDelta(25800, i.strike, i.expiry, ty, 0.1, t.now()))]).sort((a, b) => Math.abs(a[1] - 0.3) - Math.abs(b[1] - 0.3))[0][0]);
    const ok = await t.wait(async () => (await legs()).join() === w.join(), 6000, 200); t.check('Z-delta', 'Algo 2 By Delta 0.30', w.join(' and '), (await legs()).join(' and '), !!ok, await t.shot('algo2-delta'));
    await S.field(page, 'Strike Mode', 'select').selectOption('EXACT_STRIKE'); await S.field(page, 'Strike Price', 'input').fill('25700');
});
const r2 = { start: '10:01', stop: '11:00', square: '11:05', max: 9, delaySec: 0 };
await part('algo2 save', async () => {
    const m = await U.algo2Rule(page, { ...r2, stopPts: false, c2c: false }, { edit: true, save: 'Save Rule' }); const r = (await rules2()).at(-1); await U.master(page, 'HA Hold', true); await S.sleep(1200); const r1 = (await rules2()).at(-1);
    t.check('Z-save', 'Algo 2 Save Rule on a new rule, then HA Hold ON', 'stored switched OFF, and it stays OFF', { message: m, enabled: r.enabled, enabledAfterMasterOn: r1.enabled }, m.startsWith('OK') && !r.enabled && !r1.enabled, await t.shot('algo2-save'));
    if (r1.enabled) { await sw('25700').click(); await S.sleep(1200); } const n0 = (await log2(BC)).length; await green(BC, BP); await S.sleep(3000); const off = (await log2(BC)).length - n0;
    t.check('Z-rule-off', 'Algo 2 rule OFF on its card, HA Hold ON, green candles', 'no trade', { ruleOn: (await rules2()).at(-1).enabled, trades: off }, off === 0 && !(await rules2()).at(-1).enabled, await t.shot('algo2-rule-off'));
    await sw('25700').click(); await S.sleep(1200); await P(BC, last[BC] + 0.5); await P(BP, last[BP] + 0.5); const on = await t.wait(async () => (await open2(BC)) && (await open2(BP)), 5000);
    t.check('Z-card-on', 'Algo 2 card switched ON, candles still green', 'CE and PE bought without a restart', { ruleOn: (await rules2()).at(-1).enabled, CE: !!(await open2(BC)), PE: !!(await open2(BP)) }, !!on && (await rules2()).at(-1).enabled, await t.shot('algo2-on'));
});
await part('algo2 views', async () => {
    await page.locator('button.text-left', { hasText: '25700' }).first().click(); await S.sleep(800); const got = {}; const n = () => page.locator('.tv-lightweight-charts:visible').count();
    for (const v of ['CE & PE Side-by-Side', 'CALL (CE) + Original', 'PUT (PE) + Original']) { await btn(v).click(); await S.sleep(3000); const b = await body(); got[v] = { charts: await n(), CE: b.includes('CALL (CE)'), text: (b.match(/Original Chart[^\n]*/) || [''])[0].slice(0, 60) }; await t.shot(`algo2-view-${v.slice(0, 3).trim()}`); }
    // The left chart always shows Heikin-Ashi, so only the number of HA lines tells what the original chart shows.
    const haLines = async () => ((await body()).match(/\d\d:\d\d:\d\d HA /g) || []).length;
    await btn('Raw HA').first().click(); await S.sleep(900); const ha = await haLines(); const f = await t.shot('algo2-raw-ha'); await btn('Candles').first().click(); await S.sleep(600); const c = await haLines();
    t.check('Z-views', 'Algo 2 Chart View buttons, Raw HA / Candles', '2 charts in each view; Raw HA turns the original chart to Heikin-Ashi and Candles back', { views: got, haLinesWithRawHA: ha, haLinesAfterCandles: c }, Object.values(got).every((x) => x.charts === 2) && ha === 2 && c === 1, f);
});
await part('algo2 exits', async () => {
    const row = page.locator('tr', { hasText: BC }).filter({ has: page.getByRole('button', { name: 'Exit', exact: true }) }); await row.getByRole('button', { name: 'Exit', exact: true }).click(); await S.sleep(2000); const a = { CE: !!(await open2(BC)), PE: !!(await open2(BP)), heldCE: await held(BC), reason: (await log2(BC)).at(-1)?.exitReason };
    t.check('Z-exit-one', 'Exit button of one Algo 2 trade', 'only that trade closes', a, !a.CE && a.PE && a.heldCE === 0, await t.shot('algo2-exit-one'));
    // rule OFF with the PE trade open: are its exits still followed? (C2C at cost)
    t.log('c2c', await U.algo2Rule(page, { c2c: [0, 0] }, { edit: true })); await S.sleep(500); await sw('25700').click(); await S.sleep(1200); const cost = (await open2(BP))?.initialPoint; await P(BP, cost + 3); await S.sleep(1200); await P(BP, cost - 0.05); await S.sleep(2500);
    t.check('Z-off-open', 'Algo 2 rule switched OFF with a trade open, then its C2C exit comes', 'the exit is still followed', { cost, stillOpen: !!(await open2(BP)), last: (await log2(BP)).slice(-1).map((r) => [r.side, r.exitReason, r.fillPrice]) }, !(await open2(BP)), await t.shot('algo2-off-open'));
    // direct contract: Enter Now, a second press, then delete the rule with the trade open
    t.log('H1', await U.algo2Rule(page, { ...r2, symbol: H1, stopPts: 5 })); await btn('▶ Enter Now (Manual Start)').click(); await S.sleep(2500); const m1 = await msg(); const q1 = await held(H1); await btn('▶ Enter Now (Manual Start)').click(); await S.sleep(2500); const m2 = await msg(); const q2 = await held(H1);
    t.check('Z-enter-now', '▶ Enter Now, pressed twice', 'buys once; the second press buys nothing', { first: m1, held: q1, second: m2, heldAfterSecond: q2 }, q1 === 65 && q2 === 65, await t.shot('algo2-enter-now'));
    await P(H1, (last[H1] || 100) - 8); await S.sleep(1500); // its Initial Stop closes it
    // both-leg manual entry buttons; the rule is OFF since the step before, and a red candle keeps it from buying by itself when it is ON again
    for (const k of [BC, BP]) await P(k, last[k] - 2); await t.second(2); for (const k of [BC, BP]) await P(k, last[k]); await sw('25700').click(); await S.sleep(1200); t.log('rule on again', (await rules2()).map((r) => r.enabled), 'held', await held(BC), await held(BP));
    await page.locator('button.text-left', { hasText: '25700' }).first().click(); await S.sleep(600); await btn('▶ Enter CE Now').click(); await S.sleep(2500); const h1 = [await held(BC), await held(BP)]; await btn('▶ Enter PE Now').click(); await S.sleep(2500); const h2 = [await held(BC), await held(BP)];
    t.check('Z-enter-legs', '▶ Enter CE Now, then ▶ Enter PE Now', 'CE bought, then PE', { afterCE: h1, afterPE: h2, message: await msg() }, h1.join() === '65,0' && h2.join() === '65,65', await t.shot('algo2-enter-legs'));
    // master OFF with trades open
    await U.master(page, 'HA Hold', false); const c = (await open2(BC))?.initialPoint; await P(BC, c + 3); await S.sleep(1200); await P(BC, c - 0.05); await S.sleep(2500);
    t.check('Z-master-off-open', 'HA Hold switched OFF with a trade open, then its C2C exit comes', 'the exit is still followed', { stillOpen: !!(await open2(BC)), last: (await log2(BC)).slice(-1).map((r) => [r.side, r.exitReason]) }, !(await open2(BC)), await t.shot('algo2-master-off'));
});
await part('algo2 lots', async () => {
    await S.go(page, 'ha-hold'); t.log('H3', await U.algo2Rule(page, { ...r2, option: undefined, symbol: H3, lots: 2, sameCandle: true, delaySec: 0, max: 3, c2c: [0, 0] })); await U.master(page, 'HA Hold', true);
    await t.second(3); await P(H3, 100.5); await t.wait(() => open2(H3), 4000); const q1 = await held(H3); await P(H3, 103); await S.sleep(1200); await P(H3, 100.5); await t.wait(async () => (await log2(H3)).some((r) => r.side === 'SELL'), 4000); await S.sleep(500); await P(H3, 101.5); await S.sleep(2500);
    const rows = (await log2(H3)).map((r) => [r.side, t.ist(r.fillAt), r.fillPrice, r.quantity, r.exitReason || '']); const buys = rows.filter((r) => r[0] === 'BUY');
    t.check('Z-lots-same-candle', 'Algo 2 Lots 2 and "Allow same-candle re-entry" ticked', '130 units; after the exit it buys again in the same green candle', { held: q1, trades: rows }, q1 === 130 && buys.length >= 2 && buys[0][1].slice(0, 5) === buys[1][1].slice(0, 5) && buys.every((r) => r[3] === 130), await t.shot('algo2-lots'));
});
await part('delete algo2', async () => {
    await S.go(page, 'ha-hold'); t.log('H2', await U.algo2Rule(page, { ...r2, option: undefined, symbol: H2, stopPts: 5 })); await U.master(page, 'HA Hold', true); await green(H2); const e = await t.wait(() => open2(H2), 5000);
    const x = () => card(H2).getByRole('button', { name: '✕' }).click(), there = async () => (await rules2()).some((r) => r.tradingsymbol === H2); let d = page.dialogs.length;
    await x(); await S.sleep(1800); const answer = await msg(), left = await there(), asked = page.dialogs.length > d, f = await t.shot('algo2-delete-open'); await P(H2, last[H2] - 8); await S.sleep(2500); const l = (await log2(H2)).at(-1), h = await held(H2);
    t.check('Z-delete-open', '✕ on an Algo 2 rule with a trade open (Initial Stop 5), then the price falls 8 points', 'refused with a message, or asks first; the open trade keeps its stop', { bought: e?.quantity, asked, message: answer, ruleStillThere: left, heldAfterFall: h, last: [l?.side, l?.exitReason, l?.fillPrice] }, !!e && (asked || (left && /Close the trade first/i.test(answer))) && h === 0 && l?.exitReason === 'INITIAL_STOP', f);
    d = page.dialogs.length; await x(); await S.sleep(1500); t.check('Z-delete', '✕ on an Algo 2 rule without a trade', 'asks first, as Algo 1 does; rule gone', { asked: page.dialogs.length > d, ruleGone: !(await there()) }, page.dialogs.length > d && !(await there()), await t.shot('algo2-delete'));
});
await part('empty symbol list', async () => { // last, because it can empty the app's list
    await S.go(page, 'automation'); await S.admin(s, 'master', { mode: 'empty' }); await btn('↻ Sync IPOs & Symbols').click(); await S.sleep(4000); const m = await msg(); const r = JSON.stringify(await t.get('/api/instruments/search?q=NIFTY05JAN2725500CE').catch(() => '')); await S.admin(s, 'master', { mode: 'full' });
    t.check('Y-sync-empty', '↻ Sync when the broker sends an empty list', 'the good list is kept and an error is shown', { message: m, contractStillFound: r.includes('NIFTY05JAN2725500CE') }, r.includes('NIFTY05JAN2725500CE'), await t.shot('sync-empty'));
});
await t.finish();
