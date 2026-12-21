// Worker thread for the Replay Lab: runs one recorded-tick replay (runReplay) and posts back
// its summary. The replay replaces Date with a simulated clock; in a worker that only
// affects this thread, never the live engine in the server's main thread.
import { parentPort, workerData } from 'node:worker_threads';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Replay entries / exits are not live trades: keep them out of the server's log, but keep
// warnings and errors to report with the result.
const notes = [];
const keep = (level) => (...args) => {
    if (notes.length < 50) notes.push(`${level}: ${args.map((a) => (typeof a === 'string' ? a : safeJson(a))).join(' ')}`.slice(0, 500));
};
console.log = () => {};
console.info = () => {};
console.debug = () => {};
console.warn = keep('warn');
console.error = keep('error');

function safeJson(value) {
    try {
        return JSON.stringify(value);
    } catch {
        return String(value);
    }
}

const { runReplay } = await import('./replayEngine.js');
const { summarizeReplay } = await import('./recordingBacktest.js');

const job = workerData || {};
const workDir = await mkdtemp(path.join(os.tmpdir(), `replay-${job.algo || 'run'}-`));
try {
    const result = await runReplay({
        ticks: job.ticks || [],
        rules: job.rules || [],
        haHoldRules: job.haHoldRules || [],
        haHoldSettings: job.haHoldSettings || null,
        settings: job.settings || {},
        instruments: job.instruments || [],
        seedHistory: job.seedHistory || null,
        capital: job.capital || null,
        workDir
    });
    const summary = summarizeReplay(result, { algo: job.algo, symbol: job.symbol });
    summary.notes = notes;
    parentPort.postMessage({ ok: true, summary });
} catch (error) {
    parentPort.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
} finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
}
