// Backend raw tick, quote, trade, exit & gap recorder for deterministic replay.
//
// Auto-records during Indian market hours (09:15-15:30 IST, Mon-Fri) when
// `autoMarketHours: true` (default in server.js), OR whenever manually toggled on
// or forced via TICK_RECORD=true. Every opened contract (option chain, CE, PE,
// chart, watchlist) is pinned and persisted to disk so recording continues
// seamlessly across browser tab closes, page refreshes, screen locks, and feed
// reconnects.
//
// One JSON line per event in .data/ticks/<SYMBOL>-<IST date>.jsonl:
//   TICK:  { type:'TICK', rt, ist, et, lt, ltp, bid, ask, oi, v, q, seq, sym, tok, ex, xt, strike, expiry, opt }
//   GAP:   { type:'GAP', rt, ist, sym, fromMs, toMs, durationMs, reason }   (never fake data!)
//   TRADE / EXIT: { type:'TRADE'|'EXIT', rt, ist, sym, strike, expiry, opt, strategyId, tradeId, side, quantity, fillPrice, triggerPrice, pnl, grossPnl, charges, netPnl, exitReason }
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { toEpochMs } from './candleAggregator.js';
import { extractBidAskFromTick } from '../services/optionStrikeService.js';
import { logError } from '../logger.js';

const MAX_PINNED = 120;
const FLUSH_MS = 1_000;
const STATE_SAVE_THROTTLE_MS = 30_000;
const MAX_BUFFERED_LINES = 5_000;
const DEFAULT_GAP_THRESHOLD_MS = 10_000;
const IST_OFFSET_MS = 19_800_000;
const MARKET_OPEN_MIN = 9 * 60 + 15; // 09:15 IST
const MARKET_CLOSE_MIN = 15 * 60 + 30; // 15:30 IST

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
        stateFile = null,
        onStatusChange = null
    } = {}) {
        this.dir = dir;
        this.forcedOn = Boolean(enabled);
        this.enabled = Boolean(enabled);
        this.autoMarketHours = Boolean(autoMarketHours);
        this.gapThresholdMs = Math.max(1_000, Number(gapThresholdMs) || DEFAULT_GAP_THRESHOLD_MS);
        this.stateFile = stateFile;
        this.onStatusChange = typeof onStatusChange === 'function' ? onStatusChange : null;
        this.pinned = []; // [{ symbol, token, exchange, exchangeType, strike, expiry, optionType }]
        this.startedAt = this.enabled ? Date.now() : null;
        this.recordedTicks = 0;
        this.recordedTrades = 0;
        this.gapsLogged = 0;
        this.lastTickAt = null;
        this.lastSavedAt = null;
        this.lastStatePersistedAt = 0;
        this.feedState = 'LIVE';
        this.disconnectStartedAt = null;
        this.lastTickBySymbol = new Map(); // sym -> ms
        this.buffers = new Map(); // file name -> lines[]
        this.buffered = 0;
        this.timer = null;
        this.marketClockTimer = null;
        this.lastClockActive = null;
        this.writing = Promise.resolve();
        this.stateWriteQueue = Promise.resolve();
        this.dirReady = null;
        this.errors = 0;
        this.lastError = null;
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

    notifyStatusChange(nowMs = Date.now()) {
        if (this.onStatusChange) {
            try {
                this.onStatusChange(this.getState(nowMs));
            } catch {
                // ignore listener failure
            }
        }
    }

    /**
     * Watches IST market-hours transitions (09:15 open & 15:30 close).
     * Fixes the bug where contracts pinned before 09:15 IST were never subscribed at market open,
     * and ensures buffered ticks are flushed immediately at 15:30 IST close.
     */
    startMarketHoursClock(onTransition = null, intervalMs = 15_000) {
        this.stopMarketHoursClock();
        this.lastClockActive = this.isActiveAt(Date.now());
        this.marketClockTimer = setInterval(() => {
            const now = Date.now();
            const active = this.isActiveAt(now);
            if (active !== this.lastClockActive) {
                this.lastClockActive = active;
                if (active) {
                    if (!this.startedAt) this.startedAt = now;
                    onTransition?.('OPEN', this.getState(now));
                } else {
                    void this.flush().finally(() => {
                        void this.persistState();
                        onTransition?.('CLOSE', this.getState(Date.now()));
                    });
                }
                this.notifyStatusChange(now);
            }
        }, Math.max(1_000, Number(intervalMs) || 15_000));
        this.marketClockTimer.unref?.();
    }

    stopMarketHoursClock() {
        if (this.marketClockTimer) {
            clearInterval(this.marketClockTimer);
            this.marketClockTimer = null;
        }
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

    persistState() {
        if (!this.stateFile) return Promise.resolve();
        this.stateWriteQueue = this.stateWriteQueue.then(async () => {
            try {
                await mkdir(path.dirname(this.stateFile), { recursive: true });
                const tmp = `${this.stateFile}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
                await writeFile(tmp, JSON.stringify({
                    enabled: this.enabled,
                    startedAt: this.startedAt,
                    lastSavedAt: this.lastSavedAt,
                    pinned: this.pinned,
                    updatedAt: new Date().toISOString()
                }, null, 2), 'utf8');
                await rename(tmp, this.stateFile);
                this.lastStatePersistedAt = Date.now();
            } catch (err) {
                this.errors += 1;
                this.lastError = err instanceof Error ? err.message : String(err);
                logError('TickRecorder failed to persist recorder-state.json', { error: this.lastError });
            }
        });
        return this.stateWriteQueue;
    }

    /**
     * Pin one or more opened contracts (option chain, CE, PE, chart, watchlist) so backend
     * recording continues even after tab close, refresh, screen lock, or WebSocket reconnect.
     * Uses LRU rotation at MAX_PINNED so newly opened views are never silently dropped.
     */
    pinContract(instrument) {
        if (!instrument?.symbol) return false;
        return this.pinContracts([instrument]) > 0;
    }

    pinContracts(instruments = []) {
        let changed = 0;
        for (const item of Array.isArray(instruments) ? instruments : []) {
            const normalized = normalizePinItem(item);
            if (!normalized) continue;
            const upper = normalized.symbol.toUpperCase();
            const existingIdx = this.pinned.findIndex((p) => p.symbol.toUpperCase() === upper);
            if (existingIdx >= 0) {
                // Refresh only non-empty metadata fields (never erase a valid token/exchange!) & move to MRU tail
                const prev = this.pinned[existingIdx];
                const merged = {
                    ...prev,
                    ...(normalized.token ? { token: normalized.token } : {}),
                    ...(normalized.exchange ? { exchange: normalized.exchange } : {}),
                    ...(normalized.exchangeType != null ? { exchangeType: normalized.exchangeType } : {}),
                    ...(normalized.strike != null ? { strike: normalized.strike } : {}),
                    ...(normalized.expiry ? { expiry: normalized.expiry } : {}),
                    ...(normalized.optionType ? { optionType: normalized.optionType } : {})
                };
                this.pinned.splice(existingIdx, 1);
                this.pinned.push(merged);
                continue;
            }
            if (this.pinned.length >= MAX_PINNED) {
                this.pinned.shift(); // Evict oldest unused pin so new views always record
            }
            this.pinned.push(normalized);
            changed += 1;
        }
        if (changed > 0) void this.persistState();
        return changed;
    }

    /**
     * Toggle manual recording. By default, any passed `pinned` list is MERGED into
     * existing pins so toggling recording on/off never wipes out already-opened option
     * chain / CE / PE / chart subscriptions (pass `{ replacePinned: true }` to overwrite).
     */
    async setEnabled(enabled, pinned = undefined, { replacePinned = false } = {}) {
        const next = Boolean(enabled) || this.forcedOn;
        if (pinned !== undefined) {
            if (replacePinned) {
                this.pinned = normalizePinned(pinned);
            } else if (Array.isArray(pinned) && pinned.length > 0) {
                this.pinContracts(pinned);
            }
        }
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
        this.notifyStatusChange();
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
            errors: this.errors,
            lastError: this.lastError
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
                        ist: istTimestamp(nowMs),
                        sym,
                        fromMs,
                        toMs: Number(nowMs),
                        durationMs: Number(nowMs) - fromMs,
                        reason: 'FEED_DISCONNECT'
                    });
                }
            }
        }
        if (upper !== prev) this.notifyStatusChange(nowMs);
    }

    /** Record a trade entry or exit event (including P&L and exit reason) alongside ticks. */
    recordTradeEvent(event, nowMs = Date.now()) {
        if (!this.isActiveAt(nowMs) || !event?.symbol) return;
        try {
            const sym = String(event.symbol).toUpperCase();
            const ts = Number(event.fillAt || event.time || nowMs);
            const side = String(event.side || 'BUY').toUpperCase();
            const pinMeta = this.pinned.find((p) => p.symbol.toUpperCase() === sym) || {};
            const { strike, expiry, opt } = extractOptionMeta({ ...pinMeta, ...event }, sym);
            this.recordedTrades += 1;
            this.enqueueLine(this.fileFor(sym, ts), {
                type: side === 'SELL' ? 'EXIT' : 'TRADE',
                rt: ts,
                ist: istTimestamp(ts),
                sym,
                strike,
                expiry,
                opt,
                strategyId: event.strategyId || null,
                tradeId: event.tradeId || null,
                side,
                quantity: numOrNull(event.quantity),
                fillPrice: event.fillPrice === 'UNKNOWN' ? 'UNKNOWN' : numOrNull(event.fillPrice ?? event.price),
                triggerPrice: numOrNull(event.triggerPrice),
                pnl: numOrNull(event.netPnl ?? event.pnl),
                grossPnl: numOrNull(event.grossPnl),
                charges: numOrNull(event.charges),
                netPnl: numOrNull(event.netPnl),
                exitReason: event.exitReason || event.reason || null
            });
        } catch (err) {
            this.errors += 1;
            this.lastError = err instanceof Error ? err.message : String(err);
            logError('TickRecorder failed to record trade event', { error: this.lastError });
        }
    }

    /** Record one raw tick (IST timestamp, strike/expiry/CE-PE, LTP, bid, ask, OI, volume). Logs gaps; never fakes data. */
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
                    ist: istTimestamp(rt),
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
            const pinMeta = this.pinned.find((p) => p.symbol.toUpperCase() === sym.toUpperCase()) || {};
            const { strike, expiry, opt } = extractOptionMeta({ ...pinMeta, ...symbolRef }, sym);
            const line = {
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
            };
            this.enqueueLine(file, line);
        } catch (err) {
            this.errors += 1;
            this.lastError = err instanceof Error ? err.message : String(err);
            logError('TickRecorder failed to enqueue tick', { error: this.lastError });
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
                } catch (err) {
                    this.errors += 1;
                    this.lastError = err instanceof Error ? err.message : String(err);
                    logError('TickRecorder disk flush failed', { file, lines: lines.length, error: this.lastError });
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
                if (this.stateFile && this.lastSavedAt - this.lastStatePersistedAt >= STATE_SAVE_THROTTLE_MS) {
                    void this.persistState();
                }
                this.notifyStatusChange(this.lastSavedAt);
            }
        }).catch((err) => {
            this.errors += 1;
            this.lastError = err instanceof Error ? err.message : String(err);
            this.dirReady = null;
            logError('TickRecorder flush chain error', { error: this.lastError });
        });
        return this.writing;
    }
}

function normalizePinItem(item) {
    const symbol = String(item?.symbol || '').trim();
    if (!symbol) return null;
    const strike = numOrNull(item?.strike ?? item?.strikePrice);
    const expiry = item?.expiry || item?.expiryDate ? String(item.expiry || item.expiryDate).trim() : null;
    const rawOpt = item?.optionType ? String(item.optionType).toUpperCase() : null;
    const opt = (rawOpt === 'CE' || rawOpt === 'PE') ? rawOpt : null;
    return {
        symbol,
        token: String(item?.token ?? '').trim(),
        exchange: String(item?.exchange || '').trim().toUpperCase() || null,
        ...(item?.exchangeType != null ? { exchangeType: item.exchangeType } : {}),
        ...(strike != null && strike > 0 ? { strike } : {}),
        ...(expiry ? { expiry } : {}),
        ...(opt ? { optionType: opt } : {})
    };
}

function normalizePinned(list) {
    const out = [];
    const seen = new Set();
    for (const item of Array.isArray(list) ? list : []) {
        const normalized = normalizePinItem(item);
        if (!normalized || seen.has(normalized.symbol.toUpperCase())) continue;
        seen.add(normalized.symbol.toUpperCase());
        out.push(normalized);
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
