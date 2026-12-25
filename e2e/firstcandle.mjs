// Run after a3.mjs, before its copy is reset: compares every live 1-minute candle the app kept with the ticks that were sent.
// Writes the check A3-first-candle into the evidence folder.   node firstcandle.mjs [copy] [evidence folder]
import fs from 'node:fs';
import { toBars } from './cases.mjs';

const [copy = 'func', ev = 'a3-run2'] = process.argv.slice(2);
const R = 'C:/Users/pp/p001-e2e-run', cache = `${R}/${copy}/app/backend/.cache/candles`, logs = `${R}/evidence/${ev}/logs`;
const cases = JSON.parse(fs.readFileSync(`${R}/a3/cases.json`, 'utf8'));
const { cases: used } = JSON.parse(fs.readFileSync(`${logs}/a3.json`, 'utf8'));
const hm = (t) => new Date(t * 1000 + 19_800_000).toISOString().slice(11, 16);
const wrong = [], volumeOnly = []; let compared = 0, contracts = 0; const laterWrong = [];
for (const c of used) {
    const f = `${cache}/${c.symbol}-ONE_MINUTE.json`; if (!fs.existsSync(f)) continue;
    const truth = new Map(cases.find((x) => x.rule.id === c.rule.id).segments.flatMap(toBars).map((b) => [b.t / 1000, b]));
    const saved = JSON.parse(fs.readFileSync(f, 'utf8')); const list = (Array.isArray(saved) ? saved : saved.candles || []).filter((x) => truth.has(x.time));
    if (!list.length) continue;
    contracts += 1; const first = Math.min(...list.map((x) => x.time));
    for (const x of list) {
        const b = truth.get(x.time); compared += 1;
        const price = ['open', 'high', 'low', 'close'].some((k) => Math.abs(x[k] - b[k[0]]) > 0.011), volume = Math.abs((x.volume || 0) - b.v) > 1;
        const row = { contract: c.symbol, minute: hm(x.time), app: [x.open, x.high, x.low, x.close], sent: [b.o, b.h, b.l, b.c] };
        if (price && x.time === first) wrong.push(row); else if (price) laterWrong.push(row); else if (volume) volumeOnly.push(row);
    }
}
fs.writeFileSync(`${logs}/a3-first-candle.json`, JSON.stringify({ compared, contracts, wrong, laterWrong, volumeOnly }, null, 1));
const result = {
    id: 'A3-first-candle', test: 'Candles the app built from ticks, compared with the ticks that were sent (every contract of the 72 rules)',
    expected: 'every candle equal, also the first one after the app started to receive the contract',
    actual: { candlesCompared: compared, contracts, wrongFirstCandle: wrong.length, otherWrongCandles: laterWrong.length, onlyVolumeWrong: volumeOnly.length, example: wrong[0] },
    status: wrong.length || laterWrong.length ? 'FAIL' : 'PASS', proof: 'a3-first-candle.json'
};
fs.writeFileSync(`${logs}/a3-first-candle-results.json`, JSON.stringify([result], null, 1));
console.log(JSON.stringify(result));
