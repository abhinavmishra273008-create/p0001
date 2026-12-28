// Records the live prices of the CE and PE chosen on the Algo 2 screen, from the Start button to the Stop button of the
// Replay Lab (at the latest until 15:40 IST), and the price of their index. Nothing starts by itself. Trades are not recorded.
//
// The backend records, so a closed browser does not matter. After a restart of the app the recording goes on.
//
// One recording is one file, .data/ticks/Algo2-<IST date>-<time>.jsonl, with one JSON line per event:
//   META:  { type:'META', startedAt, ist, contracts:[{ symbol, token, exchange, exchangeType, strike, expiry, optionType }], indexes:[...] }
//   TICK:  { type:'TICK', rt, ist, et, lt, ltp, bid, ask, oi, v, q, seq, sym, tok, ex, xt, strike, expiry, opt }
//   INDEX: { type:'INDEX', rt, ist, et, ltp, seq, sym, tok, ex, xt }
//   GAP:   { type:'GAP', rt, ist, sym, fromMs, toMs, durationMs, reason }   (never fake data!)
import { appendFile, mkdir, open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { toEpochMs } from './candleAggregator.js';
import { writeFileAtomic } from '../services/atomicFile.js';
import { extractBidAskFromTick } from '../services/optionStrikeService.js';
import { logError, logInfo } from '../logger.js';

const SESSION_PREFIX = 'Algo2';
const FLUSH_MS = 1_000;
const STATE_SAVE_THROTTLE_MS = 30_000;
const CONTRACT_CHECK_MS = 5_000;
const MAX_BUFFERED_LINES = 5_000;
const DEFAULT_GAP_THRESHOLD_MS = 10_000;
const IST_OFFSET_MS = 19_800_000;
const MARKET_OPEN_MIN = 9 * 60 + 15; // 09:15 IST
// The exchange closes at 15:30; prices still come until 15:40.
const RECORDING_END_MIN = 15 * 60 + 40; // 15:40 IST
// Enough of the end of a file to find the last tick of each contract.
const FILE_TAIL_BYTES = 256 * 1024;
const FILE_HEAD_BYTES = 16 * 1024;
const FEED_DOWN = ['DISCONNECTED', 'RECONNECTING', 'STALE', 'DEGRADED'];

export function istDate(ms) {
    return new Date(Number(ms) + IST_OFFSET_MS).toISOString().slice(0, 10);
}

export function istTimestamp(ms) {
    return new Date(Number(ms) + IST_OFFSET_MS).toISOString().replace('Z', '+05:30');
}

export function isWithinIstMarketHours(ms = Date.now()) {
    const shifted = new Date(Number(ms) + IST_OFFSET_MS);
    const day = shifted.getUTCDay(); // 0=Sun .. 6=Sat
    if (day === 0 || day === 6) return false;
    const minutes = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
    return minutes >= MARKET_OPEN_MIN && minutes < RECORDING_END_MIN;
}

/** Name of a recording: Algo2-<date>-<time>.jsonl, or <SYMBOL>-<date>.jsonl for the older files of one contract. */
export function parseRecordingMeta(name) {
    const clean = String(name || '');
    const match = /^(.+?)-(\d{4}-\d{2}-\d{2})(?:-(\d{2})(\d{2})(\d{2}))?\.jsonl$/i.exec(clean);
    if (!match) return { contract: clean.replace(/\.jsonl$/i, ''), date: null, time: null };
    return { contract: match[1], date: match[2], time: match[3] ? `${match[3]}:${match[4]}:${match[5]}` : null };
}

/**
 * Extract option contract metadata (strike, expiry, opt='CE'|'PE') from an
 * instrument object or fallback symbol parser (e.g. NIFTY22DEC2625750CE).
 */
export function extractOptionMeta(ref = {}, fallbackSymbol = '') {
    const symbol = String(ref?.symbol || fallbackSymbol || '').trim().toUpperCase();
    let opt = ref?.optionType ? String(ref.optionType).toUpperCase() : null;
    if (opt !== 'CE' && opt !== 'PE') {
        opt = symbol.endsWith('CE') ? 'CE' : (symbol.endsWith('PE') ? 'PE' : null);
    }
    let strike = numOrNull(ref?.strike ?? ref?.strikePrice);
    if (strike != null && strike <= 0) strike = null;
    let expiry = ref?.expiry || ref?.expiryDate ? String(ref.expiry || ref.expiryDate).trim() : null;

    if (opt && (strike == null || !expiry)) {
        // Parse standard NSE/BSE option symbol: <UNDERLYING><DDMMMYY><STRIKE><CE|PE>
        const m = /^([A-Z]+?)(\d{2}[A-Z]{3}\d{2})(\d+(?:\.\d+)?)(CE|PE)$/.exec(symbol);
        if (m) {
            if (!expiry) expiry = m[2];
            if (strike == null) strike = Number(m[3]) || null;
        }
    }
    return { strike, expiry: expiry || null, opt };
}

const numOrNull = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
};

export class TickRecorder {
    /**
     * @param {object} opts
     * @param {Function} [opts.getContracts] - gets the chart chosen on the Algo 2 screen (or null), gives its contracts and indexes: { contracts, indexes, problem },
     *   `problem` is the text for the screen when there is nothing to record
     * @param {Function} [opts.onContractsChange] - the recorded contracts changed: their prices must be subscribed
     */
    constructor({
        dir = path.join(process.cwd(), '.data', 'ticks'),
        gapThresholdMs = DEFAULT_GAP_THRESHOLD_MS,
        stateFile = null,
        getContracts = async () => ({ contracts: [], indexes: [], problem: null }),
        onStatusChange = null,
        onContractsChange = null
    } = {}) {
        this.dir = dir;
        this.gapThresholdMs = Math.max(1_000, Number(gapThresholdMs) || DEFAULT_GAP_THRESHOLD_MS);
        this.stateFile = stateFile;
        this.getContracts = getContracts;
        this.onStatusChange = onStatusChange;
        this.onContractsChange = onContractsChange;
        // The running recording: { file, startedAt, endAt, chosen, contracts, indexes, ticks, gaps }, null while nothing is recorded.
        this.session = null;
        this.lastStop = null; // { file, at, reason, ticks } of the last recording
        this.lastSavedAt = null;
        this.lastStatePersistedAt = 0;
        this.feedState = 'LIVE';
        this.disconnectStartedAt = null;
        this.lastTickBySymbol = new Map(); // sym -> ms
        this.lastTickBeforeStart = new Map(); // sym -> ms, from the file, after a restart of the app
        this.buffers = new Map(); // file name -> lines[]
        this.buffered = 0;
        this.timer = null;
        this.clock = null;
        this.lastContractCheck = 0;
        this.starting = false;
        this.writing = Promise.resolve();
        this.stateWriteQueue = Promise.resolve();
        this.dirReady = null;
        this.errors = 0;
        this.lastError = null;
    }

    isActiveAt(nowMs = Date.now()) {
        return Boolean(this.session) && nowMs < this.session.endAt;
    }

    // ---------------------------------------------------------------- start and stop

    /** The Start button, with the chart chosen on the Algo 2 screen. Throws an error with a text for the screen when nothing can be recorded now. */
    async start(chosen = null) {
        if (this.session || this.starting) throw refused('A recording is already running.', 409);
        const closed = closedText(Date.now());
        if (closed) throw refused(closed);
        this.starting = true;
        try {
            const { contracts: found, indexes, problem } = await this.getContracts(chosen);
            if (problem) throw refused(problem);
            const contracts = normalizeContracts(found);
            const now = Date.now();
            this.lastTickBySymbol.clear();
            this.lastTickBeforeStart.clear();
            this.lastContractCheck = now;
            this.session = {
                file: `${SESSION_PREFIX}-${istDate(now)}-${istTimestamp(now).slice(11, 19).replace(/:/g, '')}.jsonl`,
                startedAt: now,
                endAt: recordingEndMs(now),
                chosen,
                contracts,
                indexes: normalizeContracts(indexes),
                ticks: 0,
                gaps: 0
            };
            logInfo('Recording started', { file: this.session.file, contracts: contracts.map((c) => c.symbol) });
        } finally {
            this.starting = false;
        }
        await this.persistState();
        this.onContractsChange?.();
        this.notifyStatusChange();
        return this.getState();
    }

    /** The Stop button, and 15:40. */
    async stop(reason = 'BUTTON') {
        const { session } = this;
        if (!session) return this.getState();
        this.session = null;
        this.lastStop = { file: session.file, at: Date.now(), reason, ticks: session.ticks };
        logInfo('Recording stopped', this.lastStop);
        await this.flush();
        await this.persistState();
        this.onContractsChange?.();
        this.notifyStatusChange();
        return this.getState();
    }

    /** Stops the recording at 15:40, and finds its contracts when the index price was not known at the start. */
    startClock() {
        this.stopClock();
        this.clock = setInterval(() => {
            if (!this.session) return;
            const now = Date.now();
            if (now >= this.session.endAt) void this.stop('END_OF_DAY');
            // Once known, the contracts stay the same to the end, also when the at-the-money strike moves.
            else if (this.session.contracts.length === 0 && now - this.lastContractCheck >= CONTRACT_CHECK_MS) void this.addNewContracts(now);
        }, 1_000);
        this.clock.unref?.();
    }

    stopClock() {
        clearInterval(this.clock);
        this.clock = null;
    }

    async addNewContracts(nowMs = Date.now()) {
        this.lastContractCheck = nowMs;
        const { session } = this;
        try {
            const found = await this.getContracts(session.chosen);
            const newOf = (list, known) => normalizeContracts(list).filter((c) => !known.some(({ symbol }) => symbol === c.symbol));
            const contracts = newOf(found.contracts, session.contracts);
            const indexes = newOf(found.indexes, session.indexes);
            if (contracts.length + indexes.length === 0 || this.session !== session) return;
            session.contracts = [...session.contracts, ...contracts];
            session.indexes = [...session.indexes, ...indexes];
            logInfo('Recording: contracts added', { contracts: [...contracts, ...indexes].map((c) => c.symbol) });
            // Before the first price the file does not exist yet; its first line then names all contracts.
            if (session.ticks > 0) this.writeHeader();
            void this.persistState();
            this.onContractsChange?.();
            this.notifyStatusChange();
        } catch (error) {
            this.fail('TickRecorder could not read the contracts of Algo 2', error);
        }
    }

    /** Contracts and indexes whose prices must keep coming while the recording runs, also with the browser closed. */
    getRecordedInstruments(nowMs = Date.now()) {
        return this.isActiveAt(nowMs) ? [...this.session.contracts, ...this.session.indexes] : [];
    }

    // ---------------------------------------------------------------- status

    /** User-facing status: 'Recording' | 'Reconnecting' | 'Stopped'. */
    getDisplayStatus(nowMs = Date.now()) {
        if (!this.isActiveAt(nowMs)) return 'Stopped';
        return FEED_DOWN.includes(this.feedState) || this.feedState === 'CONNECTING' ? 'Reconnecting' : 'Recording';
    }

    getState(nowMs = Date.now()) {
        const { session } = this;
        return {
            recording: this.isActiveAt(nowMs),
            displayStatus: this.getDisplayStatus(nowMs),
            feedState: this.feedState,
            file: session?.file || null,
            startedAt: session?.startedAt || null,
            contracts: session?.contracts.map(({ symbol, optionType, strike }) => ({ symbol, opt: optionType || null, strike: strike ?? null })) || [],
            indexes: session?.indexes.map(({ symbol }) => symbol) || [],
            recordedTicks: session?.ticks || 0,
            gapsLogged: session?.gaps || 0,
            lastStop: this.lastStop,
            lastSavedAt: this.lastSavedAt,
            buffered: this.buffered,
            errors: this.errors,
            lastError: this.lastError
        };
    }

    notifyStatusChange(nowMs = Date.now()) {
        try {
            this.onStatusChange?.(this.getState(nowMs));
        } catch {
            // a screen that cannot be told must not stop the recording
        }
    }

    fail(text, error) {
        this.errors += 1;
        this.lastError = error instanceof Error ? error.message : String(error);
        logError(text, { error: this.lastError });
    }

    // ---------------------------------------------------------------- restart of the app

    /** Goes on with the recording that ran when the app stopped (call once at startup). */
    async loadState() {
        if (!this.stateFile) return this.getState();
        try {
            const saved = JSON.parse(await readFile(this.stateFile, 'utf8'));
            if (Number(saved?.lastSavedAt) > 0) this.lastSavedAt = Number(saved.lastSavedAt);
            this.lastStop = saved?.lastStop || null;
            const session = saved?.session;
            if (session?.file && Date.now() < Number(session.endAt)) {
                this.session = { ...session, contracts: normalizeContracts(session.contracts), indexes: normalizeContracts(session.indexes) };
                await this.loadLastTicks();
                logInfo('Recording goes on after a restart', { file: session.file });
            } else if (session?.file) {
                this.lastStop = { file: session.file, at: Number(session.endAt), reason: 'END_OF_DAY', ticks: session.ticks };
                await this.persistState();
            }
        } catch {
            // nothing saved yet
        }
        return this.getState();
    }

    /** The last tick of each contract in the file: the time the app was off is a gap of the recording. */
    async loadLastTicks() {
        try {
            const file = await open(path.join(this.dir, this.session.file), 'r+');
            try {
                const { size } = await file.stat();
                const length = Math.min(size, FILE_TAIL_BYTES);
                const { buffer } = await file.read(Buffer.alloc(length), 0, length, size - length);
                // A crash can cut the last line: the next one must not be joined to it.
                if (length > 0 && buffer[length - 1] !== 10) await file.write('\n', size);
                for (const line of buffer.toString('utf8').split('\n')) {
                    // The first line of the piece and the last one of a crash may be cut.
                    if (!/^{"type":"(TICK|INDEX)"/.test(line) || !line.trimEnd().endsWith('}')) continue;
                    const { sym, rt } = JSON.parse(line);
                    this.lastTickBeforeStart.set(sym, rt);
                }
            } finally {
                await file.close();
            }
        } catch (error) {
            if (error?.code === 'ENOENT') this.session.ticks = 0; // stopped before the first price was saved
            else this.fail('TickRecorder could not read the last ticks of the recording', error);
        }
    }

    persistState() {
        if (!this.stateFile) return Promise.resolve();
        this.stateWriteQueue = this.stateWriteQueue.then(async () => {
            try {
                await writeFileAtomic(this.stateFile, JSON.stringify({
                    session: this.session,
                    lastStop: this.lastStop,
                    lastSavedAt: this.lastSavedAt,
                    updatedAt: new Date().toISOString()
                }, null, 2));
                this.lastStatePersistedAt = Date.now();
            } catch (error) {
                this.fail('TickRecorder failed to persist recorder-state.json', error);
            }
        });
        return this.stateWriteQueue;
    }

    // ---------------------------------------------------------------- lines of the file

    /** The first line of a recording: which contracts it holds. Written again when one is added. */
    writeHeader() {
        const { file, startedAt, contracts, indexes } = this.session;
        this.enqueueLine(file, { type: 'META', startedAt, ist: istTimestamp(startedAt), contracts, indexes });
    }

    enqueueLine(file, payload) {
        if (!this.buffers.has(file)) this.buffers.set(file, []);
        this.buffers.get(file).push(JSON.stringify(payload));
        this.buffered += 1;
        if (this.buffered >= MAX_BUFFERED_LINES) {
            void this.flush();
        } else if (!this.timer) {
            this.timer = setTimeout(() => {
                this.timer = null;
                void this.flush();
            }, FLUSH_MS);
            this.timer.unref?.();
        }
    }

    writeGap(sym, fromMs, toMs, reason) {
        this.session.gaps += 1;
        this.enqueueLine(this.session.file, { type: 'GAP', rt: toMs, ist: istTimestamp(toMs), sym, fromMs, toMs, durationMs: toMs - fromMs, reason });
        // The next gap starts here.
        this.lastTickBySymbol.set(sym, toMs);
        this.lastTickBeforeStart.delete(sym);
    }

    /** A time without a connection is written as a gap (never fake data). */
    recordFeedState(nextState, nowMs = Date.now()) {
        const next = String(nextState || 'LIVE').toUpperCase();
        const prev = this.feedState;
        this.feedState = next;
        if (FEED_DOWN.includes(next)) {
            this.disconnectStartedAt ??= nowMs;
        } else if (this.disconnectStartedAt) {
            const downSince = this.disconnectStartedAt;
            this.disconnectStartedAt = null;
            if (this.isActiveAt(nowMs) && this.session.ticks > 0) {
                for (const { symbol } of [...this.session.contracts, ...this.session.indexes]) {
                    const before = this.lastTickBeforeStart.get(symbol);
                    const last = before || this.lastTickBySymbol.get(symbol);
                    if (last) this.writeGap(symbol, Math.min(last, downSince), nowMs, before ? 'APP_RESTART' : 'FEED_DISCONNECT');
                }
            }
        }
        if (next !== prev) this.notifyStatusChange(nowMs);
    }

    /** One live price. Only those of the recorded contracts and their index are kept, from Start to Stop. */
    record(symbolRef, tick, receivedAt = Date.now()) {
        const rt = Number(receivedAt);
        if (!tick || !this.isActiveAt(rt) || rt < this.session.startedAt) return;
        const { contracts, indexes } = this.session;
        const named = (c) => c.symbol === symbolRef?.symbol;
        const contract = contracts.find(named);
        // The first line of the file names the contracts, so the index waits until they are known.
        const index = contract || contracts.length === 0 ? null : indexes.find(named);
        if (!contract && !index) return;
        try {
            // The first message after a subscription can carry the last price of an earlier day.
            const exchangeMs = toEpochMs(numOrNull(tick.exchangeTimestamp));
            if (exchangeMs && istDate(exchangeMs) !== istDate(rt)) return;
            if (this.session.ticks === 0) this.writeHeader();

            const sym = symbolRef.symbol;
            const before = this.lastTickBeforeStart.get(sym);
            const last = before || this.lastTickBySymbol.get(sym);
            if (last && rt - last > this.gapThresholdMs) this.writeGap(sym, last, rt, before ? 'APP_RESTART' : 'TICK_GAP');
            this.lastTickBeforeStart.delete(sym);
            this.lastTickBySymbol.set(sym, rt);

            this.session.ticks += 1;
            if (index) {
                this.enqueueLine(this.session.file, {
                    type: 'INDEX',
                    rt,
                    ist: istTimestamp(rt),
                    et: numOrNull(tick.exchangeTimestamp),
                    ltp: numOrNull(tick.ltp),
                    seq: numOrNull(tick.sequenceNumber),
                    sym,
                    tok: String(symbolRef.token ?? ''),
                    ex: symbolRef.exchange || null,
                    xt: symbolRef.exchangeType ?? null
                });
                return;
            }
            const { bid, ask } = extractBidAskFromTick(tick);
            const { strike, expiry, opt } = extractOptionMeta(contract, sym);
            this.enqueueLine(this.session.file, {
                type: 'TICK',
                rt,
                ist: istTimestamp(rt),
                et: numOrNull(tick.exchangeTimestamp),
                lt: numOrNull(tick.lastTradedTimestamp),
                ltp: numOrNull(tick.ltp),
                bid: bid > 0 ? bid : numOrNull(tick.bid),
                ask: ask > 0 ? ask : numOrNull(tick.ask),
                oi: numOrNull(tick.openInterest ?? tick.oi),
                v: numOrNull(tick.volume),
                q: numOrNull(tick.lastTradedQty),
                seq: numOrNull(tick.sequenceNumber),
                sym,
                tok: String(symbolRef.token ?? ''),
                ex: symbolRef.exchange || null,
                xt: symbolRef.exchangeType ?? null,
                strike,
                expiry,
                opt
            });
        } catch (error) {
            this.fail('TickRecorder failed to enqueue tick', error);
        }
    }

    /** Write everything buffered so far in small batches. Logs & re-queues on disk write failure. */
    flush() {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        const batch = this.buffers;
        this.buffers = new Map();
        this.buffered = 0;
        this.writing = this.writing.then(async () => {
            if (batch.size === 0) return;
            if (!this.dirReady) this.dirReady = mkdir(this.dir, { recursive: true });
            await this.dirReady;
            let wrote = false;
            for (const [file, lines] of batch) {
                try {
                    await appendFile(path.join(this.dir, file), `${lines.join('\n')}\n`, 'utf8');
                    wrote = true;
                } catch (error) {
                    this.fail(`TickRecorder disk flush failed (${lines.length} lines of ${file})`, error);
                    // Re-queue failed batch (bounded) so transient lock errors do not silently drop ticks
                    if (this.buffered + lines.length <= MAX_BUFFERED_LINES) {
                        const existing = this.buffers.get(file) || [];
                        this.buffers.set(file, [...lines, ...existing]);
                        this.buffered += lines.length;
                    }
                }
            }
            if (wrote) {
                this.lastError = null;
                this.lastSavedAt = Date.now();
                if (this.lastSavedAt - this.lastStatePersistedAt >= STATE_SAVE_THROTTLE_MS) void this.persistState();
                this.notifyStatusChange(this.lastSavedAt);
            }
        }).catch((error) => {
            this.dirReady = null;
            this.fail('TickRecorder flush chain error', error);
        });
        return this.writing;
    }
}

function refused(text, statusCode = 400) {
    return Object.assign(new Error(text), { statusCode });
}

/** Today's 15:40 IST. */
function recordingEndMs(nowMs) {
    return Date.parse(`${istDate(nowMs)}T00:00:00Z`) - IST_OFFSET_MS + RECORDING_END_MIN * 60_000;
}

/** Why nothing can be recorded at this time, '' when it can. Before 09:15 the recording waits for the first price. */
function closedText(nowMs) {
    const day = new Date(nowMs + IST_OFFSET_MS).getUTCDay();
    if (day === 0 || day === 6) return 'The market is closed today (weekend). Start the recording on a trading day.';
    if (nowMs >= recordingEndMs(nowMs)) return 'The market is closed for today. Recording is possible until 15:40 IST.';
    return '';
}

export function normalizeContracts(list) {
    const out = new Map();
    for (const item of Array.isArray(list) ? list : []) {
        const symbol = String(item?.symbol || '').trim();
        if (!symbol || out.has(symbol)) continue;
        const { strike, expiry, opt } = extractOptionMeta(item, symbol);
        out.set(symbol, {
            symbol,
            token: String(item.token ?? '').trim(),
            exchange: String(item.exchange || '').trim().toUpperCase() || null,
            exchangeType: item.exchangeType ?? null,
            strike,
            expiry,
            optionType: opt
        });
    }
    return [...out.values()];
}

/** The contracts a recording names in its first line; [] for the older files of one contract. */
export async function readRecordingContracts(filePath) {
    const file = await open(filePath, 'r');
    try {
        const { buffer, bytesRead } = await file.read(Buffer.alloc(FILE_HEAD_BYTES), 0, FILE_HEAD_BYTES, 0);
        const line = buffer.toString('utf8', 0, bytesRead).split('\n')[0];
        return line.startsWith('{"type":"META"') ? JSON.parse(line).contracts || [] : [];
    } catch {
        return [];
    } finally {
        await file.close();
    }
}

/** Ticks of the contracts, prices of the index and logged gaps of a .jsonl recording. */
export async function readRecordingBundle(file) {
    const text = await readFile(file, 'utf8');
    const ticks = [];
    const indexTicks = [];
    const gaps = [];
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        try {
            const row = JSON.parse(line);
            if (row?.type === 'GAP') gaps.push(row);
            else if (row?.type === 'INDEX' && Number(row.ltp) > 0 && row.sym) indexTicks.push(row);
            // Older files also hold trades (TRADE, EXIT): they are left out.
            else if ((row?.type ?? 'TICK') === 'TICK' && Number(row?.ltp) > 0 && row.sym) ticks.push(row);
        } catch {
            // skip torn line
        }
    }
    return { ticks, indexTicks, gaps };
}

/** Read only valid tick rows from a recorded .jsonl file (gaps/bad lines skipped, never faked). */
export async function readTickFile(file) {
    const { ticks } = await readRecordingBundle(file);
    return ticks;
}
