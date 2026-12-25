// The app warns "Server clock differs from exchange/IST time ...; run NTP sync". In these tests the ticks and the backend use the same clock
// of the same computer, so every such warning is false. This counts them in the saved logs of all runs. No app is started.
//   node clockalarm.mjs [evidence2]   (writes <folder>/clock/logs/clock-results.json)
import fs from 'node:fs';
const E = `C:/Users/pp/p001-e2e-run/${process.argv[2] || 'evidence'}`, OUT = `${E}/clock/logs`; fs.mkdirSync(OUT, { recursive: true });
const runs = {}, lines = []; let worst = 0;
for (const run of fs.readdirSync(E)) for (const f of [`${E}/${run}/logs/backend.log`, `${E}/${run}/backend.log`]) {
    if (!fs.existsSync(f)) continue;
    const seen = new Map(); // one warning is written several times: count it once, by its time
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/differs from exchange\/IST time by (-?\d+(?:\.\d+)?)ms[^\n]*\n(?:[^\n]*\n){0,3}?\s*istNow: '([^']+)'/g)) seen.set(m[2], Number(m[1]));
    if (!seen.size) continue;
    runs[run] = seen.size; for (const [at, ms] of seen) { worst = Math.max(worst, Math.abs(ms)); lines.push(`${run} ${at} "Server clock differs from exchange/IST time by ${ms}ms; run NTP sync"`); }
}
const n = lines.length;
fs.writeFileSync(`${OUT}/clock.out`, `${lines.join('\n')}\n`);
fs.writeFileSync(`${OUT}/clock-results.json`, JSON.stringify([{ id: 'X-clock-alarm', test: 'Warning "Server clock differs from exchange time, run NTP sync"', expected: 'never: the ticks and the backend use the same clock in these tests', actual: { falseWarnings: n, inRuns: runs, largestDifferenceShownMs: worst }, status: n ? 'FAIL' : 'PASS', proof: 'clock-results.json' }], null, 1));
console.log(`${n} false clock warnings in ${Object.keys(runs).length} runs; largest ${worst} ms`);
