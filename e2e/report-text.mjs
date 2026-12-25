// Text blocks of the Round 1 report. Numbers come from the evidence files, not from here.
import fs from 'node:fs';
import { renderFindings, FINDINGS } from './findings.mjs';
import { SPEC } from './report-spec.mjs';

export { SPEC };
export const E = 'C:/Users/pp/p001-e2e-run/evidence';
export const J = (f, d = null) => { try { return JSON.parse(fs.readFileSync(`${E}/${f}`, 'utf8')); } catch { return d; } };
const inr = (n) => Number(n).toLocaleString('en-IN'), sum = (a3, k) => a3.out.reduce((n, x) => n + (x[k] || 0), 0);

/** Evidence folders in order: a later run of the same check replaces the earlier one. */
export const RUNS = ['controls1', 'controls1b', 'controls1c', 'controls1d', 'controls2', 'controls2b', 'controls3', 'controls3b', 'controls3c', 'win', 'win2', 'late', 'late2', 'b1', 'b1-2', 'b1-3', 'unfilled1', 'unfilled2', 'latefill', 'latefill2', 'risk1', 'risk2',
    'pair', 'pair2', 'freeze', 'freeze2', 'busy', 'busy2', 'dual2', 'dual3', 'oneleg', 'oneleg2', 'formrace', 'stalefeed', 'expiry', 'bothalgos', 'liveread', 'livelimits', 'livefill', 'clock', 'inventory', 'replay', 'replay2', 'sleep', 'midnight', 'a3-run2', 'soak', 'soakreplay'];
export const SKIP = [];
/** Corrections by "run/check": here only pictures that show the result and were not linked by the script. */
export const OVERRIDE = { 'late/B1-late-trades': { proof: 'late-end.png' } };
export const A3RUN = process.env.A3RUN || 'a3-run2';
/** Extra evidence: files copied to proof/, and links for single rows of section 1 (by the text of the test). */
export const EXTRA_FILES = [['computer-sleep.txt', 'computer-sleep.txt'], ['latency.json', 'latency.json'], ['standstill.json', 'standstill.json'], ['a3-run2/execution-timelines.jsonl', 'a3-run2-order-times.jsonl'], ['a3-run2/logs/a3-trade-log.png', 'a3-run2-trade-log.jpg']];
export const EXTRA_PROOF = {
    'Does the computer sleeping stop it?': '[Windows sleep log](proof/computer-sleep.txt)',
    'Condition matched to order sent': '[picture](proof/a3-run2-trade-log.jpg) [time of every order](proof/a3-run2-order-times.jsonl) [all runs](proof/latency.json)'
};

export const INTRO = (results, a3) => {
    const all = [...results.values()].filter((r) => !r.id.startsWith('A3:')), n = (s) => all.filter((r) => r.status === s).length;
    const sev = (s) => FINDINGS.filter((f) => f.sev === s).length;
    return `# Round 1: end-to-end test of the trading app

Tested on 24 and 25 December 2026. Paper mode, ENABLE_TRADING=false. No app code was changed.

**How it was tested**

- Real Chrome, driven like a user: click, type, save. Then the backend was asked what it stored and did.
- Copies of the app with their own .data and .cache. Your own data was not touched.
- A local stand-in for AngelOne sent the ticks in Angel's binary format, so they went through the app's own connection, parser and pipeline.
- The test clock shows a trading day (Thursday 24 December 2026) and runs at normal speed.
- No order reached a broker, not even the stand-in. Every other internet connection was blocked, and none was tried.

**Result**

- ${all.length} checks: ${n('PASS')} PASS, ${n('FAIL')} FAIL, ${n('NOT TESTED')} NOT TESTED.
- 72 Algo 1 rules (every indicator, filter, chart type and candle mode): ${a3.out.filter((x) => x.right).length} PASS, ${a3.out.filter((x) => !x.right).length} FAIL.
- ${FINDINGS.length} defects: ${sev('HIGH')} high, ${sev('MEDIUM')} medium, ${sev('LOW')} low (section 5).

Where your list only asks for a report, PASS means: the answer is measured and there is proof.

"3 dashboards" was read as: (1) Live Terminal, Option Chain and Algo Automation, with Positions, Accounts, Orders and Settings; (2) Algo 2 HA Hold; (3) Replay Lab and recording.
`;
};

/** The step log of the six-hour run: one line per action or checkpoint, with memory. */
const steps = () => { try { return fs.readFileSync(`${E}/soak/logs/soak.jsonl`, 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
export const soakStep = (text) => steps().find((x) => String(x.msg).includes(text));
const soakTable = () => {
    const row = (name, label) => { const c = J(`soak/logs/checkpoint-${name}.json`); if (!c) return `| ${label} | not reached | | | | | | | | | |`; const s = soakStep(`CHECKPOINT ${name}`)?.memory || {}; const t = c.total;
        return `| ${label} | ${inr(t.sent)} | ${inr(t.saved)} | ${inr(t.missing)} | ${t.dup} | ${t.outOfOrder} | ${t.wrongPrice} | ${s.rssMB ? `${s.rssMB} MB` : '-'} | ${(c.diskBytes / 1048576).toFixed(0)} MB | ${c.gapLines} | ${(c.maxLagMs / 1000).toFixed(1)} s |`; };
    return ['| After | Ticks sent | Ticks saved | Missing | Duplicate | Out of order | Wrong price | Backend memory | Files on disk | Gap lines | Longest delay of a tick |', '|---|---|---|---|---|---|---|---|---|---|---|',
        row('1h', '1 hour (10:15)'), row('2h', '2 hours (11:15)'), row('4h', '4 hours (13:15)'), row('5h', '5 hours (14:15)'), row('6h', '6 hours (15:15)'), row('end', 'end (15:46)')].join('\n');
};

/** Ticks missing at each checkpoint, by reason, and what the recorder wrote about the gaps. */
const soakGaps = () => { const c = J('soak/logs/checkpoint-end.json') || J('soak/logs/checkpoint-6h.json') || J('soak/logs/checkpoint-5h.json'); if (!c) return ''; return `Missing ticks by time: ${c.missingBlocks.length ? c.missingBlocks.map((b) => `${b.ist} (${inr(b.ticks)} ticks)`).join('; ') : 'none'}.\n\nGap lines the recorder wrote: ${c.gapSummary.length ? c.gapSummary.map((g) => `${g.k.replace('@', ' from ')}, ${g.sec} s, in ${g.n} files`).join('; ') : 'none'}.`; };

export const AFTER_SPEC = (a3) => {
    const L = J('latency.json', {}); const l = a3.latency; const c = l.conditionToSent;
    const run = (id, label) => (L[id]?.all?.orders ? `| ${label} | ${L[id].all.orders} | ${L[id].all.median} | ${L[id].all.p95} | ${L[id].all.worst} |` : null);
    return `## 2. Rules in one line, and when they fire

**Algo 2 entry:** between Start Time and Stop New Entries, when the contract's own normal 1-minute candle is green (close above open plus buffer), on a live tick or at candle close (Entry Mode), it buys with a LIMIT order just above the price. ([haHoldManager.js:2249](../../backend/src/accounts/haHoldManager.js#L2249-L2362))

**Algo 2 re-entry:** the same green-candle rule, after the re-entry delay, not on the candle of the exit unless you allow it, up to Max Trades per Day for each leg.

| Rule | Fires on |
|---|---|
| Algo 1 entry: green candle, no-wick green candle | live tick |
| Algo 1 entry: green candle close | candle close |
| Algo 1 entry: indicator condition | candle close; also on ticks when "Act on the live (forming) candle" is ticked |
| Algo 1 entry: indicator + candle | live tick and candle close |
| Algo 1 entry: buy at start time | clock, once a second |
| Algo 1 exit: red candle, no-wick red candle | live tick |
| Algo 1 exit: red candle close | candle close |
| Algo 1 exit: indicator, indicator + candle | as the entry |
| Algo 2 entry | live tick or candle close (Entry Mode) |
| Algo 2 exits: Initial Stop, Profit Target, C2C, Universal Profit | live tick |
| Risk: Stop Loss, Cost-to-Cost, Profit Lock | every tick of that contract |
| Risk: Universal Exit | at most once a second, on the net day P&L |
| Square-off time | clock, once a second |

## 3. Condition matched to order sent, in ms

The sent time is the moment the order leaves the app, after it was written to disk.

| Orders | Count | Median | 95 % | Worst |
|---|---|---|---|---|
${[run('b1-2', 'Algo 2, one or two orders at a time'), run('late', 'Algo 1 and Algo 2, two orders at a time'), run('risk2', 'Algo 1 with risk exits, one at a time'), run('dual3', 'CE and PE pairs, up to 6 orders at the same second')].filter(Boolean).join('\n')}
| 72 rules at once: fires on tick | ${c.onTick.n} | ${c.onTick.median} | ${c.onTick.p95} | ${c.onTick.worst} |
| 72 rules at once: fires on candle close | ${c.onClose.n} | ${c.onClose.median} | ${c.onClose.p95} | ${c.onClose.worst} |
| 72 rules at once: every order | ${l.everyOrder.n} | ${l.everyOrder.median} | ${l.everyOrder.p95} | ${l.everyOrder.worst} |

A candle closes 250 ms after the end of its minute. In the 72-rule run ${sum(a3, 'lateOrders')} of ${sum(a3, 'orders')} orders left more than 1.5 seconds after the market event (the tick or the end of the minute); the latest one ${(Math.max(...a3.out.map((x) => x.worstLateMs)) / 1000).toFixed(1)} seconds after it. The causes are H2 and M6 in section 5.

## 4. Recording: six hours at real speed

Option chain, CE and PE charts and Replay Lab were open, and both algos traded.

${soakTable()}

${soakGaps()}
`;
};

export const FINDINGS_TEXT = renderFindings;

export const LIVE_ONLY = `- Login and token renewal at Angel, and how long a session really lasts.
- The real feed: tick rate, packet types, reconnects, limits on the number of contracts.
- Real orders: acceptance, margin and risk rejections, price bands, partial fills, slippage, order updates.
- Time from the app to the exchange and back.
- Angel's request limits on a normal trading day.
- Whether Angel's 10 and 30 minute candles start at 09:15 or on the clock.
- Real Greeks for "By Delta".
- Whether ticks still arrive between 15:30 and 15:40.
- Brokerage and charges against your contract note.
- Holidays, expiry day, and Angel's own square-off.
- Wi-Fi loss, and OneDrive locking files.
- What the volume field of the real feed means for VWAP, OBV and volume filters.
`;

export const GROUPS = [
    ['Screens, buttons, orders, accounts, option chain, settings', (r) => /^X-/.test(r.id)],
    ['Algo 1 and risk rules', (r) => /^(A\d|Y-)/.test(r.id) && !/^A3-live-/.test(r.id)],
    ['Algo 2', (r) => /^(B\d|Z-)/.test(r.id)],
    ['Orders that do not fill at once', (r) => /^U\d/.test(r.id)],
    ['Recording and Replay Lab', (r) => /^(W-|C\d)/.test(r.id)],
    ['Live mode: the app\'s own functions with a stand-in for Angel (no screen, nothing sent)', (r) => /^A3-live-/.test(r.id)]
];
