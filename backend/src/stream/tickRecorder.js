// Raw tick recorder for replay. Off unless TICK_RECORD=true or switched on from the
// Recorder panel (that switch is saved, so recording carries on after a server restart).
//
// One JSON line per tick, exactly as it arrived, in .data/ticks/<SYMBOL>-<IST date>.jsonl:
//   rt   receive time (local epoch ms)          et   exchange timestamp (as sent)
//   lt   last-traded timestamp (as sent)        ltp  last traded price
//   v    cumulative day volume (null if none)   q    last traded quantity
//   seq  feed sequence number                   sym / tok / ex / xt  instrument
// Every subscribed symbol is recorded. Symbols picked in the panel ("pinned") stay
// subscribed while recording, even when no chart or watchlist row shows them.
// The Replay Lab (/api/recorder/backtest) and scripts/replayTicks.js feed these files
// back through the live pipeline.
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { toEpochMs } from './candleAggregator.js';

const MAX_PINNED = 20;

const FLUSH_MS = 1_000;
const MAX_BUFFERED_LINES = 5_000;

function istDate(ms) {
    return new Date(Number(ms) + 19_800_000).toISOString().slice(0, 10);
}

function safeName(symbol) {
    return String(symbol || 'UNKNOWN').replace(/[^A-Za-z0-9._-]/g, '_');
}

const numOrNull = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
};

export class TickRecorder {
    constructor({ dir = path.join(process.cwd(), '.data', 'ticks'), enabled = false, stateFile = null } = {}) {
        this.dir = dir;
        // TICK_RECORD=true: always on, whatever the saved switch says.
        this.forcedOn = Boolean(enabled);
        this.enabled = Boolean(enabled);
        this.stateFile = stateFile;
        this.pinned = []; // [{ symbol, token, exchange }] kept subscribed while recording
        this.startedAt = this.enabled ? Date.now() : null;
        this.recordedTicks = 0; // since recording was switched on
        this.lastTickAt = null;
        this.buffers = new Map(); // file name -> lines[]
        this.buffered = 0;
        this.timer = null;
        this.writing = Promise.resolve();
        this.dirReady = null;
        this.errors = 0;
    }

    /** Restore the saved on/off switch and pinned symbols (call once at startup). */
    async loadState() {
        if (!this.stateFile) return this.getState();
        try {
            const saved = JSON.parse(await readFile(this.stateFile, 'utf8'));
            this.pinned = normalizePinned(saved?.pinned);
            if (saved?.enabled === true && !this.enabled) {
                this.enabled = true;
                this.startedAt = Number(saved.startedAt) || Date.now();
            }
        } catch {
            // nothing saved yet
        }
        return this.getState();
    }

    async persistState() {
        if (!this.stateFile) return;
        try {
            await mkdir(path.dirname(this.stateFile), { recursive: true });
            const tmp = `${this.stateFile}.${process.pid}.${Date.now()}.tmp`;
            await writeFile(tmp, JSON.stringify({
                enabled: this.enabled,
                startedAt: this.startedAt,
                pinned: this.pinned,
                updatedAt: new Date().toISOString()
            }, null, 2), 'utf8');
            await rename(tmp, this.stateFile);
        } catch {
            this.errors += 1;
        }
    }

    /**
     * Switch recording on or off (saved to disk). `pinned` (when given) replaces the symbols
     * kept subscribed while recording. Switching off writes everything buffered first.
     */
    async setEnabled(enabled, pinned = undefined) {
        const next = Boolean(enabled) || this.forcedOn;
        if (pinned !== undefined) this.pinned = normalizePinned(pinned);
        if (next && !this.enabled) {
            this.startedAt = Date.now();
            this.recordedTicks = 0;
        }
        this.enabled = next;
        if (!next) {
            this.startedAt = null;
            await this.flush();
        }
        await this.persistState();
        return this.getState();
    }

    /** Instruments to keep subscribed so their ticks are recorded (none while recording is off). */
    getPinnedInstruments() {
        return this.enabled ? this.pinned.slice() : [];
    }

    getState() {
        return {
            recording: this.enabled,
            forcedOn: this.forcedOn,
            startedAt: this.startedAt,
            recordedTicks: this.recordedTicks,
            lastTickAt: this.lastTickAt,
            pinned: this.pinned.slice(),
            buffered: this.buffered,
            errors: this.errors
        };
    }

    fileFor(symbol, ms) {
        return `${safeName(symbol)}-${istDate(ms)}.jsonl`;
    }

    /** Record one raw tick. Never throws and never blocks the tick path. */
    record(symbolRef, tick, receivedAt = Date.now()) {
        if (!this.enabled || !symbolRef?.symbol || !tick) return;
        try {
            this.recordedTicks += 1;
            this.lastTickAt = Number(receivedAt);
            const line = {
                rt: Number(receivedAt),
                et: numOrNull(tick.exchangeTimestamp),
                lt: numOrNull(tick.lastTradedTimestamp),
                ltp: numOrNull(tick.ltp),
                v: numOrNull(tick.volume),
                q: numOrNull(tick.lastTradedQty),
                seq: numOrNull(tick.sequenceNumber),
                sym: symbolRef.symbol,
                tok: String(symbolRef.token ?? ''),
                ex: symbolRef.exchange || null,
                xt: symbolRef.exchangeType ?? null
            };
            const dayMs = toEpochMs(line.et) || line.rt;
            const file = this.fileFor(symbolRef.symbol, dayMs);
            if (!this.buffers.has(file)) this.buffers.set(file, []);
            this.buffers.get(file).push(JSON.stringify(line));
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
        } catch {
            this.errors += 1;
        }
    }

    /** Write everything buffered so far. Resolves when it is on disk. */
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
            for (const [file, lines] of batch) {
                try {
                    await appendFile(path.join(this.dir, file), `${lines.join('\n')}\n`, 'utf8');
                } catch {
                    this.errors += 1;
                }
            }
        }).catch(() => {
            this.errors += 1;
        });
        return this.writing;
    }
}

function normalizePinned(list) {
    const out = [];
    const seen = new Set();
    for (const item of Array.isArray(list) ? list : []) {
        const symbol = String(item?.symbol || '').trim();
        if (!symbol || seen.has(symbol.toUpperCase())) continue;
        seen.add(symbol.toUpperCase());
        out.push({ symbol, token: String(item?.token ?? '').trim(), exchange: String(item?.exchange || '').trim().toUpperCase() || null });
        if (out.length >= MAX_PINNED) break;
    }
    return out;
}

/** Read a recorded .jsonl file (bad lines are skipped). */
export async function readTickFile(file) {
    const text = await readFile(file, 'utf8');
    const out = [];
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        try {
            const tick = JSON.parse(line);
            if (Number(tick?.ltp) > 0 && tick.sym) out.push(tick);
        } catch {
            // skip a torn last line
        }
    }
    return out;
}
