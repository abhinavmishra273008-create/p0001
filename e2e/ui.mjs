// Fills the app's own forms in the browser, the way a user would.
import { field, sleep } from './stack.mjs';

const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const FILTER_LABEL = { supertrend: 'Supertrend', psar: 'Parabolic SAR', hma: 'Hull MA', tema: 'Triple EMA', ema: 'EMA', sma: 'SMA', rsi: 'RSI', macd: 'MACD', stochRsi: 'Stochastic RSI', obv: 'On Balance Volume', bb: 'Bollinger Bands', vwap: 'VWAP', ichimoku: 'Ichimoku Cloud', stoch: 'Stochastic', atr: 'ATR (volatility)', volume: 'Volume' };
const MODE = { CONFIRM: 'INDICATOR_CANDLE_CONFIRM', NONE: 'RISK_ONLY' };
export const filterBox = (page, key) => page.locator('label').filter({ hasText: new RegExp(`^\\s*${esc(FILTER_LABEL[key])}Buy / CE`) }).locator('input');

/** "Enter on" / "Exit on", the candle shape and "When", from a mode name of the backend. */
async function trigger(page, side, { mode, timing }) {
    const box = page.locator('div.space-y-2').filter({ has: page.getByRole('heading', { name: side === 'entry' ? 'Entry' : 'Exit', exact: true }) }).last();
    const m = MODE[mode] || mode, candle = /^(CANDLE|NOWICK)_/.test(m);
    await field(box, side === 'entry' ? 'Enter on' : 'Exit on', 'select').selectOption(candle ? 'CANDLE' : m);
    if (candle) await field(box, 'Candle', 'select').selectOption(m.startsWith('NOWICK') ? 'NOWICK' : 'NORMAL');
    if (!['IMMEDIATE', 'RISK_ONLY'].includes(m)) await field(box, 'When', 'select').selectOption(timing || (m.endsWith('_CLOSE') ? 'CLOSE' : 'TICK'));
}

/** Fill the Algo 1 form for a new rule (`edit`: keep the rule on screen) and press Save & Enable. Returns the app's message. */
export async function algo1Rule(page, r, { edit = false, save = 'Save & Enable Rule', before } = {}) {
    if (!edit) await page.getByRole('button', { name: '+ Add Symbol / Option Rule' }).click();
    if (r.symbol) {
        await page.getByRole('button', { name: 'Stocks / IPOs / Direct F&O' }).click();
        await field(page, 'Search Any NSE/BSE Stock', 'input').fill(r.symbol);
        await page.locator('div.absolute button', { hasText: r.symbol }).first().click();
    }
    if (r.option) {
        await page.getByRole('button', { name: 'Option Chain Strike (CE / PE)' }).click();
        await sleep(300);
        const o = r.option;
        if (o.type) await page.getByRole('button', { name: { BOTH: 'BOTH (CE+PE)', CE: 'CE (Call)', PE: 'PE (Put)' }[o.type] }).click();
        if (o.expiry) await field(page, 'Expiry Date', 'select').selectOption(o.expiry);
        if (o.mode) await field(page, 'Strike Selection Mode', 'select').selectOption(o.mode);
        if (o.moneyness) await field(page, 'ITM / ATM / OTM Step', 'select').selectOption(o.moneyness);
        if (o.strike) await field(page, 'Strike Price', 'input').fill(String(o.strike));
        if (o.delta) await page.locator('div').filter({ hasText: /^Target Delta/ }).locator('input').first().fill(String(o.delta));
        if (r.source) await field(page, 'Signal Candle Source', 'select').selectOption(r.source);
    }
    if (r.start) await field(page, 'Start Algo Time').fill(r.start);
    if (r.stop) await field(page, 'Stop New Entries').fill(r.stop);
    if (r.square) await field(page, 'Auto Square-Off').fill(r.square);
    if (r.lots) await field(page, 'Lots (1 lot', 'input').fill(String(r.lots));
    if (r.max != null) await field(page, 'Max trades per day').fill(String(r.max));
    if (r.timeframe) await field(page, 'Timeframe (entry', 'select').selectOption(r.timeframe);
    if (r.chart) {
        const [type, a, b] = r.chart.split(/[:/]/);
        await field(page, 'Chart / Candle Type', 'select').selectOption(type);
        if (type === 'renko') await field(page, 'Renko box size').fill(a);
        if (type === 'linebreak') await field(page, 'Lines to break').fill(a);
        if (type === 'pnf') { await field(page, 'P&F box size').fill(a); await page.locator('label').filter({ hasText: /^\s*Reversal \(boxes\)/ }).locator('input').last().fill(b); } // the chart above has a locked field with the same label
    }
    if (r.entry) {
        await trigger(page, 'entry', r.entry);
        if (r.entry.cond) await field(page, 'Entry Indicator Condition', 'select').selectOption(r.entry.cond);
    }
    if (r.exit) {
        await trigger(page, 'exit', r.exit);
        if (r.exit.cond) await field(page, 'Exit Indicator Condition', 'select').selectOption(r.exit.cond);
    }
    if (r.confirm) await field(page, 'Confirm indicator', 'select').selectOption(r.confirm);
    if (r.logic && r.exit?.mode === 'CONFIRM') await field(page, 'Exit when', 'select').selectOption(r.logic);
    const wick = page.locator('label').filter({ hasText: /^\s*Wick Tolerance/ }).locator('input');
    if (r.entry?.wick != null) await wick.nth(0).fill(String(r.entry.wick));
    if (r.exit?.wick != null) await wick.last().fill(String(r.exit.wick));
    if (r.buffer != null) await field(page, 'Anti-Whipsaw Buffer').fill(String(r.buffer));
    if (r.filterBar) await field(page, 'Filters read', 'select').selectOption(r.filterBar);
    for (const f of r.filters || []) await filterBox(page, f).check();
    await before?.();
    return press(page, save, 'Saved:');
}

/** Click a save button and return the message the app shows ('OK: ...' or 'ERROR: ...'). */
export async function press(page, name, okText) {
    await page.getByRole('button', { name, exact: true }).click();
    const ok = page.locator('p.text-emerald-300', { hasText: okText }).first();
    const bad = page.locator('p.text-rose-300').first();
    for (let i = 0; i < 100; i += 1) {
        if (await bad.isVisible().catch(() => false)) return `ERROR: ${await bad.innerText()}`;
        if (await ok.isVisible().catch(() => false)) return `OK: ${await ok.innerText()}`;
        await sleep(100);
    }
    return 'NO MESSAGE';
}

/** Order ticket of the Live Terminal, with the confirm window. Returns the message of the app. */
export async function ticket(page, { side = 'BUY', sym }) {
    await page.getByRole('button', { name: side, exact: true }).first().click();
    await page.getByPlaceholder('Search any stock, IPO, or F&O...').fill(sym); await sleep(900);
    const sug = page.locator('div.z-30 button', { hasText: sym }).first(); if (await sug.count()) await sug.click(); await sleep(900);
    await page.locator('form button[type=submit]', { hasText: /PAPER|REAL/ }).click(); await sleep(300);
    await page.getByRole('button', { name: /^Confirm (BUY|SELL)$/ }).click(); await sleep(1200);
    return page.locator('div.mb-4.rounded-lg.p-3').first().innerText().catch(() => '');
}

/** Master switch of Algo 1 ('Automation') or Algo 2 ('HA Hold'). */
export async function master(page, name, on) {
    const b = page.getByRole('button', { name: new RegExp(`^${name} (ON|OFF)`) });
    if ((await b.innerText()).includes(' ON') !== on) await b.click();
    await page.getByRole('button', { name: new RegExp(`^${name} ${on ? 'ON' : 'OFF'}`) }).waitFor({ timeout: 10_000 });
}

/** Fill the Algo 2 form and press Save & Enable (or another button). */
let c2cChosen = false;
export async function algo2Rule(page, r, { edit = false, save = 'Save & Enable', before } = {}) {
    if (!edit) await page.getByRole('button', { name: '+ New HA Hold Rule' }).click();
    if (r.symbol) {
        await page.getByPlaceholder('Search symbol e.g. SBIN-EQ').fill(r.symbol);
        await page.locator('div.absolute button', { hasText: r.symbol }).first().click();
    }
    if (r.option) {
        await page.getByRole('button', { name: 'Option Strike (CE / PE / BOTH)' }).click();
        await sleep(300);
        const o = r.option;
        if (o.type) await field(page, 'Option Type', 'select').selectOption(o.type);
        if (o.expiry) await field(page, 'Expiry', 'select').selectOption(o.expiry);
        if (o.mode) await field(page, 'Strike Mode', 'select').selectOption(o.mode);
        if (o.moneyness) await field(page, 'Step', 'select').selectOption(o.moneyness);
        if (o.strike) await field(page, 'Strike Price', 'input').fill(String(o.strike));
    }
    if (r.start) await field(page, 'Start Time (IST)').fill(r.start);
    if (r.stop) await field(page, 'Stop New Entries (IST)').fill(r.stop);
    if (r.square) await page.locator('label').filter({ hasText: /^\s*Square-Off Time/ }).locator('input[type=time]').fill(r.square);
    if (r.squareOn != null) await page.locator('label').filter({ hasText: /^\s*Square off open trades/ }).locator('input').setChecked(r.squareOn);
    if (r.mode) await field(page, 'Entry Mode', 'select').selectOption(r.mode);
    if (r.lots) await field(page, 'Lots').fill(String(r.lots));
    // a new rule needs a chosen stop now (null: choose none); scripts that name none mean "no stop".
    // C2C is one setting for all rules: off, unless this script has set it
    if (r.stopPts === undefined && !edit) r = { ...r, stopPts: false };
    if (r.c2c !== undefined) c2cChosen = true;
    if (!c2cChosen && !edit) r = { ...r, c2c: false };
    if (r.stopPts != null) {
        await field(page, 'Initial Stop', 'select').selectOption(r.stopPts === false ? 'NONE' : 'STOP');
        if (r.stopPts !== false) await page.getByPlaceholder('Buffer pts').fill(String(r.stopPts));
    }
    if (r.target != null) await field(page, 'Profit Target').fill(String(r.target));
    if (r.max != null) await field(page, 'Max Trades / Day').fill(String(r.max));
    if (r.delaySec != null) await field(page, 'Re-entry Delay (s)').fill(String(r.delaySec));
    if (r.c2c != null) await field(page, 'C2C (Cost-to-Cost)').setChecked(r.c2c !== false);
    if (r.c2c) { const box = page.locator('div.space-y-1').filter({ hasText: 'C2C (Cost-to-Cost)' }).last().locator('input[type=number]'); await box.nth(0).fill(String(r.c2c[0])); await box.nth(1).fill(String(r.c2c[1])); }
    if (r.universal) {
        await page.getByRole('button', { name: r.universal[0], exact: true }).click();
        await page.locator('input[title^="All Algo 2 trades today"]').fill(String(r.universal[1]));
    }
    if (r.sameCandle != null) await field(page, 'Allow same-candle re-entry').setChecked(r.sameCandle);
    await before?.();
    return press(page, save, 'Algo 2 rule saved');
}

// Indicator settings form: label -> value, per indicator.
export const SETTING_FIELDS = {
    sma: (v) => [['Fast period', v.p1], ['Slow period', v.p2], ['Use slow line', v.two]], ema: (v) => [['Fast period', v.p1], ['Slow period', v.p2], ['Use slow line', v.two]],
    supertrend: (v) => [['ATR period', v.n], ['Multiplier', v.m]], rsi: (v) => [['Length', v.n], ['Overbought', v.ob], ['Oversold', v.os]],
    macd: (v) => [['Fast length', v.f], ['Slow length', v.s], ['Signal length', v.g]], hma: (v) => [['Length', v.n]], tema: (v) => [['Length', v.n]], obv: (v) => [['Signal EMA length', v.n]],
    stochRsi: (v) => [['K smoothing', v.k], ['D smoothing', v.d], ['RSI length', v.r], ['Stochastic length', v.s], ['Overbought', v.ob], ['Oversold', v.os]],
    psar: (v) => [['Start', v.s], ['Increment', v.i], ['Maximum', v.m]], bb: (v) => [['Length', v.n], ['Std deviation', v.m]],
    ichimoku: (v) => [['Conversion', v.t], ['Base', v.k], ['Leading Span B', v.b], ['Displacement', v.d]],
    stoch: (v) => [['%K length', v.k], ['%D smoothing', v.d], ['Overbought', v.ob], ['Oversold', v.os]], atr: (v) => [['Length', v.n], ['Minimum ATR', v.min]], volume: (v) => [['Average length', v.n]]
};
/** Open a saved Algo 1 rule by clicking its card. */
export const openRule = (page, symbol) => page.locator('button.text-left', { hasText: symbol }).first().click();
/** Type indicator settings for the rule on screen and press "Save settings". */
export async function indicatorSettings(page, ind, values) {
    const box = page.locator('div.space-y-3').filter({ has: page.getByRole('heading', { name: 'Indicator Settings (used by the automation)' }) }).last();
    await box.getByRole('button', { name: 'Save settings' }).waitFor();
    for (const [label, v] of ind ? SETTING_FIELDS[ind](values) : []) {
        const f = field(box, label, 'input');
        if (typeof v === 'boolean') await f.setChecked(v); else await f.fill(String(v));
    }
    await box.getByRole('button', { name: 'Save settings' }).click();
    const msg = box.locator('p', { hasText: /Saved\.|not saved|failed|must|error/i }).last();
    await msg.waitFor({ timeout: 10_000 });
    return msg.innerText();
}

/** Risk panel (Algo Automation tab). Give only what should change: { sl: 5, ctc: [5, 0], pl: [500, 300], ue: { loss, profit, mode: '₹' | '%' }, csl: 2 }; false switches one off. */
export async function riskRules(page, r) {
    const panel = page.locator('div.space-y-3', { hasText: 'Risk Management (manual + automated trades)' }).last();
    const block = (title) => panel.locator('div.space-y-1\\.5').filter({ hasText: title });
    const set = async (title, v, numbers) => {
        if (v === undefined) return;
        await block(title).locator('input[type=checkbox]').setChecked(v !== false);
        if (v !== false) for (const [i, n] of numbers(v).entries()) if (n != null) await block(title).locator('input:not([type=checkbox])').nth(i).fill(String(n));
    };
    await set('Stop Loss (pts)', r.sl, (v) => [v]);
    await set('Cost-to-Cost (pts)', r.ctc, (v) => v);
    await set('Profit Lock (₹)', r.pl, (v) => v);
    if (r.ue?.mode) await block('Universal Exit').getByRole('button', { name: r.ue.mode, exact: true }).click();
    await set('Universal Exit', r.ue, (v) => [v.loss, v.profit]);
    await set('Max SL Hits', r.csl, (v) => [v]);
    await panel.getByRole('button', { name: 'Save & Apply Risk Rules' }).click();
    const msg = panel.locator('p', { hasText: /Risk rules saved|Saved, but|must|cannot|Failed|invalid|less than|greater/i }).first();
    await msg.waitFor({ timeout: 8000 }).catch(() => {});
    return (await msg.isVisible().catch(() => false)) ? msg.innerText() : 'NO MESSAGE';
}
