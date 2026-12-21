import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerApiRoutes } from '../src/routes/apiRoutes.js';
import { TickRecorder } from '../src/stream/tickRecorder.js';
import { AlgoRuleStore } from '../src/accounts/algoRuleStore.js';
import { HaHoldRuleStore } from '../src/accounts/haHoldRuleStore.js';

const SYM = 'NIFTY22DEC2625800CE';
function istMs(hhmm, sec = 0) {
    const [hh, mm] = hhmm.split(':').map(Number);
    return Date.UTC(2026, 11, 18, 0, 0, 0) + (hh * 60 + mm - 330) * 60_000 + sec * 1_000;
}
const tick = (hhmm, sec, ltp) => JSON.stringify({ rt: istMs(hhmm, sec) + 50, et: istMs(hhmm, sec), ltp, q: 65, sym: SYM, tok: '58678', ex: 'NFO', xt: 2 });

async function makeApp(dir) {
    const app = Fastify();
    app.setErrorHandler((e, r, reply) => reply.status(e.name === 'ZodError' ? 400 : 500).send({ error: e.message }));
    const tickRecorder = new TickRecorder({ dir: path.join(dir, 'ticks'), stateFile: path.join(dir, 'recorder-state.json') });
    let syncs = 0;
    await registerApiRoutes(app, {
        instrumentService: {
            getBySymbol: (s) => (s === SYM ? { symbol: SYM, token: '58678', exchange: 'NFO', exchangeType: 2, lotSize: 65 } : null),
            search: () => []
        },
        tickRecorder,
        syncSubscriptions: () => { syncs += 1; },
        algoRuleStore: new AlgoRuleStore(path.join(dir, 'algo-rules.json')),
        haHoldRuleStore: new HaHoldRuleStore(path.join(dir, 'ha-hold-rules.json')),
        indicatorSettingsStore: { getSettings: () => ({ settings: { risk: {} } }) },
        getWatchlist: () => [],
        getConnectionState: () => 'CONNECTED'
    });
    return { app, tickRecorder, syncCount: () => syncs };
}

describe('recorder routes', () => {
    it('starts recording with a kept-subscribed symbol, lists the file and replays it through the real algos', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'rec-routes-'));
        try {
            const { app, syncCount } = await makeApp(dir);

            const on = await app.inject({ method: 'POST', url: '/api/recorder/toggle', payload: { enabled: true, symbols: [SYM, 'NIFTY'] } });
            expect(on.statusCode).toBe(200);
            expect(on.json()).toMatchObject({ recording: true, pinned: [{ symbol: SYM, token: '58678', exchange: 'NFO' }], unknownSymbols: ['NIFTY'] });
            expect(syncCount()).toBe(1);

            mkdirSync(path.join(dir, 'ticks'), { recursive: true });
            const name = `${SYM}-2026-12-18.jsonl`;
            writeFileSync(path.join(dir, 'ticks', name), [
                tick('10:00', 1, 100), tick('10:00', 10, 102), tick('10:00', 30, 110),
                tick('10:01', 5, 108), tick('10:01', 20, 106), tick('10:02', 5, 103), tick('10:03', 5, 95)
            ].join('\n'));

            const status = await app.inject({ method: 'GET', url: '/api/recorder/status' });
            expect(status.json()).toMatchObject({ ok: true, recording: true, backtestRunning: false });
            expect(status.json().files.map((f) => f.name)).toContain(name);

            const run = await app.inject({
                method: 'POST',
                url: '/api/recorder/backtest',
                payload: { type: 'ticks', name, algo1RuleId: 'default', haHoldRuleId: 'default' }
            });
            expect(run.statusCode).toBe(200);
            const body = run.json();
            expect(body).toMatchObject({ ok: true, symbol: SYM, day: '2026-12-18', source: 'ticks', lotSize: 65 });
            expect(body.algo1.trades[0]).toMatchObject({ entryPrice: 102, quantity: 65 });
            expect(body.haHold.trades.length).toBeGreaterThanOrEqual(1);
            expect(body.rules.haHold).toMatchObject({ label: 'Default HA Hold rule' });

            const off = await app.inject({ method: 'POST', url: '/api/recorder/toggle', payload: { enabled: false } });
            expect(off.json()).toMatchObject({ recording: false });
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }, 60_000);

    it('refuses a test with no algo, an unknown saved rule or a bad file name', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'rec-routes-'));
        try {
            const { app } = await makeApp(dir);
            mkdirSync(path.join(dir, 'ticks'), { recursive: true });
            writeFileSync(path.join(dir, 'ticks', 'X-2026-12-18.jsonl'), tick('10:00', 1, 100));
            const post = (payload) => app.inject({ method: 'POST', url: '/api/recorder/backtest', payload });
            expect((await post({ type: 'ticks', name: 'X-2026-12-18.jsonl' })).statusCode).toBe(400);
            expect((await post({ type: 'ticks', name: 'X-2026-12-18.jsonl', algo1RuleId: 'nope' })).statusCode).toBe(404);
            expect((await post({ type: 'ticks', name: '../secret.jsonl', algo1RuleId: 'default' })).statusCode).toBe(400);
            expect((await post({ type: 'ticks', name: 'missing.jsonl', algo1RuleId: 'default' })).statusCode).toBe(404);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
