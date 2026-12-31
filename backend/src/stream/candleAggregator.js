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

// A candle is closed this long after its exchange-time end, so ticks stamped in the last
// moments of the minute that arrive a little late still count. Exchange time is followed
// through the smallest observed feed delay (clockOffsetMs), so this only covers jitter.
export const CLOSE_GRACE_MS = 250;

// The broker's own candle of a running minute may miss its last trades. It is complete this long after the minute.
const BROKER_CANDLE_DELAY_MS = 3_000;

// A minute with no tick makes no candle (no flat filler bar). Angel's historical candles
// skip such minutes too, so live bars, broker history, the chart and the automation all
// show the same gap.
export const EMPTY_MINUTE_POLICY = 'NO_CANDLE';

const istDayOf = (ms) => Math.floor((Number(ms) + 19_800_000) / 86_400_000);

/**
 * Converts a numeric value to epoch milliseconds.
 * - Second timestamps are multiplied by 1000.
 * - Millisecond timestamps are kept (fractions dropped); microsecond ones are divided by 1000.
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
 * All candles are counted from the 09:15 IST session start, same as Angel's historical candles:
 * the 10-minute ones start at 09:15, 09:25 ..., the 30-minute ones at 09:15, 09:45 ...
 */
export function getBucketTimestamp(timestampMs, interval) {
    const ms = toEpochMs(timestampMs) || Date.now();
    const timestampSec = Math.floor(ms / 1000);
    const duration = INTERVAL_SECONDS[interval] || 60;

    const istOffsetSec = 5.5 * 3600;
    const sessionStart = 9 * 3600 + 15 * 60;
    const ist = timestampSec + istOffsetSec;
    const open = Math.floor(ist / 86400) * 86400 + sessionStart;
    if (interval === 'ONE_DAY' || (interval === 'ONE_HOUR' && ist < open)) {
        return open - istOffsetSec;
    }
    return open - istOffsetSec + Math.floor((ist - open) / duration) * duration;
}

/** True when a bar starts where candles of this interval start (older caches hold others). */
export function isBucketStart(timeSec, interval) {
    return getBucketTimestamp(Number(timeSec) * 1000, interval) === Number(timeSec);
}

/** Bars of a longer interval out of one-minute bars. */
export function joinBars(bars, interval) {
    const joined = new Map();
    for (const bar of bars) {
        const time = getBucketTimestamp(bar.time * 1000, interval);
        const known = joined.get(time);
        if (!known) {
            joined.set(time, { ...bar, time });
            continue;
        }
        known.high = Math.max(known.high, bar.high);
        known.low = Math.min(known.low, bar.low);
        known.close = bar.close;
        known.volume += bar.volume;
    }
    return Array.from(joined.values());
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

    // Map of symbol -> { volume, day }: highest cumulative day volume seen (IST day)
    lastCumulativeVolume = new Map();

    // Ticks for a candle that was already closed: dropped (closed candles never change).
    lateTicksDropped = 0;

    // Map of symbol -> last seen sequenceNumber or exchangeTimestamp for duplicate protection
    lastTickSignatures = new Map();

    // Map of `${symbol}:${interval}` -> start time (sec) of the last candle closed by the clock
    lastFinalizedTime = new Map();

    // Map of `${symbol}:${interval}` -> count of history changes other than a new last bar
    // (a bar replaced, inserted or trimmed, broker history merged). Incremental indicators
    // rebuild when it changes; a bar appended at the end needs no rebuild.
    historyRevisions = new Map();

    // Map of symbol -> exchange time (ms) since when every tick was received. A candle that did not start
    // later misses its beginning: it is `partial` until the broker's candle completes it.
    watchedSince = new Map();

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
     * @param {number} receivedAt - local time the tick arrived (ms); carried on candle events
     *   so order latency can be measured from tick arrival
     */
    processTick(symbolRef, tick, receivedAt = Date.now()) {
        if (!symbolRef?.symbol || typeof tick?.ltp !== 'number' || isNaN(tick.ltp) || tick.ltp <= 0) {
            return;
        }

        const symbol = symbolRef.symbol;
        const ltp = tick.ltp;
        // Bucket by the exchange timestamp (IST minutes = epoch minutes, the offset is 5h30m).
        // The last-traded time of a quiet contract can be minutes old, so it is only a fallback.
        const tickTime = toEpochMs(tick.exchangeTimestamp)
            || toEpochMs(tick.lastTradedTimestamp)
            || receivedAt;

        // Duplicate event protection: Check sequence number & timestamp
        const tickSig = `${tick.sequenceNumber || ''}-${tickTime}-${ltp}`;
        const lastSig = this.lastTickSignatures.get(symbol);
        if (lastSig === tickSig) {
            return; // Drop duplicate event
        }
        this.lastTickSignatures.set(symbol, tickSig);

        // Volume = growth of the cumulative day volume (SmartStream modes 2/3) since the last
        // tick. Ticks are snapshots, not every trade, so the last traded quantity undercounts
        // whenever several trades happen between two ticks: it is only used when the feed
        // sends no cumulative volume. An older (out-of-order) snapshot never lowers the
        // baseline, which would count the same trades twice; a new IST day starts over.
        let incrementalVolume = 0;
        if (typeof tick.volume === 'number' && tick.volume >= 0) {
            const day = istDayOf(tickTime);
            const prev = this.lastCumulativeVolume.get(symbol);
            if (!prev || prev.day !== day) {
                this.lastCumulativeVolume.set(symbol, { volume: tick.volume, day }); // baseline only
            } else if (tick.volume > prev.volume) {
                incrementalVolume = tick.volume - prev.volume;
                prev.volume = tick.volume;
            }
        } else if (typeof tick.lastTradedQty === 'number' && tick.lastTradedQty > 0) {
            incrementalVolume = tick.lastTradedQty;
        }

        // Track local-minus-exchange time from the exchange stamp only (the last-trade time
        // of a quiet contract can be old). Smaller offsets are taken at once (less network
        // delay), larger ones only drift in, so one late packet cannot hold candles open.
        const exchangeMs = toEpochMs(tick.exchangeTimestamp);
        if (exchangeMs) {
            const offset = receivedAt - exchangeMs;
            if (Math.abs(offset) < 3_600_000) {
                if (!this.clockOffsetSeen || offset < this.clockOffsetMs) this.clockOffsetMs = offset;
                else this.clockOffsetMs += (offset - this.clockOffsetMs) * 0.1;
                this.clockOffsetSeen = true;
            }
        }

        // The first tick can carry the old time of a quiet contract, so it is not taken further back than this.
        if (!this.watchedSince.has(symbol)) this.watchedSince.set(symbol, Math.max(tickTime, receivedAt - 5_000));

        // Aggregate for each supported interval
        for (const interval of SUPPORTED_INTERVALS) {
            this.aggregateInterval(symbol, interval, ltp, incrementalVolume, tickTime, receivedAt);
        }
    }

    aggregateInterval(symbol, interval, price, incrementalVolume, tickTime, receivedAt = Date.now()) {
        const bucketTime = getBucketTimestamp(tickTime, interval);
        const key = `${symbol}:${interval}`;
        const active = this.activeCandles.get(key);
        const since = this.watchedSince.get(symbol) ?? 0;
        const partial = bucketTime * 1000 <= since;

        if (bucketTime <= (this.lastFinalizedTime.get(key) ?? -Infinity) && (!active || bucketTime < active.time)) {
            // A late tick for a candle that is already closed. Closed candles never change:
            // the rules acted on them and the chart drew them, so the tick is dropped.
            this.lateTicksDropped += 1;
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
                live: true,
                partial,
                lastUpdated: receivedAt
            };
            this.activeCandles.set(key, newCandle);
            if (partial) this.emit('candle:partial', { symbol, interval });
            this.emit('candle:update', { symbol, interval, candle: newCandle, receivedAt });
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
            active.lastUpdated = receivedAt;
            active.live = true; // a bar seeded from a broker snapshot is live-built from here on
            if (partial && !active.partial && active.completedFor !== since) {
                active.partial = true;
                this.emit('candle:partial', { symbol, interval });
            }

            if (
                active.high === prevHigh
                && active.low === prevLow
                && active.close === prevClose
                && active.volume === prevVolume
            ) {
                return;
            }

            this.emit('candle:update', { symbol, interval, candle: active, receivedAt });
        } else if (bucketTime > active.time) {
            // Bucket boundary crossed: finalize previous candle
            active.status = 'finalized';
            this.lastFinalizedTime.set(key, active.time);
            this.commitFinalizedCandle(symbol, interval, { ...active });
            this.emit('candle:final', {
                symbol, interval, candle: { ...active }, receivedAt, boundaryMs: this.bucketEndMs(active, interval), closedBy: 'tick'
            });

            // Initialize new provisional candle
            const nextCandle = {
                time: bucketTime,
                open: price,
                high: price,
                low: price,
                close: price,
                volume: incrementalVolume,
                status: 'provisional',
                live: true,
                partial,
                lastUpdated: receivedAt
            };
            this.activeCandles.set(key, nextCandle);
            if (partial) this.emit('candle:partial', { symbol, interval });
            this.emit('candle:update', { symbol, interval, candle: nextCandle, receivedAt });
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
    flushDueCandles(nowMs = Date.now(), graceMs = CLOSE_GRACE_MS) {
        const exchangeNow = nowMs - this.clockOffsetMs;
        for (const [key, active] of this.activeCandles) {
            const split = key.lastIndexOf(':');
            const symbol = key.slice(0, split);
            const interval = key.slice(split + 1);
            const boundaryMs = this.bucketEndMs(active, interval);
            if (exchangeNow < boundaryMs + graceMs) continue;
            this.activeCandles.delete(key);
            active.status = 'finalized';
            this.lastFinalizedTime.set(key, active.time);
            this.commitFinalizedCandle(symbol, interval, { ...active });
            this.emit('candle:final', { symbol, interval, candle: { ...active }, boundaryMs, closedBy: 'clock' });
        }
    }

    /** Ticks of this contract (without a name: of all) stop or were lost: the running candles miss some. */
    unwatch(symbol = null) {
        for (const [key, active] of this.activeCandles) {
            const at = key.lastIndexOf(':');
            const name = key.slice(0, at);
            if ((symbol && name !== symbol) || active.partial) continue;
            active.partial = true;
            this.emit('candle:partial', { symbol: name, interval: key.slice(at + 1) });
        }
        if (symbol) this.watchedSince.delete(symbol);
        else this.watchedSince.clear();
    }

    /** The running candle, or the one before it, misses ticks. Rules must not judge it. */
    isPartial(symbol, interval) {
        const key = `${symbol}:${interval}`;
        return Boolean(this.activeCandles.get(key)?.partial || this.candleHistory.get(key)?.at(-1)?.partial);
    }

    /** Intervals of a contract that have a candle with missing ticks. */
    partialIntervals(symbol) {
        return SUPPORTED_INTERVALS.filter((interval) => {
            const key = `${symbol}:${interval}`;
            return this.activeCandles.get(key)?.partial || this.candleHistory.get(key)?.some((bar) => bar.partial);
        });
    }

    /**
     * Complete the candles that miss ticks with the broker's candles (asked for at `fetchedAt`). A closed
     * one is replaced. The running one keeps what the ticks added since. Other candles are not touched.
     */
    completeFromBroker(symbol, interval, brokerCandles, fetchedAt) {
        const key = `${symbol}:${interval}`;
        const byTime = new Map((brokerCandles || []).map((bar) => [Number(bar.time), bar]));
        const repaired = [];
        for (const bar of (this.candleHistory.get(key) || []).filter((row) => row.partial)) {
            const full = byTime.get(Number(bar.time));
            // The broker has later candles, but none here: nobody traded then, so nothing is missing.
            if (!full && brokerCandles?.some((row) => Number(row.time) > Number(bar.time))) bar.partial = false;
            if (!full || fetchedAt < this.bucketEndMs(bar, interval) + BROKER_CANDLE_DELAY_MS) continue;
            const candle = {
                time: bar.time, open: full.open, high: full.high, low: full.low, close: full.close, volume: full.volume || 0,
                status: 'finalized', live: true, lastUpdated: Date.now()
            };
            this.commitFinalizedCandle(symbol, interval, candle);
            repaired.push(candle);
        }
        const active = this.activeCandles.get(key);
        const full = active?.partial ? byTime.get(Number(active.time)) : null;
        if (full) {
            active.open = full.open;
            active.high = Math.max(active.high, full.high);
            active.low = Math.min(active.low, full.low);
            active.volume = Math.max(active.volume, full.volume || 0);
            // The broker's candle covers the time before the first tick once that minute is over.
            const since = this.watchedSince.get(symbol);
            if (since && fetchedAt >= (Math.floor(since / 60_000) + 1) * 60_000 + BROKER_CANDLE_DELAY_MS) {
                active.partial = false;
                active.completedFor = since;
            }
        }
        if (full || repaired.length) this.emit('candle:repaired', { symbol, interval, closed: repaired });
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
            this.bumpHistoryRevision(key);
        } else {
            const appended = !history.length || candle.time > history[history.length - 1].time;
            history.push(candle);
            // Keep history sorted ascending
            history.sort((a, b) => a.time - b.time);
            if (!appended) this.bumpHistoryRevision(key);
        }

        // Keep enough bars for several sessions. One-minute history is about 375 bars per day.
        if (history.length > 2500) {
            history.splice(0, history.length - 2500);
            this.bumpHistoryRevision(key);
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

    bumpHistoryRevision(key) {
        this.historyRevisions.set(key, (this.historyRevisions.get(key) || 0) + 1);
    }

    /** Changes to this history other than a new last bar; see historyRevisions. */
    historyRevision(symbol, interval) {
        return this.historyRevisions.get(`${symbol}:${interval}`) || 0;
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
    liveBarTimes(key) {
        return new Set((this.candleHistory.get(key) || []).filter((c) => c.live).map((c) => Number(c.time)));
    }

    isLiveOwnedBar(key, time, liveTimes = null) {
        if (liveTimes?.has(Number(time))) return true;
        const active = this.activeCandles.get(key);
        if (active && Number(active.time) === Number(time)) return true;
        if (Number(this.lastFinalizedTime.get(key)) === Number(time)) return true;
        // Any bar this builder closed from ticks stays as it was closed. Broker history is
        // often fetched mid-minute and cached, so its copy of such a minute can be a partial
        // snapshot; overwriting the live bar with it would change a candle the rules already
        // acted on and the chart already drew. Broker bars only fill minutes with no live bar.
        if (liveTimes) return false;
        const bar = this.candleHistory.get(key)?.find((c) => Number(c.time) === Number(time));
        return Boolean(bar?.live);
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
        const liveTimes = this.liveBarTimes(key);
        for (const bc of brokerCandles) {
            if (this.isLiveOwnedBar(key, bc.time, liveTimes)) continue;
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
        this.bumpHistoryRevision(key);

        this.emit('reconciled', { symbol, interval, count: updatedCount });
    }

    seedFromHistory(symbol, interval, brokerCandles) {
        if (!symbol || !Array.isArray(brokerCandles) || brokerCandles.length === 0) return;
        const key = `${symbol}:${interval}`;
        let history = this.candleHistory.get(key) || [];
        const merged = new Map(history.map((candle) => [candle.time, candle]));
        const nowSec = Math.floor(Date.now() / 1000);
        const bucket = getBucketTimestamp(nowSec * 1000, interval);
        const liveTimes = this.liveBarTimes(key);
        for (const candle of brokerCandles) {
            if (!candle?.time || candle.open == null) continue;
            if (this.isLiveOwnedBar(key, candle.time, liveTimes)) continue; // ticks own the forming bar and closed live bars
            if (candle.time === bucket) continue; // the forming bar is never history
            merged.set(candle.time, { ...candle, status: candle.status || 'reconciled' });
        }
        history = Array.from(merged.values()).sort((a, b) => a.time - b.time).slice(-2500);
        this.candleHistory.set(key, history);
        this.bumpHistoryRevision(key);

        // Started mid-candle with no ticks yet: seed the forming bar from the broker once,
        // so its open is the real open. After that only ticks change it.
        const current = brokerCandles.find((c) => c?.time === bucket && c.open != null);
        if (current && !this.activeCandles.has(key) && !this.isLiveOwnedBar(key, bucket)) {
            // Not marked live yet: it becomes live-built with its first tick.
            this.activeCandles.set(key, { ...current, status: 'provisional', live: false, lastUpdated: Date.now() });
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
