// Section C4: what computer sleep does to the recording and to an open trade. The user's PC is not put to sleep:
// the backend of a test copy is frozen for 2 minutes (as Windows does with every program) while the broker drops the
// connection (as it does when a PC goes away), then thawed.   node sleep.mjs   (~9 min)
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { boot, S } from './flow.mjs';
import * as U from './ui.mjs';

const H = 'NIFTY05JAN2726000CE';
const t = await boot({ name: process.env.RUN || 'func4', api: 18084, web: 15177, fake: 19084, start: '11:00:20', title: 'sleep', hash: 'options', beforeBackend: async (x) => { await x.price(H, 100); } });
const { page, s } = t;
const native = (fn, pid) => execFileSync('powershell', ['-NoProfile', '-Command', `Add-Type -Name N -Namespace W -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(System.IntPtr h); [DllImport("ntdll.dll")] public static extern int NtResumeProcess(System.IntPtr h);'; [W.N]::${fn}((Get-Process -Id ${pid}).Handle)`]).toString().trim();
const TICKS = `${s.app}/backend/.data/ticks`;
const rows = () => fs.readdirSync(TICKS).flatMap((f) => fs.readFileSync(`${TICKS}/${f}`, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
const rec = async () => { const r = await t.get('/api/recorder/status'); return { recording: r.recording, status: r.displayStatus, ticks: r.recordedTicks, gaps: r.gapsLogged, last: r.lastSavedAt && t.ist(r.lastSavedAt) }; };

await S.sleep(4000); await t.balance(1_000_000); await S.go(page, 'ha-hold');
t.log('rule', await U.algo2Rule(page, { symbol: H, start: '11:01', stop: '14:00', square: '15:00', max: 1, delaySec: 0, stopPts: 5 })); await U.master(page, 'HA Hold', true);
await t.second(2); await t.price(H, 101); const e = await t.wait(async () => Object.values((await t.algo2()).activeEntries)[0], 6000); t.log('open trade', { cost: e?.initialPoint });
await S.go(page, 'replay'); await page.getByRole('button', { name: '● Start recording' }).click(); await S.sleep(3000);
await page.context().pages().reduce((p, x) => p.then(() => x.close()), Promise.resolve());
await t.until(t.at('11:03:00')); t.log('before', await rec());
const a = t.now(); t.log('freeze', native('NtSuspendProcess', t.be.pid)); await S.admin(s, 'drop', { ms: 115_000 });
await S.sleep(60_000); await t.price(H, 80); // the stop level (96.05) is passed while the PC "sleeps"
await t.until(a + 120_000); t.log('thaw', native('NtResumeProcess', t.be.pid)); const b = t.now();
await S.sleep(1500); t.log('1.5 s after waking', await rec().catch((x) => x.message)); await t.until(b + 60_000); const after = await rec(); t.log('60 s after waking', after);
await S.sleep(2000); const p1 = await t.open('replay'); await S.sleep(2500); const pic1 = await t.shot('after-waking', p1); const p2 = await t.open('ha-hold'); await S.sleep(2500); const pic2 = await t.shot('trade-after-waking', p2);
const all = rows(); const ticks = all.filter((x) => x.type === 'TICK'); const firstAfter = Math.min(...ticks.filter((x) => x.rt > b - 500).map((x) => x.rt)); const gaps = all.filter((x) => x.type === 'GAP');
const syms = [...new Set(ticks.map((x) => x.sym))]; const noGap = syms.filter((x) => !gaps.some((g) => g.sym === x && g.fromMs <= a + 3000 && g.toMs >= b - 3000 || g.sym === x && g.durationMs > 100_000));
const saved = new Set(ticks.map((x) => `${x.sym}|${x.seq}|${x.ltp}`)); const by = new Map(t.instruments.map((i) => [`${i.exchangeType}:${i.token}`, i.symbol])); const sent = fs.readFileSync(`${s.logs}/sent.csv`, 'utf8').trim().split('\n').map((l) => l.split(',')); const missing = sent.filter((x) => +x[4] < t.now() - 3000 && !saved.has(`${by.get(x[0])}|${x[1]}|${+x[2]}`));
t.check('C4-sleep', 'Computer asleep for 2 minutes (backend frozen, broker connection lost), no tab open', 'nothing is saved while asleep; recording resumes by itself after waking; the gap is logged for every contract', { frozen: `${t.ist(a)} to ${t.ist(b)}`, ticksSavedWhileFrozen: ticks.filter((x) => x.rt > a + 1500 && x.rt < b - 500).length, firstTickAfterWakingMs: firstAfter - b, contracts: syms.length, contractsWithoutGapLine: noGap.length, exampleGap: gaps.at(-1) && { reason: gaps.at(-1).reason, seconds: Math.round(gaps.at(-1).durationMs / 1000) }, reasons: Object.fromEntries(Object.entries(Object.groupBy(gaps, (g) => g.reason)).map(([k, v]) => [k, v.length])), sentButNotSaved: missing.length, status: after }, after.recording && firstAfter - b < 60_000 && !noGap.length, pic1);
const sell = (await t.algo2()).tradeLog.filter((r) => r.symbol === H && r.side === 'SELL');
t.check('C4-sleep-trade', 'Open Algo 2 trade with Initial Stop 5: the price falls through the stop during the sleep', 'report: when is it sold?', { cost: e?.initialPoint, stop: e && e.initialPoint - 5, priceDuringSleep: 80, sold: sell.map((r) => [r.exitReason, r.fillPrice, `${((r.fillAt - b) / 1000).toFixed(1)} s after waking`]) }, sell.length === 1, pic2);
await t.finish();
