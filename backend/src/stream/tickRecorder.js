// Raw tick recorder for replay. Off unless TICK_RECORD=true.
//
// One JSON line per tick, exactly as it arrived, in .data/ticks/<SYMBOL>-<IST date>.jsonl:
//   rt   receive time (local epoch ms)          et   exchange timestamp (as sent)
//   lt   last-traded timestamp (as sent)        ltp  last traded price
//   v    cumulative day volume (null if none)   q    last traded quantity
//   seq  feed sequence number                   sym / tok / ex / xt  instrument
// scripts/replayTicks.js feeds these files back through the live pipeline.
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { toEpochMs } from './candleAggregator.js';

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
    constructor({ dir = path.join(process.cwd(), '.data', 'ticks'), enabled = false } = {}) {
        this.dir = dir;
        this.enabled = Boolean(enabled);
        this.buffers = new Map(); // file name -> lines[]
        this.buffered = 0;
        this.timer = null;
        this.writing = Promise.resolve();
        this.dirReady = null;
        this.errors = 0;
    }

    fileFor(symbol, ms) {
        return `${safeName(symbol)}-${istDate(ms)}.jsonl`;
    }

    /** Record one raw tick. Never throws and never blocks the tick path. */
    record(symbolRef, tick, receivedAt = Date.now()) {
        if (!this.enabled || !symbolRef?.symbol || !tick) return;
        try {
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
