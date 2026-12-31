// The Algo 1 form in the browser: every "Enter on / Exit on / When / Timeframe" choice is stored as chosen, and a 5-minute rule trades on the live tick.
//   sh e2e/setup.sh a1ui 4921 4922 && node e2e/algo1form.mjs   (~1.5 min)
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const E2 = 'NIFTY12JAN27', K = [25000, 25100, 25200, 25300, 25400];
const t = await boot({ name: process.env.RUN || 'a1ui', api: 4921, web: 4922, fake: 4923, start: '10:04:10', title: 'algo1form',
    beforeBackend: async (x) => { await x.price('Nifty 50', 25800); for (const k of K) await x.price(`${E2}${k}CE`, 100); } });
const { page } = t;
let bad = 1;
try {
    await t.balance(1_000_000); await S.go(page, 'automation');
    const w = { start: '10:00', stop: '11:00', square: '11:05', max: 9 };
    const cases = [
        ['F1', { timeframe: 'FIVE_MINUTE', entry: { mode: 'CANDLE_GREEN_TICK' }, exit: { mode: 'CANDLE_RED_TICK_START' } }],
        ['F2', { timeframe: 'THREE_MINUTE', entry: { mode: 'CONFIRM', priority: 'INDICATOR', timing: 'TICK' }, exit: { mode: 'CONFIRM', priority: 'INDICATOR', timing: 'CLOSE' }, confirm: 'supertrend' }],
        ['F3', { timeframe: 'FIFTEEN_MINUTE', entry: { mode: 'CONFIRM', priority: 'GRAPH', timing: 'CLOSE' }, exit: { mode: 'CONFIRM', priority: 'GRAPH', timing: 'TICK' }, confirm: 'psar' }],
        ['F4', { timeframe: 'ONE_MINUTE', entry: { mode: 'NOWICK_GREEN_TICK', timing: 'CLOSE' }, exit: { mode: 'NONE' } }],
        ['F5', { timeframe: 'ONE_HOUR', entry: { mode: 'CANDLE_GREEN_CLOSE' }, exit: { mode: 'CANDLE_RED_CLOSE' } }]
    ];
    const M = { CONFIRM: 'INDICATOR_CANDLE_CONFIRM', NONE: 'RISK_ONLY' };
    for (const [i, [id, r]] of cases.entries()) {
        let pic;
        const msg = await U.algo1Rule(page, { ...w, ...r, option: { type: 'CE', expiry: '12JAN2027', mode: 'EXACT_STRIKE', strike: K[i] } }, { before: async () => { pic = await t.shot(`form-${id}`); } });
        const x = (await t.algo1()).rules.at(-1);
        const got = { timeframe: x.timeframe, entry: x.entryTrigger.mode, exit: x.exitTrigger.mode, entryWhen: x.entryTrigger.timing, exitWhen: x.exitTrigger.timing, entryPriority: x.entryTrigger.priority, exitPriority: x.exitTrigger.priority, confirm: x.confirmIndicator };
        const want = { timeframe: r.timeframe, entry: M[r.entry.mode] || r.entry.mode, exit: M[r.exit.mode] || r.exit.mode,
            ...(r.entry.timing && { entryWhen: r.entry.timing }), ...(r.exit.timing && { exitWhen: r.exit.timing }), ...(r.confirm && { confirm: r.confirm, entryPriority: r.entry.priority, exitPriority: r.exit.priority }) };
        t.check(id, 'form choices are stored', JSON.stringify(want), { msg, ...got }, msg.startsWith('OK') && Object.entries(want).every(([k, v]) => got[k] === v), pic);
    }
    // F7: a rule saved with the earlier separate condition and a filter opens with the one signal, and saving leaves no hidden filter
    const old = { ...(await t.algo1()).rules.at(-1), id: 'old-rule', enabled: false, entryFilters: [{ indicator: 'ema', enabled: true }] };
    old.entryTrigger = { ...old.entryTrigger, mode: 'INDICATOR', timing: 'TICK', indicatorCondition: 'PSAR_BUY' };
    old.exitTrigger = { ...old.exitTrigger, mode: 'INDICATOR', timing: 'CLOSE', indicatorCondition: 'PSAR_SELL' };
    await S.api({ api: 4921, web: 4922 }, page, '/api/algo/rules', old);
    const stored = async () => (await t.algo1()).rules.find((x) => x.id === 'old-rule');
    const before = await stored();
    await page.reload(); await S.sleep(3000); await S.go(page, 'automation');
    await page.locator('button.min-w-0.flex-1.text-left').nth((await t.algo1()).rules.findIndex((x) => x.id === 'old-rule')).click();
    const pic7 = await t.shot('form-F7');
    const msg7 = await U.press(page, 'Save Rule', 'Saved:'), after = await stored();
    t.check('F7', 'a rule with the earlier condition and filter, opened and saved', 'Parabolic SAR decides, no filter left', { msg7, before: [before?.entryTrigger.mode, before?.entryFilters.length], after: [after?.entryTrigger, after?.exitTrigger, after?.confirmIndicator, after?.entryFilters] },
        msg7.startsWith('OK') && before.entryTrigger.mode === 'INDICATOR' && before.entryFilters.length === 1 && after.entryFilters.length === 0 && after.confirmIndicator === 'psar'
        && [after.entryTrigger, after.exitTrigger].every((x) => x.mode === 'INDICATOR_CANDLE_CONFIRM' && x.priority === 'INDICATOR') && after.entryTrigger.timing === 'TICK' && after.exitTrigger.timing === 'CLOSE', pic7);
    // F1 trades in the 10:05 candle: buy on green, sell on red, buy again in the same candle
    await U.master(page, 'Automation', true);
    const resume = page.getByRole('button', { name: 'Resume Algo 1 Entries' }); // the copied data can hold a pause
    if (await resume.count()) { await resume.click(); await resume.waitFor({ state: 'detached', timeout: 10_000 }); }
    await t.until(t.at('10:05:06'));
    const sym = `${E2}${K[0]}CE`, line = () => t.timelines().filter((x) => x.symbol === sym);
    const open = async () => (await t.get('/api/account/snapshot')).positions.data.filter((p) => p.tradingsymbol === sym).reduce((a, p) => a + Number(p.netqty), 0);
    const steps = [];
    for (const [price, held] of [[101, true], [99, false], [101, true]]) {
        const sent = await t.price(sym, price);
        const ok = await t.wait(async () => ((await open()) > 0) === held, 8000, 20);
        steps.push({ price, held: ok ? held : 'no change', seenAfterMs: Math.round(t.now() - sent) });
        await S.sleep(1500);
    }
    await S.sleep(1000);
    t.check('F6', '5-minute rule: buy, sell and buy again in one candle', 'three changes, each at once', { steps, at: t.ist(), log: line().length }, steps.every((x) => x.held !== 'no change'), await t.shot('trade-F1'));
    bad = t.results.filter((x) => x.status !== 'PASS').length;
} catch (e) { t.log('EXCEPTION', e.stack); await t.shot('exception'); }
await Promise.all(t.pictures);
console.log(`${bad} bad of ${t.results.length}`);
await t.browser.close(); t.webServer?.close?.(); t.be.kill(); t.fake.kill();
process.exit(bad ? 1 : 0);
