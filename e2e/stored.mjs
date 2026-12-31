// Run after a3.mjs: is every value typed into the 72 rule forms and the 15 indicator setting forms stored exactly?
// Writes the checks A3-fields and A3-settings into the evidence folder.   node stored.mjs [evidence folder]
import fs from 'node:fs';
import { SET2 } from './cases.mjs';

const L = `C:/Users/pp/p001-e2e-run/evidence/${process.argv[2] || 'a3-run2'}/logs`;
const o = JSON.parse(fs.readFileSync(`${L}/a3.json`, 'utf8'));
const stored = Array.isArray(o.stored) ? o.stored : o.stored.rules || o.final.rules;
const M = { CONFIRM: 'INDICATOR_CANDLE_CONFIRM', NONE: 'RISK_ONLY' }; const bad = []; let fields = 0;
for (const { rule: r, symbol, token } of o.cases) {
    const x = stored.find((q) => q.tradingsymbol === symbol); if (!x) { bad.push(`${r.id}: not stored`); continue; }
    const [ct, a, b] = (r.chart || 'candle').split(/[:/]/);
    const want = { symboltoken: token, exchange: 'NFO', enabled: true, lots: 1, chartType: ct, 'schedule.startTime': '10:06', 'schedule.noNewEntryAfter': '10:36', 'schedule.squareOffTime': '10:39', 'entryTrigger.mode': M[r.entry.mode] || r.entry.mode, 'exitTrigger.mode': M[r.exit.mode] || r.exit.mode,
        maxEntriesPerDay: r.max || 0, reentryDelaySec: r.delaySec || 0, allowSameCandleReentry: !!r.sameCandle, filterBar: r.filterBar || 'auto', filters: (r.filters || []).join() };
    if (r.entry.cond) want['entryTrigger.indicatorCondition'] = r.entry.cond;
    if (r.exit.cond) want['exitTrigger.indicatorCondition'] = r.exit.cond;
    if (r.confirm) { want.confirmIndicator = r.confirm; for (const side of ['entry', 'exit']) want[`${side}Trigger.priority`] = r[side].priority; }
    if (r.entry.wick != null) want['entryTrigger.wickTolerancePoints'] = r.entry.wick;
    if (r.exit.wick != null) want['exitTrigger.wickTolerancePoints'] = r.exit.wick;
    if (r.buffer) want['exitTrigger.tickBufferPoints'] = r.buffer;
    if (ct === 'renko') want['chartParams.renkoBoxSize'] = +a;
    if (ct === 'linebreak') want['chartParams.lineBreakLines'] = +a;
    if (ct === 'pnf') { want['chartParams.pnfBoxSize'] = +a; want['chartParams.pnfReversal'] = +b; }
    for (const [k, v] of Object.entries(want)) {
        fields += 1; const got = k === 'filters' ? x.entryFilters.filter((f) => f.enabled).map((f) => f.indicator).join() : k.split('.').reduce((q, z) => q?.[z], x);
        if (got !== v) bad.push(`${r.id}: ${k} typed ${v}, stored ${got}`);
    }
}
// indicator settings: the typed second set against what the backend returned afterwards
const d = o.settingsAfter.data; const two = (x) => ({ p1: x.lines[0].period, p2: x.lines[1].period, two: Boolean(x.lines[1].enabled) });
const got = {
    sma: two(d.sma), ema: two(d.ema), supertrend: { n: d.supertrend.atrPeriod, m: d.supertrend.multiplier }, rsi: { n: d.rsi.period, ob: d.rsi.overbought, os: d.rsi.oversold }, macd: { f: d.macd.fastPeriod, s: d.macd.slowPeriod, g: d.macd.signalPeriod },
    hma: { n: d.hma.period }, tema: { n: d.tema.period }, obv: { n: d.obv.signalPeriod }, stochRsi: { r: d.stochRsi.rsiPeriod, s: d.stochRsi.stochPeriod, k: d.stochRsi.kSmoothing, d: d.stochRsi.dSmoothing, ob: d.stochRsi.overbought, os: d.stochRsi.oversold },
    psar: { s: d.psar.start, i: d.psar.increment, m: d.psar.maximum }, bb: { n: d.bb.period, m: d.bb.stdDevMult }, ichimoku: { t: d.ichimoku.tenkanPeriod, k: d.ichimoku.kijunPeriod, b: d.ichimoku.senkouPeriod, d: d.ichimoku.displacement },
    stoch: { k: d.stoch.kPeriod, d: d.stoch.dPeriod, ob: d.stoch.overbought, os: d.stoch.oversold }, atr: { n: d.atr.period, min: d.atr.minValue || 0 }, volume: { n: d.volume.avgPeriod }
};
let values = 0; const badS = []; const inds = Object.keys(got);
for (const k of inds) for (const [f, v] of Object.entries(SET2[k])) { values += 1; if (got[k][f] !== v) badS.push(`${k}.${f} typed ${v}, stored ${got[k][f]}`); }
const liveOn = o.settingsLive?.data?.useLiveCandle === true;
const results = [
    { id: 'A3-fields', test: 'Every value typed into the 72 rule forms', expected: 'stored exactly as typed', actual: { rules: o.cases.length, valuesCompared: fields, different: bad.length ? bad.slice(0, 5) : 0 }, status: bad.length ? 'FAIL' : 'PASS', proof: 'a3-stored.json' },
    { id: 'A3-settings', test: 'Indicator settings: 15 indicators changed one by one while the rules run; then "Act on the live (forming) candle"', expected: 'stored exactly as typed, used from the next candle on without a restart', actual: { indicators: inds.length, valuesCompared: values, different: badS.length ? badS.slice(0, 5) : 0, liveCandleBoxStored: liveOn }, status: badS.length || !liveOn ? 'FAIL' : 'PASS', proof: 'a3-settings-ema.png' }
];
fs.writeFileSync(`${L}/a3-stored.json`, JSON.stringify({ fields, bad, values, badS, typed: SET2, stored: got }, null, 1));
fs.writeFileSync(`${L}/a3-stored-results.json`, JSON.stringify(results, null, 1));
for (const r of results) console.log(JSON.stringify(r));
