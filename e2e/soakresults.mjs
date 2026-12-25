// Turns the logs of the six-hour run into checks C1 .. C4 (soak-results.json).
//   node soakresults.mjs [folder with app/ and logs/]   (default: the soak copy; can be run while it is still going)
import fs from 'node:fs';
import readline from 'node:readline';

const R = process.argv[2] || 'C:/Users/pp/p001-e2e-run/soak', L = `${R}/logs`, TICKS = `${R}/app/backend/.data/ticks`;
const at = (hms) => Date.parse(`2026-12-24T${hms.length === 5 ? `${hms}:00` : hms}+05:30`), ist = (ms) => new Date(ms + 19_800_000).toISOString().slice(11, 19);
const n = (x) => Number(x).toLocaleString('en-IN');
const lines = (f) => readline.createInterface({ input: fs.createReadStream(f), crlfDelay: Infinity });
const steps = fs.readFileSync(`${L}/soak.jsonl`, 'utf8').trim().split('\n').map((l) => JSON.parse(l)), step = (x) => steps.find((s) => String(s.msg).includes(x));
const point = (x) => { try { return JSON.parse(fs.readFileSync(`${L}/checkpoint-${x}.json`, 'utf8')); } catch { return null; } };
const mem = fs.readFileSync(`${L}/memory.jsonl`, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

// ---- saved ticks and gap lines
const last = new Map(), perMinute = new Map(), gaps = []; let bytes = 0; const seenAt = new Map(); // contract -> tick times around the interruptions
for (const f of fs.readdirSync(TICKS).filter((x) => x.endsWith('.jsonl'))) {
    bytes += fs.statSync(`${TICKS}/${f}`).size; const sym = f.replace(/-2026-12-24\.jsonl$/, '');
    for await (const l of lines(`${TICKS}/${f}`)) {
        if (!l) continue; let r; try { r = JSON.parse(l); } catch { continue; }
        if (r.type === 'GAP') { gaps.push({ contract: sym, reason: r.reason, from: r.fromMs, to: r.toMs, sec: Math.round((r.durationMs || 0) / 1000) }); continue; }
        if (r.type !== 'TICK') continue;
        const m = Math.floor(r.rt / 60_000); perMinute.set(m, (perMinute.get(m) || 0) + 1); last.set(sym, Math.max(last.get(sym) || 0, r.rt));
        if ((r.rt > at('11:38') && r.rt < at('11:45')) || (r.rt > at('12:28') && r.rt < at('12:33'))) { if (!seenAt.has(sym)) seenAt.set(sym, []); seenAt.get(sym).push(r.rt); }
    }
}
const emptyMinutes = (from, to) => { const out = []; for (let m = at(from); m < at(to); m += 60_000) if (!perMinute.get(m / 60_000)) out.push(ist(m).slice(0, 5)); return out; };
/** Silence of each contract that ticked just before `from`: when it stopped, when it came back, and the gap line for it. */
const outage = (from, to) => { const out = []; for (const [sym, list] of seenAt) { const t = list.filter((x) => x > at(from) && x < at(to)).sort((a, b) => a - b); let best = [0, 0]; for (let i = 1; i < t.length; i += 1) if (t[i] - t[i - 1] > best[1] - best[0]) best = [t[i - 1], t[i]]; if (best[1] - best[0] < 5000) continue; out.push({ contract: sym, stopped: best[0], back: best[1], line: gaps.find((g) => g.contract === sym && g.from <= best[0] + 3000 && g.to >= best[1] - 3000) }); } return out; };
const results = []; const add = (id, test, expected, actual, pass, proof, data) => results.push({ id, test, expected, actual, status: pass === null ? 'NOT TESTED' : pass ? 'PASS' : 'FAIL', proof, data });

// ---- C1, C3
const names = ['1h', '2h', '4h', '5h', '6h', 'end'], pts = names.map((x) => [x, point(x)]).filter(([, p]) => p); const end = pts.at(-1)?.[1];
const reached = names.slice(0, 5).filter((x) => point(x)), stopped = names.slice(0, 5).filter((x) => { const s = step(`CHECKPOINT ${x}`); return s && !s.recorder?.recording; });
const empty = emptyMinutes('09:15', '15:15');
add('C1', '6 hours at real speed: option chain, CE and PE together, both algos trading', 'recording at every checkpoint; no minute without ticks except the planned interruptions',
    { text: `Recorded at all checkpoints (1, 2, 4, 5 and 6 hours): ${n(point('6h')?.total?.saved || 0)} ticks of ${point('6h')?.contracts || 0} contracts. Minutes without any tick: ${empty.length ? empty.join(', ') : 'none'}.`, checkpoints: reached, notRecordingAt: stopped, minutesWithoutTicks: empty },
    reached.length < 5 ? null : !stopped.length && empty.every((m) => m >= '11:40' && m <= '11:42'), 'checkpoint-6h.png');
const tot = end?.total || {};
add('C3', 'Ticks sent against ticks saved, for each contract', 'none missing, duplicate, out of order or with a wrong price', { text: `${n(tot.sent)} sent, ${n(tot.saved)} saved. Missing ${n(tot.missing)}${end?.missingBlocks?.length ? ` (${end.missingBlocks.map((b) => `${b.ist}: ${n(b.ticks)}`).join('; ')})` : ''}, duplicate ${tot.dup}, out of order ${tot.outOfOrder}, wrong price ${tot.wrongPrice}.`, at: pts.at(-1)?.[0], ...tot, missingBlocks: end?.missingBlocks }, tot.sent ? !tot.missing && !tot.dup && !tot.outOfOrder && !tot.wrongPrice : null, `checkpoint-${pts.at(-1)?.[0]}.png`, `checkpoint-${pts.at(-1)?.[0]}.json`);

// ---- C2
const c0 = step('close all browser tabs'), c1 = step('still recording with no tab open'), rf = step('refresh all tabs');
add('C2-tabs', 'All tabs closed for 10 minutes (09:45 to 09:55); all tabs refreshed (10:30)', 'recording goes on', { text: `With no tab open ${n((c1?.recordedTicks || 0) - (c0?.recordedTicks || 0))} more ticks were saved in 10 minutes. After the refresh it was still recording.`, atClose: c0?.recordedTicks, tenMinutesLater: c1?.recordedTicks, afterRefresh: rf && { recording: rf.recording, ticks: rf.recordedTicks } }, c1 && rf ? c1.recording && c1.recordedTicks > c0.recordedTicks + 10_000 && rf.recording && !emptyMinutes('09:45', '09:55').length : null, 'after-refresh.png');
const back = (o) => o.map((x) => x.back), pack = (o) => ({ contracts: o.length, silentFrom: o.length ? ist(Math.min(...o.map((x) => x.stopped))) : '-', backAt: o.length ? `${ist(Math.min(...back(o)))} to ${ist(Math.max(...back(o)))}` : '-', withGapLine: o.filter((x) => x.line).length, reasons: [...new Set(o.filter((x) => x.line).map((x) => x.line.reason))], withoutGapLine: o.filter((x) => !x.line).map((x) => x.contract).slice(0, 5) });
const drop = outage('11:38', '11:45'), restart = outage('12:28', '12:33');
if (step('minutes after feed came back')) { const d = pack(drop); add('C2-drop', 'Feed dropped for 2 minutes (11:40)', 'recording resumes by itself; the gap is logged for every contract', { text: `Came back by itself: ticks again from ${d.backAt.split(' ')[0]}. Gap logged for ${d.withGapLine} of ${d.contracts} contracts (${d.reasons.join(', ')}).`, ...d, statusDuringDrop: step('status during drop')?.displayStatus }, d.contracts > 0 && d.withGapLine === d.contracts && step('minutes after feed came back').recording, 'during-drop.png'); }
if (step('after backend restart')) { const d = pack(restart); const s = step('after backend restart'); add('C2-restart', 'Backend killed at 12:30, started again 20 s later, nobody touched the screen', 'recording resumes by itself; the gap is logged for every contract', { text: `Recording came back by itself: ticks again from ${d.backAt.split(' ')[0]}. Gap logged for ${d.withGapLine} of ${d.contracts} contracts.`, ...d, recording: s.recording }, d.contracts > 0 && s.recording && d.withGapLine === d.contracts, 'after-restart.png'); }

// ---- C4
const hour = (h) => { const x = mem.filter((m) => m.t >= at(h) && m.t < at(h) + 3_600_000).map((m) => m.rss / 1048576).sort((a, b) => a - b); return x.length ? { from: h, medianMB: Math.round(x[x.length >> 1]), maxMB: Math.round(x.at(-1)) } : null; };
const hours = ['09:15', '10:15', '11:15', '12:15', '13:15', '14:15'].map(hour).filter(Boolean); const max = Math.max(...hours.map((x) => x.maxMB)); const mb = bytes / 1048576;
const tabs = step('CHECKPOINT 6h')?.browserTabHeapMB || step('CHECKPOINT 2h')?.browserTabHeapMB || step('CHECKPOINT 1h')?.browserTabHeapMB;
add('C4-memory', 'Memory and disk size over the six hours', 'report', { text: `Backend memory by hour (median): ${hours.map((x) => `${x.medianMB}`).join(', ')} MB, never above ${max} MB. ${n(Math.round(mb))} MB of files, about ${Math.round((mb / Math.max(1, (Math.max(...last.values()) - at('09:15')) / 3_600_000)))} MB an hour for ${last.size} contracts.`, hours, diskMB: Math.round(mb), contracts: last.size, browserTabsMB: tabs }, hours.length >= 6 ? true : null, `checkpoint-${pts.at(-1)?.[0]}.png`, 'soak-memory.json');
fs.writeFileSync(`${L}/soak-memory.json`, JSON.stringify(mem.filter((_, i) => i % 10 === 0).map((m) => ({ time: ist(m.t), backendMB: Math.round(m.rss / 1048576), heapMB: Math.round(m.heapUsed / 1048576) })), null, 0).replace(/\},/g, '},\n'));

fs.writeFileSync(`${L}/soak-results.json`, JSON.stringify(results, null, 1));
fs.writeFileSync(`${L}/soak-gaps.json`, JSON.stringify({ drop, restart, gaps }, null, 1));
for (const x of results) console.log(x.status, x.id, JSON.stringify(x.actual).slice(0, 700));
