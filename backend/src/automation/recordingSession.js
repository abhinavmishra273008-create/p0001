// Recording mode: a recording takes the place of the live market for the Algo 1 and the Algo 2 tab.
//
// The session runs in its own worker thread (recordingSessionWorker.js) with its own clock, rules, risk state and paper
// account. The tabs talk to it through /api/recording/session/..., which hands the request on to the same routes the live
// tabs use. There is no broker in the worker, and nothing of it is written to the files of the live app.
import { Worker } from 'node:worker_threads';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { logError, logInfo } from '../logger.js';
import { addSeedBars, loadRecordingForReplay, replayInstruments, ticksInOrder } from './recordingBacktest.js';

const ANSWER_MS = 30_000;
const OPTION_SYMBOL = /^([A-Z&-]+?)(\d{2}[A-Z]{3})(\d{2})(\d+(?:\.\d+)?)(CE|PE)$/;

// What the two tabs may ask the session. Everything else belongs to the live app.
const SESSION_ROUTES = [
    /^\/api\/algo\/(status|master|rules|resolve-strike|resume)$/,
    /^\/api\/algo\/rules\/[^/]+$/,
    /^\/api\/ha-hold\/(status|master|rules|settings|resume)$/,
    /^\/api\/ha-hold\/rules\/[^/]+$/,
    /^\/api\/risk\/(status|settings|reset-day|exit-all)$/,
    /^\/api\/indicators\/(settings|reset)$/,
    /^\/api\/options\/(underlyings|expiries|chain)$/,
    /^\/api\/instruments\/search$/,
    /^\/api\/trading\/stop-all$/
];

const problem = (statusCode, message) => Object.assign(new Error(message), { statusCode });

export const isSessionRoute = (url) => SESSION_ROUTES.some((route) => route.test(String(url).split('?')[0]));

/** { name, expiry, strike } of an option that the broker no longer lists, or null. */
function expiredOption(instrumentService, symbol, tick) {
    // The recorded price says it. A BSE name cannot be split: SENSEX26DEC82400CE has no day in it.
    const strike = Number(tick?.strike);
    if (strike > 0 && /^\d{2}[A-Z]{3}\d{4}$/.test(tick.expiry || '')) {
        const [name] = [...instrumentService.options.keys()].filter((item) => symbol.startsWith(item)).sort((a, b) => b.length - a.length);
        if (name) return { name, expiry: tick.expiry, strike };
    }
    // Recordings without it: the NSE name, NIFTY29DEC2625900CE.
    const match = OPTION_SYMBOL.exec(symbol);
    return match && { name: match[1], expiry: `${match[2]}20${match[3]}`, strike: Number(match[4]) };
}

/**
 * The contract of a recording. For one that has expired, the lot size is taken from the listed contracts of the same underlying.
 */
export function recordedInstrument(instrumentService, symbol, tick) {
    const listed = instrumentService.getBySymbol(symbol);
    if (listed) return listed;
    const option = expiredOption(instrumentService, symbol, tick);
    if (!option) return null;
    const { name, expiry, strike } = option;
    const [sibling] = instrumentService.options.get(name)?.values().next().value || [];
    return {
        symbol,
        name,
        expiry,
        strike,
        lotSize: sibling?.lotSize || 1,
        instrumentType: sibling?.instrumentType || 'OPTIDX'
    };
}

/**
 * The strikes the exchange lists for each recorded expiry ('NIFTY|29DEC2026' -> strikes), to work out which one is at the
 * money. For an expiry that is over they are those of the next listed one.
 */
function listedStrikes(instrumentService, instruments) {
    const strikes = {};
    for (const { name, expiry, strike } of instruments) {
        const key = `${name}|${expiry}`;
        if (!(strike > 0) || !expiry || strikes[key]) continue;
        const own = instrumentService.getOptionsByUnderlyingAndExpiry(name, expiry);
        const [next] = own.length > 0 ? [] : instrumentService.getOptionExpiries(name);
        const listed = next ? instrumentService.getOptionsByUnderlyingAndExpiry(name, next) : own;
        strikes[key] = [...new Set(listed.map((option) => option.strike))].filter((value) => value > 0);
    }
    return strikes;
}

export class RecordingSession {
    /**
     * @param {() => object} opts.readLiveConfig the saved rules and settings of the live app; a new session starts with a copy
     * @param {(message: object) => void} opts.onMessage { state }, { ticks } or { event } for the browsers
     */
    constructor({ dir, instrumentService, historicalCandleService, readLiveConfig, onMessage }) {
        Object.assign(this, { dir, instrumentService, historicalCandleService, readLiveConfig, onMessage });
        this.worker = null;
        this.workDir = null;
        this.name = null;
        this.state = null;
        this.ticks = {};
        this.waiting = new Map(); // request id -> { resolve, reject, timer }
        this.lastId = 0;
        this.queue = Promise.resolve();
    }

    /** One start or stop after the other. */
    inTurn(task) {
        const turn = this.queue.then(task);
        this.queue = turn.catch(() => {});
        return turn;
    }

    /** What a browser gets when it connects. */
    snapshot() {
        return { state: this.state, ticks: this.ticks };
    }

    /** Opens a recording, paused at its first price. The conditions set in an open session are kept, its trades are not. */
    open(name) {
        return this.inTurn(async () => {
            const recording = await loadRecordingForReplay({
                filePath: path.join(this.dir, name),
                instrumentFor: (symbol, tick) => recordedInstrument(this.instrumentService, symbol, tick)
            }).catch((error) => { throw problem(404, error?.code === 'ENOENT' ? 'Recording not found' : error.message); });
            await addSeedBars(recording, this.historicalCandleService);
            const config = this.worker ? await this.ask({ type: 'export' }) : this.readLiveConfig();
            await this.close();
            await this.start(name, recording, config);
            return this.state;
        });
    }

    async start(name, recording, config) {
        this.workDir = await mkdtemp(path.join(os.tmpdir(), 'recording-session-'));
        const id = Date.now().toString(36);
        // The index first: at the same millisecond its price is known before those of the options.
        const legs = [...recording.indexLegs, ...recording.legs];
        const { instruments, seedHistory } = replayInstruments({ legs });
        const worker = new Worker(new URL('./recordingSessionWorker.js', import.meta.url), {
            workerData: {
                id, name, day: recording.day, ticks: ticksInOrder(legs), instruments, strikes: listedStrikes(this.instrumentService, instruments), seedHistory, config, workDir: this.workDir
            }
        });
        this.worker = worker;
        this.name = name;
        try {
            await new Promise((resolve, reject) => {
                worker.on('message', (text) => {
                    if (worker !== this.worker) return;
                    const message = JSON.parse(text);
                    if (message.type === 'ready') resolve();
                    else if (message.type === 'failed') reject(new Error(message.error));
                    else this.receive(message);
                });
                worker.once('error', reject);
                worker.once('exit', () => reject(new Error('The recording could not be opened.')));
            });
        } catch (error) {
            await this.close();
            throw error;
        }
        const ended = (error) => {
            if (worker !== this.worker) return;
            logError('The recording session stopped unexpectedly', { error: error?.stack || error?.message || String(error) });
            void this.close();
        };
        worker.once('error', ended);
        worker.once('exit', ended);
        logInfo('Recording opened for Algo 1 and Algo 2', { file: name });
    }

    receive(message) {
        if (message.type === 'answer') {
            const waiting = this.waiting.get(message.id);
            if (!waiting) return;
            this.waiting.delete(message.id);
            clearTimeout(waiting.timer);
            waiting.resolve(message.answer);
            return;
        }
        if (message.state) this.state = message.state;
        if (message.ticks) Object.assign(this.ticks, message.ticks);
        this.onMessage(message);
    }

    /** Sends a question to the worker and resolves to its answer. */
    ask(question) {
        if (!this.worker) return Promise.reject(problem(409, 'No recording is open. Choose one first.'));
        this.lastId += 1;
        const id = this.lastId;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.waiting.delete(id);
                reject(problem(504, 'The recording did not answer in time. Try again.'));
            }, ANSWER_MS);
            this.waiting.set(id, { resolve, reject, timer });
            this.worker.postMessage({ ...question, id });
        });
    }

    /** A request of the Algo 1 or the Algo 2 tab. Resolves to { statusCode, body }. */
    request({ method, url, body }) {
        if (!isSessionRoute(url)) return Promise.reject(problem(404, 'This is not possible with a recording.'));
        return this.ask({ type: 'request', method, url, body });
    }

    /** Play, pause or change the speed. */
    control({ action, speed }) {
        return this.ask({ type: 'control', action, speed });
    }

    /** The same recording from its beginning. */
    restart() {
        if (!this.name) return Promise.reject(problem(409, 'No recording is open. Choose one first.'));
        return this.open(this.name);
    }

    subscribeChart(symbol, interval) {
        this.worker?.postMessage({ type: 'subscribe', symbol, interval });
    }

    stop() {
        return this.inTurn(() => this.close());
    }

    async close() {
        const { worker, workDir } = this;
        Object.assign(this, { worker: null, workDir: null, name: null, state: null, ticks: {} });
        for (const { reject, timer } of this.waiting.values()) {
            clearTimeout(timer);
            reject(problem(409, 'The recording was closed.'));
        }
        this.waiting.clear();
        if (!worker) return;
        // Told at once: after the waiting below another recording may be open already.
        this.onMessage({ state: null });
        await worker.terminate();
        await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
}
