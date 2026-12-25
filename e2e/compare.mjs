// Round 1 (before the fixes) and Round 2 (after them) side by side: report/ROUND2.md + report/proof/ (pictures as JPEG, logs).
//   node compare.mjs      (NOPICS=1: a quick look while tests are still running)
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { FINDINGS } from './findings.mjs';
import { RUNS } from './report-text.mjs';

const BASE = 'C:/Users/pp/p001-e2e-run', OUT = `${import.meta.dirname}/report`, PROOF = `${OUT}/proof`;
fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(PROOF, { recursive: true });
const cell = (x, n = 330) => { const v = typeof x === 'string' ? x : JSON.stringify(x ?? ''); return (v.length > n ? `${v.slice(0, n)}…` : v).replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' · ').replace(/</g, '&lt;'); };

/** All results of a round: id -> newest result. */
function read(root, runs) {
    const out = new Map();
    for (const run of runs) for (const dir of [`${root}/${run}`, `${root}/${run}/logs`]) {
        if (!fs.existsSync(dir)) continue;
        for (const f of fs.readdirSync(dir).filter((x) => /-results\.json$/.test(x))) for (const r of JSON.parse(fs.readFileSync(`${dir}/${f}`, 'utf8'))) out.set(r.id, { ...r, run, dir, title: f.replace('-results.json', '') });
    }
    return out;
}
const rules = (dir) => { try { return JSON.parse(fs.readFileSync(`${dir}/a3-check.json`, 'utf8')); } catch { return null; } };
const time = (run) => fs.statSync(`${BASE}/evidence2/${run}`).mtimeMs;
const runs2 = fs.readdirSync(`${BASE}/evidence2`).filter((x) => fs.statSync(`${BASE}/evidence2/${x}`).isDirectory()).sort((a, b) => time(a) - time(b));
const one = read(`${BASE}/evidence`, RUNS), two = read(`${BASE}/evidence2`, runs2);
const a1 = rules(`${BASE}/evidence/a3-run1/logs`), a2 = rules(`${BASE}/evidence2/a3/logs`);

const jpgs = new Map();
const proof = (r) => {
    if (!r) return '';
    const out = [], shot = String(r.proof || '').split('/').at(-1);
    if (/\.png$/.test(shot) && fs.existsSync(`${r.dir}/${shot}`)) { const n = `${r.run}-${shot.replace(/\.png$/, '.jpg')}`.replace(/[^\w.-]/g, '-'); jpgs.set(n, `${r.dir}/${shot}`); out.push(`[picture](proof/${n})`); }
    const log = [`${r.dir}/${r.title}.log`, `${r.dir}/run.out`].find((x) => fs.existsSync(x));
    if (log) { const n = `${r.run}-${r.title}.log`; if (!fs.existsSync(`${PROOF}/${n}`)) fs.copyFileSync(log, `${PROOF}/${n}`); out.push(`[log](proof/${n})`); }
    return out.join(' ');
};

// Checks that were written for Round 2 only, by finding; NOTE: proven without a screen.
const MORE = { M1: ['S-end'], H3: ['R5', 'R7'], H6: ['H6-entry', 'H6-candle'], M4: ['M4-stop', 'M4-colours'], M5: ['M5'], M7: ['M7'], M11: ['M11-algo1', 'M11-algo2', 'X-unsaved-master', 'X-unsaved-algo2'], M14: ['M14', 'S-gaps'], M15: ['M15'], M17: ['M17'], L2: ['L2'], L3: ['L3'], L4: ['L4-cancel', 'L4-square', 'L4-delete'], L5: ['L5-text', 'R8b'], L8: ['L8'], L9: ['L9'], L11: ['L11'] };
const NOTE = JSON.parse(fs.readFileSync(`${import.meta.dirname}/round2-notes.json`, 'utf8'));
const res = (rs) => (!rs.length ? 'NOT TESTED' : rs.some((r) => r.status === 'FAIL') ? 'FAIL' : rs.some((r) => r.status === 'PASS') ? 'PASS' : 'NOT TESTED');
const pick = (map, ids) => ids.flatMap((id) => [...map.values()].filter((r) => r.id === id || r.id.startsWith(`${id} `)));

const rows = FINDINGS.map((f) => {
    const old = pick(one, f.proof), rs = pick(two, [...f.proof, ...(MORE[f.id] || [])]); const a3 = f.proof.some((x) => x.startsWith('A3:'));
    let status = NOTE.status[f.id] || res(rs); if (a3 && a2 && a2.out.some((x) => !x.right)) status = 'FAIL';
    return { f, old, rs, status };
});
const all = [...two.values()], n = (s, a = all) => a.filter((r) => r.status === s).length;
const md = [`# Round 2: the trading app after the fixes

Tested on 25 December 2026, in paper mode with ENABLE_TRADING off. Each test ran on its own copy of the app with its own .data and .cache, in a real Chrome, with simulated ticks sent through the app's own live connection. No order reached a broker.

${NOTE.intro.join('\n\n')}

## Result

| | Round 1 | Round 2 |
|---|---|---|
| Defects open | ${FINDINGS.length} | ${rows.filter((r) => r.status !== 'PASS').length} |
| Checks PASS / FAIL / NOT TESTED | ${n('PASS', [...one.values()])} / ${n('FAIL', [...one.values()])} / ${n('NOT TESTED', [...one.values()])} | ${n('PASS')} / ${n('FAIL')} / ${n('NOT TESTED')} |
| 72 Algo 1 rules that traded exactly right | ${a1 ? a1.out.filter((x) => x.right).length : '-'} | ${a2 ? a2.out.filter((x) => x.right).length : 'not run'} |

## The ${FINDINGS.length} defects

| # | Severity | Defect of Round 1 | Round 2 | Checks and proof |
|---|---|---|---|---|
${rows.map(({ f, rs, status }) => `| ${f.id} | ${f.sev} | ${cell(f.title)} | **${status}** | ${rs.map((r) => `${r.id}${r.status === 'PASS' ? '' : ` (${r.status})`} ${proof(r)}`).join('; ')}${NOTE.finding[f.id] ? ` ${NOTE.finding[f.id]}` : ''} |`).join('\n')}

## Found and fixed during Round 2

${NOTE.found.map((x) => `- ${x}`).join('\n')}

## Not proven

${NOTE.open.map((x) => `- ${x}`).join('\n')}

## Every check

| Check | Test | Round 1 | Round 2 | Expected | Seen in Round 2 | Proof |
|---|---|---|---|---|---|---|
${[...new Set([...one.keys(), ...two.keys()])].map((id) => { const a = one.get(id), b = two.get(id); return `| ${id} | ${cell((b || a).test, 160)} | ${a ? a.status : '-'} | **${b ? b.status : NOTE.skipped[id] || 'NOT TESTED'}** | ${cell((b || a).expected, 160)} | ${b ? cell(b.actual) : ''} | ${proof(b)} |`; }).join('\n')}
`];
if (a2) md.push(`## The 72 Algo 1 rules\n\n| Rule | Trades expected | Round 1 | Round 2 |\n|---|---|---|---|\n${a2.out.map((x) => { const y = a1?.out.find((q) => q.rule === x.rule); return `| ${cell(x.rule)} | ${x.expectedTrades} | ${y ? (y.right ? 'PASS' : 'FAIL') : '-'} | **${x.right ? 'PASS' : 'FAIL'}** ${x.right ? '' : cell(x.wrong.slice(0, 2).join('; '), 200)} |`; }).join('\n')}\n`);
fs.writeFileSync(`${OUT}/ROUND2.md`, md.join('\n'));

const list = process.env.NOPICS ? [] : [...jpgs];
if (list.length) {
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
}
console.log(`Round 1: ${n('PASS', [...one.values()])} pass, ${n('FAIL', [...one.values()])} fail; Round 2: ${n('PASS')} pass, ${n('FAIL')} fail, ${n('NOT TESTED')} not tested; ${list.length} pictures`);
console.log('defects not PASS:', rows.filter((r) => r.status !== 'PASS').map((r) => `${r.f.id} ${r.status} [${r.rs.filter((x) => x.status !== 'PASS').map((x) => x.id)}]`).join('; ') || 'none');
console.log('FAIL:', all.filter((r) => r.status === 'FAIL').map((r) => `${r.run}/${r.id}`).join(', '));
console.log('only in Round 1:', [...one.keys()].filter((id) => !two.has(id)).map((id) => `${one.get(id).run}/${id}`).join(', '));
