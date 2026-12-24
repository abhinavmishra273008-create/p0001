// Backend raw tick, quote, trade, exit & gap recorder for deterministic replay.
//
// Auto-records during Indian market hours (09:15-15:30 IST, Mon-Fri) when
// `autoMarketHours: true` (default in server.js), OR whenever manually toggled on
// or forced via TICK_RECORD=true. Every opened contract (option chain, CE, PE,
// chart) is pinned and persisted to disk so recording continues seamlessly across
// browser tab closes, page refreshes, and WebSocket reconnects.
//
// One JSON line per event in .data/ticks/<SYMBOL>-<IST date>.jsonl:
//   TICK:  { type:'TICK', rt, et, lt, ltp, bid, ask, oi, v, q, seq, sym, tok, ex, xt }
//   GAP:   { type:'GAP', rt, sym, fromMs, toMs, durationMs, reason }   (never fake data!)
//   TRADE / EXIT: { type:'TRADE'|'EXIT', rt, sym, strategyId, tradeId, side, quantity, fillPrice, triggerPrice, exitReason }
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { toEpochMs } from './candleAggregator.js';
import { extractBidAskFromTick } from '../services/optionStrikeService.js';

const MAX_PINNED = 60;
const FLUSH_MS = 1_000;
const MAX_BUFFERED_LINES = 5_000;
const DEFAULT_GAP_THRESHOLD_MS = 10_000;
const IST_OFFSET_MS = 19_800_000;
const MARKET_OPEN_MIN = 9 * 60 + 15; // 09:15 IST
const MARKET_CLOSE_MIN = 15 * 60 + 30; // 15:30 IST

export function istDate(ms) {
    return new Date(Number(ms) + IST_OFFSET_MS).toISOString().slice(0, 10);
}

export function isWithinIstMarketHours(ms = Date.now()) {
    const shifted = new Date(Number(ms) + IST_OFFSET_MS);
    const day = shifted.getUTCDay(); // 0=Sun .. 6=Sat
    if (day === 0 || day === 6) return false;
    const minutes = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
    return minutes >= MARKET_OPEN_MIN && minutes <= MARKET_CLOSE_MIN;
}

export function parseRecordingMeta(name, type = 'ticks') {
    const clean = String(name || '');
    if (type === 'ticks') {
        const match = /^(.+)-(\d{4}-\d{2}-\d{2})\.jsonl$/i.exec(clean);
        if (match) return { contract: match[1], date: match[2] };
        return { contract: clean.replace(/\.jsonl$/i, ''), date: null };
    }
    const snapMatch = /^(.+)-(\d{4}-\d{2}-\d{2})T.*\.json$/i.exec(clean);
    if (snapMatch) return { contract: snapMatch[1], date: snapMatch[2] };
    return { contract: clean.replace(/\.json$/i, ''), date: null };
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
    constructor({
        dir = path.join(process.cwd(), '.data', 'ticks'),
        enabled = false,
        autoMarketHours = false,
        gapThresholdMs = DEFAULT_GAP_THRESHOLD_MS,
        stateFile = null
    } = {}) {
        this.dir = dir;
        this.forcedOn = Boolean(enabled);
        this.enabled = Boolean(enabled);
        this.autoMarketHours = Boolean(autoMarketHours);
        this.gapThresholdMs = Math.max(1_000, Number(gapThresholdMs) || DEFAULT_GAP_THRESHOLD_MS);
        this.stateFile = stateFile;
        this.pinned = []; // [{ symbol, token, exchange, exchangeType }]
        this.startedAt = this.enabled ? Date.now() : null;
        this.recordedTicks = 0;
        this.recordedTrades = 0;
        this.gapsLogged = 0;
        this.lastTickAt = null;
        this.lastSavedAt = null;
        this.feedState = 'LIVE';
        this.disconnectStartedAt = null;
        this.lastTickBySymbol = new Map(); // sym -> ms
        this.buffers = new Map(); // file name -> lines[]
        this.buffered = 0;
        this.timer = null;
        this.writing = Promise.resolve();
        this.dirReady = null;
        this.errors = 0;
    }

    /** True if recording should accept events at `nowMs` (manual ON, forced ON, or 09:15-15:30 IST auto). */
    isActiveAt(nowMs = Date.now()) {
        if (this.forcedOn || this.enabled) return true;
        if (this.autoMarketHours && isWithinIstMarketHours(nowMs)) return true;
        return false;
    }

    /** User-facing status: 'Recording' | 'Reconnecting' | 'Stopped'. */
    getDisplayStatus(nowMs = Date.now()) {
        if (!this.isActiveAt(nowMs)) return 'Stopped';
        const state = String(this.feedState || 'LIVE').toUpperCase();
        if (['RECONNECTING', 'DISCONNECTED', 'STALE', 'DEGRADED', 'CONNECTING'].includes(state)) {
            return 'Reconnecting';
        }
        return 'Recording';
    }

    /** Restore the saved on/off switch and pinned contracts (call once at startup). */
    async loadState() {
        if (!this.stateFile) return this.getState();
        try {
            const saved = JSON.parse(await readFile(this.stateFile, 'utf8'));
            this.pinned = normalizePinned(saved?.pinned);
            if (saved?.enabled === true && !this.enabled) {
                this.enabled = true;
                this.startedAt = Number(saved.startedAt) || Date.now();
            }
            if (Number(saved?.lastSavedAt) > 0) this.lastSavedAt = Number(saved.lastSavedAt);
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
                lastSavedAt: this.lastSavedAt,
                pinned: this.pinned,
                updatedAt: new Date().toISOString()
            }, null, 2), 'utf8');
            await rename(tmp, this.stateFile);
        } catch {
            this.errors += 1;
        }
    }

    /**
     * Pin one or more opened contracts (option chain, CE, PE, chart) so backend recording
     * continues even after tab close, refresh, or WebSocket reconnect.
     */
    pinContract(instrument) {
        if (!instrument?.symbol) return false;
        return this.pinContracts([instrument]) > 0;
    }

    pinContracts(instruments = []) {
        let added = 0;
        const existing = new Set(this.pinned.map((p) => p.symbol.toUpperCase()));
        for (const item of Array.isArray(instruments) ? instruments : []) {
            const symbol = String(item?.symbol || '').trim();
            if (!symbol || existing.has(symbol.toUpperCase())) continue;
            if (this.pinned.length >= MAX_PINNED) break;
            existing.add(symbol.toUpperCase());
            this.pinned.push({
                symbol,
                token: String(item?.token ?? '').trim(),
                exchange: String(item?.exchange || '').trim().toUpperCase() || null,
                ...(item?.exchangeType != null ? { exchangeType: item.exchangeType } : {})
            });
            added += 1;
        }
        if (added > 0) void this.persistState();
        return added;
    }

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

    /** Instruments to keep subscribed so their ticks are recorded even with all tabs closed. */
    getPinnedInstruments(nowMs = Date.now()) {
        return this.isActiveAt(nowMs) ? this.pinned.slice() : [];
    }

    getState(nowMs = Date.now()) {
        const active = this.isActiveAt(nowMs);
        return {
            recording: active,
            manualEnabled: this.enabled,
            autoMarketHours: this.autoMarketHours,
            displayStatus: this.getDisplayStatus(nowMs),
            feedState: this.feedState,
            forcedOn: this.forcedOn,
            startedAt: this.startedAt,
            recordedTicks: this.recordedTicks,
            recordedTrades: this.recordedTrades,
            gapsLogged: this.gapsLogged,
            lastTickAt: this.lastTickAt,
            lastSavedAt: this.lastSavedAt,
            pinned: this.pinned.slice(),
            buffered: this.buffered,
            errors: this.errors
        };
    }

    fileFor(symbol, ms) {
        return `${safeName(symbol)}-${istDate(ms)}.jsonl`;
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

    /** Track feed disconnects/reconnects and log explicit GAP entries (never fake data). */
    recordFeedState(nextState, nowMs = Date.now()) {
        const upper = String(nextState || 'LIVE').toUpperCase();
        const prev = String(this.feedState || 'LIVE').toUpperCase();
        this.feedState = upper;
        const isDown = ['DISCONNECTED', 'RECONNECTING', 'STALE', 'DEGRADED'].includes(upper);
        const wasDown = ['DISCONNECTED', 'RECONNECTING', 'STALE', 'DEGRADED'].includes(prev);

        if (isDown && !this.disconnectStartedAt) {
            this.disconnectStartedAt = Number(nowMs);
        } else if (!isDown && wasDown && this.disconnectStartedAt) {
            const fromMs = this.disconnectStartedAt;
            this.disconnectStartedAt = null;
            if (this.isActiveAt(nowMs) && nowMs > fromMs) {
                const targets = new Set([
                    ...this.lastTickBySymbol.keys(),
                    ...this.pinned.map((p) => p.symbol)
                ]);
                for (const sym of targets) {
                    this.gapsLogged += 1;
                    this.enqueueLine(this.fileFor(sym, nowMs), {
                        type: 'GAP',
                        rt: Number(nowMs),
                        sym,
                        fromMs,
                        toMs: Number(nowMs),
                        durationMs: Number(nowMs) - fromMs,
                        reason: 'FEED_DISCONNECT'
                    });
                }
            }
        }
    }

    /** Record a trade entry or exit event directly alongside the contract's tick stream. */
    recordTradeEvent(event, nowMs = Date.now()) {
        if (!this.isActiveAt(nowMs) || !event?.symbol) return;
        try {
            const sym = String(event.symbol).toUpperCase();
            const ts = Number(event.fillAt || event.time || nowMs);
            const side = String(event.side || 'BUY').toUpperCase();
            this.recordedTrades += 1;
            this.enqueueLine(this.fileFor(sym, ts), {
                type: side === 'SELL' ? 'EXIT' : 'TRADE',
                rt: ts,
                sym,
                strategyId: event.strategyId || null,
                tradeId: event.tradeId || null,
                side,
                quantity: numOrNull(event.quantity),
                fillPrice: event.fillPrice === 'UNKNOWN' ? 'UNKNOWN' : numOrNull(event.fillPrice ?? event.price),
                triggerPrice: numOrNull(event.triggerPrice),
                exitReason: event.exitReason || event.reason || null
            });
        } catch {
            this.errors += 1;
        }
    }

    /** Record one raw tick (LTP, bid, ask, OI, volume). Logs gaps; never fakes data. */
    record(symbolRef, tick, receivedAt = Date.now()) {
        if (!this.isActiveAt(receivedAt) || !symbolRef?.symbol || !tick) return;
        try {
            const rt = Number(receivedAt);
            const sym = symbolRef.symbol;
            const dayMs = toEpochMs(numOrNull(tick.exchangeTimestamp)) || rt;
            const file = this.fileFor(sym, dayMs);

            // Detect inter-tick data gap and log explicitly (never interpolate!)
            const prevAt = this.lastTickBySymbol.get(sym);
            if (prevAt && rt - prevAt > this.gapThresholdMs) {
                this.gapsLogged += 1;
                this.enqueueLine(file, {
                    type: 'GAP',
                    rt,
                    sym,
                    fromMs: prevAt,
                    toMs: rt,
                    durationMs: rt - prevAt,
                    reason: 'TICK_GAP'
                });
            }
            this.lastTickBySymbol.set(sym, rt);

            this.recordedTicks += 1;
            this.lastTickAt = rt;
            const { bid, ask } = extractBidAskFromTick(tick);
            const line = {
                type: 'TICK',
                rt,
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
                xt: symbolRef.exchangeType ?? null
            };
            this.enqueueLine(file, line);
        } catch {
            this.errors += 1;
        }
    }

    /** Write everything buffered so far. Resolves when it is on disk and updates lastSavedAt. */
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
                } catch {
                    this.errors += 1;
                }
            }
            if (wrote) this.lastSavedAt = Date.now();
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
        out.push({
            symbol,
            token: String(item?.token ?? '').trim(),
            exchange: String(item?.exchange || '').trim().toUpperCase() || null,
            ...(item?.exchangeType != null ? { exchangeType: item.exchangeType } : {})
        });
        if (out.length >= MAX_PINNED) break;
    }
    return out;
}

/** Read ticks, logged gaps, and recorded trade/exit events from a .jsonl recording. */
export async function readRecordingBundle(file) {
    const text = await readFile(file, 'utf8');
    const ticks = [];
    const gaps = [];
    const trades = [];
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        try {
            const row = JSON.parse(line);
            if (row?.type === 'GAP') {
                gaps.push(row);
            } else if (row?.type === 'TRADE' || row?.type === 'EXIT') {
                trades.push(row);
            } else if (Number(row?.ltp) > 0 && row.sym) {
                ticks.push(row);
            }
        } catch {
            // skip torn line
        }
    }
    return { ticks, gaps, trades };
}

/** Read only valid tick rows from a recorded .jsonl file (gaps/trades/bad lines skipped, never faked). */
export async function readTickFile(file) {
    const { ticks } = await readRecordingBundle(file);
    return ticks;
}
