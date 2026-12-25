// Values typed into a form and not saved yet: are they still there after another button of the same screen is pressed?
// And: the backend answers slowly (3 s) while the user already types the next rule. No order is placed here (rules start at 14:00).
//   node formrace.mjs   (~2 min)
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const t = await boot({ name: process.env.RUN || 'func4', api: 18084, web: 15177, fake: 19084, start: '10:00:05', title: 'formrace' });
const { page } = t;
const quiet = { start: '14:00', stop: '14:30', square: '15:00', entry: { mode: 'IMMEDIATE' }, exit: { mode: 'NONE' } };
const option = (strike) => ({ type: 'BOTH', expiry: '12JAN2027', mode: 'EXACT_STRIKE', strike });
const maxField = () => S.field(page, 'Max trades per day');
const strikeField = () => S.field(page, 'Strike Price', 'input');
const value = (f) => f.inputValue({ timeout: 2000 }).catch(() => 'field not on screen');
const message = async () => (await page.locator('p.text-emerald-300, p.text-rose-300').allInnerTexts()).join(' / ').slice(0, 160) || 'none';
const rules1 = async () => (await t.algo1()).rules.map((r) => ({ strike: r.strikeSelection?.strikePrice, on: r.enabled, max: r.maxEntriesPerDay }));
const toggleOf = (i) => page.locator('button[title^="Switch this rule"]').nth(i);
/** Lets every rule save of this page wait `ms` before the backend sees it. */
const slow = (ms) => page.route('**/api/algo/rules', async (r) => { if (r.request().method() === 'POST') await S.sleep(ms); await r.continue(); });
const warned = (m) => /not saved|unsaved|discard/i.test(m);

t.log('SAVE', await U.algo1Rule(page, { ...quiet, option: option(25000), max: 3 }));

// 1. type 7 into "Max trades per day", do not save, then switch the rule OFF in the list
await maxField().fill('7');
await toggleOf(0).click(); await S.sleep(2500);
let v = await value(maxField()), m = await message();
t.check('X-unsaved-toggle', 'Algo 1: type a new value, do not save, then press the ON/OFF button of the same rule', 'the typed value stays on the screen, or the app says that it was not saved',
    { typed: 7, onScreenNow: v, message: m, savedRules: await rules1() }, v === '7' || warned(m), await t.shot('unsaved-toggle'));

// 2. the same with the main switch
await U.master(page, 'Automation', true); await S.sleep(800);
await maxField().fill('8');
await U.master(page, 'Automation', false); await S.sleep(1500);
v = await value(maxField()); m = await message();
t.check('X-unsaved-master', 'Algo 1: type a new value, do not save, then press "Automation OFF"', 'the typed value stays on the screen, or the app says that it was not saved',
    { typed: 8, onScreenNow: v, message: m, savedRules: await rules1() }, v === '8' || warned(m), await t.shot('unsaved-master'));

// 3. the backend needs 3 s to answer the switch; the user starts the next rule meanwhile
const before = await rules1();
await slow(3000);
await toggleOf(0).click();
await page.getByRole('button', { name: '+ Add Symbol / Option Rule' }).click();
await page.getByRole('button', { name: 'Option Chain Strike (CE / PE)' }).click();
await S.field(page, 'Strike Selection Mode', 'select').selectOption('EXACT_STRIKE');
await strikeField().fill('25300');
const typed = await value(strikeField()); await t.shot('jump-typed');
await S.sleep(4500);
const after = await value(strikeField());
await page.unroute('**/api/algo/rules');
const saved = await U.press(page, 'Save & Enable Rule', 'Saved:'); await S.sleep(800);
const now = await rules1();
t.check('X-form-jump', 'Algo 1: the backend answers after 3 s; meanwhile the user presses "+ Add" and types the next rule', 'the new rule stays on the screen and "Save & Enable Rule" saves it',
    { typedStrike: typed, strikeAfterTheAnswer: after, pressedSave: saved.slice(0, 140), rulesBefore: before, rulesNow: now }, after === '25300' && now.some((r) => r.strike === 25300), await t.shot('jump-after'));

// 4. Algo 2: type a new value, do not save, press the main switch
await S.go(page, 'ha-hold');
t.log('SAVE', await U.algo2Rule(page, { start: '14:00', stop: '14:30', square: '15:00', option: option(25100), max: 3, delaySec: 0 }));
await U.master(page, 'HA Hold', true); await S.sleep(800);
const max2 = () => S.field(page, 'Max Trades / Day');
await max2().fill('9');
await U.master(page, 'HA Hold', false); await S.sleep(1500);
v = await value(max2()); m = await message();
t.check('X-unsaved-algo2', 'Algo 2: type a new value, do not save, then press "HA Hold OFF"', 'the typed value stays on the screen, or the app says that it was not saved',
    { typed: 9, onScreenNow: v, message: m, saved: (await t.algo2()).rules.map((r) => r.maxEntriesPerDay ?? r.maxTradesPerDay) }, v === '9' || warned(m), await t.shot('unsaved-algo2'));
await t.finish();
