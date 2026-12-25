// Builds the Round 1 report from the saved evidence: report/ROUND1.md + report/proof/ (screenshots as JPEG, logs).
//   node report.mjs            (A3RUN=<folder>, OUT=<folder>, NOPICS=1: a quick look at unfinished results)
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CONTROLS } from './controls-map.mjs';
import * as T from './report-text.mjs';

const E = 'C:/Users/pp/p001-e2e-run/evidence';
const OUT = process.env.OUT || `${import.meta.dirname}/report`, PROOF = `${OUT}/proof`;
fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(PROOF, { recursive: true });
const cut = (x, n) => { const v = typeof x === 'string' ? x : JSON.stringify(x); return v.length > n ? `${v.slice(0, n)}…` : v; };
const cell = (x, n = 420) => cut(x ?? '', n).replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' · ').replace(/</g, '&lt;');

// ---------------------------------------------------------------- results: a later run of the same check replaces the earlier one
const RUNS = T.RUNS.filter((r) => fs.existsSync(`${E}/${r}`));
const results = new Map(), jpgs = new Map(), logs = new Set();
for (const run of RUNS) for (const dir of [`${E}/${run}`, `${E}/${run}/logs`]) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((x) => /-results\.json$/.test(x))) {
        const title = f.replace('-results.json', '');
        for (const r0 of JSON.parse(fs.readFileSync(`${dir}/${f}`, 'utf8'))) {
            const r = { ...r0, ...(T.OVERRIDE[`${run}/${r0.id}`] || {}) };
            if (T.SKIP.some(([d, id]) => d === run && (id === '*' || r.id === id))) continue;
            const shot = String(r.proof || '').split('/').at(-1);
            results.set(r.id, { ...r, run, dir, title, shot: /\.png$/.test(shot) && fs.existsSync(`${dir}/${shot}`) ? shot : null });
        }
    }
}
// the 72-rule run
const a3dir = `${E}/${T.A3RUN}`, a3 = JSON.parse(fs.readFileSync(`${a3dir}/logs/a3-check.json`, 'utf8'));
a3.out.forEach((x, i) => results.set(`A3:${x.rule}`, { id: `A3:${x.rule}`, test: x.rule, expected: `${x.expectedTrades} trades`, actual: `${x.appTrades} trades${x.right ? '' : `; ${x.wrong.slice(0, 2).join('; ')}`}`, status: x.right ? 'PASS' : 'FAIL', run: T.A3RUN, dir: `${a3dir}/logs`, title: 'a3', shot: `a3-${String(i + 1).padStart(2, '0')}.png`, a3: x }));

const find = (id) => (id.startsWith('A3:') ? [...results.values()].filter((r) => r.id.startsWith('A3:') && r.id.includes(id.slice(3))) : [...results.values()].filter((r) => r.id === id || r.id.startsWith(`${id} `)));
const proof = (r) => {
    const out = [];
    if (r.shot) { const name = `${r.run}-${r.shot.replace(/\.png$/, '.jpg')}`.replace(/[^\w.-]/g, '-'); jpgs.set(name, `${r.dir}/${r.shot}`); out.push(`[picture](proof/${name})`); }
    const log = [`${r.dir}/${r.title}.log`, `${r.dir}/../run.log`, `${r.dir}/${r.title}.out`, `${r.dir}/${r.title}.jsonl`].find((x) => fs.existsSync(x));
    if (log) { const name = `${r.run}-${r.title}.log`; if (!logs.has(name)) { logs.add(name); fs.copyFileSync(log, `${PROOF}/${name}`); } out.push(`[log](proof/${name})`); }
    const data = String(r.data || r.proof || '').split('/').at(-1); // measured values as a file
    if (/\.json$/.test(data) && fs.existsSync(`${r.dir}/${data}`)) { const name = `${r.run}-${data}`; if (!logs.has(name)) { logs.add(name); fs.copyFileSync(`${r.dir}/${data}`, `${PROOF}/${name}`); } out.push(`[data](proof/${name})`); }
    return out.join(' ');
};
const row = (r, name) => `| ${name || r.id} | ${cell(r.test, 200)} | ${cell(r.expected, 260)} | ${cell(r.actual)} | **${r.status}** | ${proof(r)} |`;
const HEAD = '| # | Test | Expected | Actual | Result | Proof |\n|---|---|---|---|---|---|';

for (const [from, to] of T.EXTRA_FILES) { if (!fs.existsSync(`${E}/${from}`)) console.log('missing file', from); else if (/\.png$/.test(from)) jpgs.set(to, `${E}/${from}`); else fs.copyFileSync(`${E}/${from}`, `${PROOF}/${to}`); }
const noPicture = [...results.values()].filter((r) => r.status === 'PASS' && !r.shot).map((r) => `${r.run}/${r.id}`); if (noPicture.length) console.log(noPicture.length, 'passed checks without a picture:', noPicture.join(', '));
const md = [];
md.push(T.INTRO(results, a3));
md.push('## 1. Your list, point by point', '', HEAD);
for (const [name, test, expected, actual, status, ids] of T.SPEC(results, a3)) {
    const rs = ids.flatMap(find); const pf = [...new Set(rs.map(proof).join(' ').match(/\[[^\]]+\]\([^)]+\)/g) || [])].slice(0, 6).join(' ');
    const more = T.EXTRA_PROOF[test];
    if (!rs.length && !more) console.log('no evidence for', name, ids.join());
    if (status === 'PASS' && !/\[picture\]/.test(`${pf} ${more}`)) console.log('PASS without a picture in section 1:', name, test);
    md.push(`| ${name} | ${cell(test, 400)} | ${cell(expected, 400)} | ${cell(actual, 900)} | **${status}** | ${[pf, more].filter(Boolean).join(' ')} |`);
}
md.push('', T.AFTER_SPEC(a3));
md.push('## 5. Failures by severity', '', 'HIGH: can lose money or place wrong trades in normal use. MEDIUM: differs from your list, or can hurt in special cases. LOW: texts and comfort.', '', T.FINDINGS_TEXT(results));
md.push('## 6. What only a live market can prove', '', T.LIVE_ONLY);
md.push('## 7. Every input, button and rule', '', 'A control is PASS only when every check that uses it passed. The checks are listed in section 8.', '', 'Five backend functions have no button on any screen, so they were not tested: charge rates, slippage limits, shadow mode, indicator presets and a new broker login.', '');
const rank = { FAIL: 3, 'NOT TESTED': 2, REPORT: 1, PASS: 0 }; const count = {};
for (const [board, rows] of CONTROLS) {
    md.push(`### ${board}`, '', '| Screen | Input, button or rule | Checks | Result |', '|---|---|---|---|');
    for (const [screen, name, ids] of rows) {
        const rs = ids.flatMap(find); const s = rs.length ? rs.reduce((a, r) => (rank[r.status] > rank[a] ? r.status : a), 'PASS') : 'NOT TESTED'; count[s] = (count[s] || 0) + 1;
        const failed = rs.filter((r) => r.status === 'FAIL').length;
        const list = ids.some((x) => x.startsWith('A3:')) ? `${rs.length} rules${failed ? `, ${failed} failed` : ''}` : [...new Set(rs.map((r) => (r.status === 'FAIL' ? `**${r.id}**` : r.id)))].join(', ');
        md.push(`| ${screen} | ${cell(name)} | ${list || '-'} | **${s}** |`);
    }
    md.push('');
}
md.push('## 8. Every check', '');
for (const [title, test] of T.GROUPS) {
    const rs = [...results.values()].filter((r) => !r.id.startsWith('A3:') && test(r)); if (!rs.length) continue;
    md.push(`### ${title}`, '', HEAD, ...rs.map((r) => row(r)), '');
}
md.push('### The 72 Algo 1 rules', '', 'PASS: every expected trade was made once, on the right candle, and nothing else was traded. H1 and H6 are the defects in section 5. Orders that left more than 1.5 seconds after the market event are counted as late.', '', '| # | Rule | Fires on | Trades expected | Trades made | Late orders | Result | Proof |', '|---|---|---|---|---|---|---|---|');
a3.out.forEach((x, i) => { const r = results.get(`A3:${x.rule}`); md.push(`| ${i + 1} | ${cell(x.rule)} | in: ${x.entryOn || '-'}, out: ${x.exitOn || '-'} | ${x.expectedTrades} | ${x.appTrades}${x.right ? '' : ` (${cell(x.wrong.slice(0, 2).join('; '), 220)}${x.cause === 'unknown' ? '' : `; cause: ${x.cause}`})`} | ${x.lateOrders ? `${x.lateOrders} of ${x.orders}, worst ${(x.worstLateMs / 1000).toFixed(1)} s` : '0'} | **${r.status}** | ${proof(r)} |`); });
fs.writeFileSync(`${OUT}/ROUND1.md`, `${md.join('\n')}\n`);

// screenshots -> small JPEGs
const list = process.env.NOPICS ? [] : [...jpgs].filter(([, src]) => fs.existsSync(src));
fs.writeFileSync(`${OUT}/jpg.txt`, list.map(([name, src]) => `${path.resolve(src)}|${path.resolve(PROOF, name)}`).join('\r\n'));
const ps = spawnSync('powershell.exe', ['-NoProfile', '-Command', `
Add-Type -AssemblyName System.Drawing
$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$p = New-Object System.Drawing.Imaging.EncoderParameters 1
$p.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), 62L
foreach ($l in [System.IO.File]::ReadAllLines('${path.resolve(OUT, 'jpg.txt')}')) { $a = $l.Split('|'); $i = [System.Drawing.Image]::FromFile($a[0]); $i.Save($a[1], $codec, $p); $i.Dispose() }
`], { encoding: 'utf8' });
if (ps.stderr) console.log(ps.stderr.slice(0, 600));
fs.rmSync(`${OUT}/jpg.txt`);
const size = fs.readdirSync(PROOF).reduce((a, f) => a + fs.statSync(`${PROOF}/${f}`).size, 0);
const all = [...results.values()].filter((r) => !r.id.startsWith('A3:')); const n = (s) => all.filter((r) => r.status === s).length;
console.log(`checks: ${n('PASS')} pass, ${n('FAIL')} fail, ${n('REPORT')} report, ${n('NOT TESTED')} not tested; rules: ${a3.out.filter((x) => x.right).length} of ${a3.out.length}; controls ${JSON.stringify(count)}; ${list.length} pictures, ${(size / 1048576).toFixed(1)} MB`);
const used = new Set(CONTROLS.flatMap(([, rows]) => rows.flatMap((r) => r[2].flatMap(find).map((x) => x.id)))); console.log('checks not in the controls table:', all.filter((r) => !used.has(r.id)).map((r) => r.id).join(', '));
