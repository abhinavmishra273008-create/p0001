import EventEmitter from 'node:events';
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const INTERVAL_SECONDS = {
    ONE_MINUTE: 60,
    TWO_MINUTE: 120,
    THREE_MINUTE: 180,
    FIVE_MINUTE: 300,
    TEN_MINUTE: 600,
    FIFTEEN_MINUTE: 900,
    THIRTY_MINUTE: 1800,
    ONE_HOUR: 3600,
    ONE_DAY: 86400
};

export const SUPPORTED_INTERVALS = Object.keys(INTERVAL_SECONDS);

/**
 * Converts a numeric value to epoch milliseconds.
 * - Second timestamps are multiplied by 1000.
 * - Millisecond timestamps are floored to seconds.
 * - Invalid or non-finite values return 0.
 */
export function toEpochMs(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    if (n < 1e11) return Math.floor(n * 1000);
    if (n > 1e14) return Math.floor(n / 1000);
    return Math.floor(n);
}

/**
 * Calculates aligned bucket timestamp (in Unix seconds) for a given interval.
 * Intraday 1m/5m/15m align to epoch, which matches IST clock minutes.
 * 1h and 1D align to the 09:15 IST session, same as Angel historical candles.
 */
export function getBucketTimestamp(timestampMs, interval) {
    const ms = toEpochMs(timestampMs) || Date.now();
    const timestampSec = Math.floor(ms / 1000);
    const duration = INTERVAL_SECONDS[interval] || 60;

    if (interval === 'ONE_DAY' || interval === 'ONE_HOUR') {
        const istOffsetSec = 5.5 * 3600;
        const sessionStart = 9 * 3600 + 15 * 60;
        const ist = timestampSec + istOffsetSec;
        const open = Math.floor(ist / 86400) * 86400 + sessionStart;
        if (interval === 'ONE_DAY' || ist < open) {
            return open - istOffsetSec;
        }
        const sinceOpen = ist - open;
        return open - istOffsetSec + Math.floor(sinceOpen / duration) * duration;
    }

    return Math.floor(timestampSec / duration) * duration;
}

/**
 * CandleAggregator manages live OHLCV aggregation across multiple timeframes.
 * It produces:
 * - provisional candles: currently forming during the active bucket.
 * - finalized candles: completed when a new bucket starts or timer flushes.
 * - reconciled candles: verified against broker historical data.
 */
export class CandleAggregator extends EventEmitter {
    // Map of `${symbol}:${interval}` -> active provisional candle
    activeCandles = new Map();

    // Map of `${symbol}:${interval}` -> Array of recent finalized candles (ring buffer, max 500)
    candleHistory = new Map();

    // Map of symbol -> last seen cumulative broker volume
    lastCumulativeVolume = new Map();

    // Map of symbol -> last seen sequenceNumber or exchangeTimestamp for duplicate protection
    lastTickSignatures = new Map();

    // Map of `${symbol}:${interval}` -> start time (sec) of the last candle closed by the clock
    lastFinalizedTime = new Map();

    // Local clock minus exchange tick time (ms), so the close clock follows exchange time.
    clockOffsetMs = 0;
    clockOffsetSeen = false;
    closeClock = null;

    storageDir;
    persistTimer = null;
    persistQueue = Promise.resolve();

    constructor(storageDir = null) {
        super();
        this.storageDir = storageDir || path.join(process.cwd(), '.cache', 'candles');
    }

    async init() {
        try {
            await mkdir(this.storageDir, { recursive: true });
        } catch {
            // ignore
        }
    }

    /**
     * Process an incoming tick from SmartStream
     * @param {Object} symbolRef - { symbol, token, exchange }
     * @param {Object} tick - decoded tick packet from parser
     */
    processTick(symbolRef, tick) {
        if (!symbolRef?.symbol || typeof tick?.ltp !== 'number' || isNaN(tick.ltp) || tick.ltp <= 0) {
            return;
        }

        const symbol = symbolRef.symbol;
        const ltp = tick.ltp;
        const tickTime = toEpochMs(tick.exchangeTimestamp)
            || toEpochMs(tick.lastTradedTimestamp)
            || Date.now();

        // Duplicate event protection: Check sequence number & timestamp
        const tickSig = `${tick.sequenceNumber || ''}-${tickTime}-${ltp}`;
        const lastSig = this.lastTickSignatures.get(symbol);
        if (lastSig === tickSig) {
            return; // Drop duplicate event
        }
        this.lastTickSignatures.set(symbol, tickSig);

        // Volume calculation:
        // SmartStream mode 2 and 3 provide cumulative daily volume in tick.volume
        // We compute incremental delta volume between consecutive ticks to avoid summing cumulative snapshots.
        let incrementalVolume = 0;
        if (typeof tick.lastTradedQty === 'number' && tick.lastTradedQty > 0) {
            incrementalVolume = tick.lastTradedQty;
        } else if (typeof tick.volume === 'number' && tick.volume >= 0) {
            const prevCumulative = this.lastCumulativeVolume.get(symbol);
            if (prevCumulative !== undefined && tick.volume >= prevCumulative) {
                incrementalVolume = tick.volume - prevCumulative;
            } else if (prevCumulative === undefined) {
                // First tick in session, initialize baseline without adding whole day's volume to 1 tick
                incrementalVolume = 0;
            }
            this.lastCumulativeVolume.set(symbol, tick.volume);
        }

        // Track local-minus-exchange time from the exchange stamp only (the last-trade time
        // of a quiet contract can be old). Smaller offsets are taken at once (less network
        // delay), larger ones only drift in, so one late packet cannot hold candles open.
        const exchangeMs = toEpochMs(tick.exchangeTimestamp);
        if (exchangeMs) {
            const offset = Date.now() - exchangeMs;
            if (Math.abs(offset) < 3_600_000) {
                if (!this.clockOffsetSeen || offset < this.clockOffsetMs) this.clockOffsetMs = offset;
                else this.clockOffsetMs += (offset - this.clockOffsetMs) * 0.1;
                this.clockOffsetSeen = true;
            }
        }

        // Aggregate for each supported interval
        for (const interval of SUPPORTED_INTERVALS) {
            this.aggregateInterval(symbol, interval, ltp, incrementalVolume, tickTime);
        }
    }

    aggregateInterval(symbol, interval, price, incrementalVolume, tickTime) {
        const bucketTime = getBucketTimestamp(tickTime, interval);
        const key = `${symbol}:${interval}`;
        const active = this.activeCandles.get(key);

        if (!active && bucketTime <= (this.lastFinalizedTime.get(key) ?? -Infinity)) {
            // A late tick for a candle the clock already closed: fold it into history
            // without re-signalling, so the closed bar stays the one rules acted on.
            const bar = this.candleHistory.get(key)?.find((c) => c.time === bucketTime);
            if (bar) {
                bar.high = Math.max(bar.high, price);
                bar.low = Math.min(bar.low, price);
                bar.close = price;
                bar.volume += incrementalVolume;
            }
            return;
        }

        if (!active) {
            // Start a new provisional candle
            const newCandle = {
                time: bucketTime,
                open: price,
                high: price,
                low: price,
                close: price,
                volume: incrementalVolume,
                status: 'provisional',
                lastUpdated: Date.now()
            };
            this.activeCandles.set(key, newCandle);
            this.emit('candle:update', { symbol, interval, candle: newCandle });
            return;
        }

        if (bucketTime === active.time) {
            const prevHigh = active.high;
            const prevLow = active.low;
            const prevClose = active.close;
            const prevVolume = active.volume;
            // Update existing provisional candle
            active.high = Math.max(active.high, price);
            active.low = Math.min(active.low, price);
            active.close = price;
            active.volume += incrementalVolume;
            active.lastUpdated = Date.now();

            if (
                active.high === prevHigh
                && active.low === prevLow
                && active.close === prevClose
                && active.volume === prevVolume
            ) {
                return;
            }

            this.emit('candle:update', { symbol, interval, candle: active });
        } else if (bucketTime > active.time) {
            // Bucket boundary crossed: finalize previous candle
            active.status = 'finalized';
            this.commitFinalizedCandle(symbol, interval, { ...active });
            this.emit('candle:final', { symbol, interval, candle: { ...active } });

            // Initialize new provisional candle
            const nextCandle = {
                time: bucketTime,
                open: price,
                high: price,
                low: price,
                close: price,
                volume: incrementalVolume,
                status: 'provisional',
                lastUpdated: Date.now()
            };
            this.activeCandles.set(key, nextCandle);
            this.emit('candle:update', { symbol, interval, candle: nextCandle });
        }
        // If bucketTime < active.time (out of order older tick), ignore to preserve strictly forward monotonic series
    }

    /** Bucket end (ms) of an intraday candle; daily bars are closed by the next session's tick. */
    bucketEndMs(candle, interval) {
        if (interval === 'ONE_DAY') return Infinity;
        return (Number(candle.time) + (INTERVAL_SECONDS[interval] || 60)) * 1000;
    }

    /**
     * Close every candle whose time is up, on the clock, instead of waiting for the
     * next candle's first tick (which can come seconds or minutes later on a quiet
     * contract). Candle-close rules then act at the exact close.
     */
    flushDueCandles(nowMs = Date.now(), graceMs = 250) {
        const exchangeNow = nowMs - this.clockOffsetMs;
        for (const [key, active] of this.activeCandles) {
            const split = key.lastIndexOf(':');
            const symbol = key.slice(0, split);
            const interval = key.slice(split + 1);
            if (exchangeNow < this.bucketEndMs(active, interval) + graceMs) continue;
            this.activeCandles.delete(key);
            active.status = 'finalized';
            this.lastFinalizedTime.set(key, active.time);
            this.commitFinalizedCandle(symbol, interval, { ...active });
            this.emit('candle:final', { symbol, interval, candle: { ...active } });
        }
    }

    startCloseClock(intervalMs = 100) {
        if (this.closeClock) return;
        this.closeClock = setInterval(() => this.flushDueCandles(), intervalMs);
        this.closeClock.unref?.();
    }

    stopCloseClock() {
        if (this.closeClock) clearInterval(this.closeClock);
        this.closeClock = null;
    }

    commitFinalizedCandle(symbol, interval, candle) {
        const key = `${symbol}:${interval}`;
        let history = this.candleHistory.get(key);
        if (!history) {
            history = [];
            this.candleHistory.set(key, history);
        }

        // Insert / replace by timestamp (idempotent write)
        const existingIdx = history.findIndex((c) => c.time === candle.time);
        if (existingIdx >= 0) {
            history[existingIdx] = candle;
        } else {
            history.push(candle);
            // Keep history sorted ascending
            history.sort((a, b) => a.time - b.time);
        }

        // Keep enough bars for several sessions. One-minute history is about 375 bars per day.
        if (history.length > 2500) {
            history.splice(0, history.length - 2500);
        }
        void this.persistLiveCandle(symbol, interval, candle);
    }

    /**
     * Get latest active provisional candle for symbol and interval
     */
    getActiveCandle(symbol, interval) {
        return this.activeCandles.get(`${symbol}:${interval}`) || null;
    }

    /**
     * Get in-memory history of finalized candles
     */
    getHistory(symbol, interval) {
        return this.candleHistory.get(`${symbol}:${interval}`) || [];
    }

    /**
     * Reconcile local candles with broker historical data.
     * Replaces local candles for matching timestamps with broker-verified values.
     */
    /**
     * True when `time` is the bar live ticks are building (or the clock just closed).
     * Broker history is a snapshot from when it was fetched; letting it overwrite that
     * bar wipes the real high / low mid-candle and fakes candle signals (e.g. a stale
     * open = high = low snapshot turns the next down tick into a "no-wick red" candle).
     */
    isLiveOwnedBar(key, time) {
        const active = this.activeCandles.get(key);
        if (active && Number(active.time) === Number(time)) return true;
        return Number(this.lastFinalizedTime.get(key)) === Number(time);
    }

    reconcileWithBroker(symbol, interval, brokerCandles) {
        if (!Array.isArray(brokerCandles) || brokerCandles.length === 0) {
            return;
        }

        const key = `${symbol}:${interval}`;
        let history = this.candleHistory.get(key);
        if (!history) {
            history = [];
            this.candleHistory.set(key, history);
        }

        const historyMap = new Map(history.map((c) => [c.time, c]));

        let updatedCount = 0;
        for (const bc of brokerCandles) {
            if (this.isLiveOwnedBar(key, bc.time)) continue;
            const reconciledCandle = {
                time: bc.time,
                open: bc.open,
                high: bc.high,
                low: bc.low,
                close: bc.close,
                volume: bc.volume || 0,
                status: 'reconciled'
            };
            historyMap.set(bc.time, reconciledCandle);
            updatedCount += 1;
        }

        // Reconstruct sorted history
        const merged = Array.from(historyMap.values()).sort((a, b) => a.time - b.time);
        this.candleHistory.set(key, merged.slice(-2500));

        this.emit('reconciled', { symbol, interval, count: updatedCount });
    }

    seedFromHistory(symbol, interval, brokerCandles) {
        if (!symbol || !Array.isArray(brokerCandles) || brokerCandles.length === 0) return;
        const key = `${symbol}:${interval}`;
        let history = this.candleHistory.get(key) || [];
        const merged = new Map(history.map((candle) => [candle.time, candle]));
        const nowSec = Math.floor(Date.now() / 1000);
        const bucket = getBucketTimestamp(nowSec * 1000, interval);
        for (const candle of brokerCandles) {
            if (!candle?.time || candle.open == null) continue;
            if (this.isLiveOwnedBar(key, candle.time)) continue; // ticks own the forming bar
            if (candle.time === bucket) continue; // the forming bar is never history
            merged.set(candle.time, { ...candle, status: candle.status || 'reconciled' });
        }
        history = Array.from(merged.values()).sort((a, b) => a.time - b.time).slice(-2500);
        this.candleHistory.set(key, history);

        // Started mid-candle with no ticks yet: seed the forming bar from the broker once,
        // so its open is the real open. After that only ticks change it.
        const current = brokerCandles.find((c) => c?.time === bucket && c.open != null);
        if (current && !this.activeCandles.has(key) && !this.isLiveOwnedBar(key, bucket)) {
            this.activeCandles.set(key, { ...current, status: 'provisional', lastUpdated: Date.now() });
        }
    }

    async persistLiveCandle(symbol, interval, candle) {
        const safeSymbol = String(symbol).replace(/[^a-z0-9_-]/gi, '_').toUpperCase();
        const filePath = path.join(this.storageDir, `${safeSymbol}-${interval}.json`);
        const tempPath = `${filePath}.${process.pid}.tmp`;
        const operation = this.persistQueue.catch(() => {}).then(async () => {
            await mkdir(this.storageDir, { recursive: true });
            let existing = [];
            try {
                const parsed = JSON.parse(await readFile(filePath, 'utf8'));
                existing = Array.isArray(parsed?.candles) ? parsed.candles : [];
            } catch {
                existing = [];
            }
            const map = new Map(existing.map((item) => [item.time, item]));
            map.set(candle.time, candle);
            const candles = Array.from(map.values()).sort((a, b) => a.time - b.time).slice(-2500);
            await writeFile(tempPath, JSON.stringify({ symbol, interval, updatedAt: Date.now(), candles }, null, 2), { mode: 0o600 });
            await rename(tempPath, filePath);
        });
        this.persistQueue = operation.catch(() => {});
        await operation;
    }
}
