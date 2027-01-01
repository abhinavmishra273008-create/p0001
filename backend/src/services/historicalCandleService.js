import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { logError, logInfo, logWarn } from '../logger.js';
import { brokerCall, BROKER_PRIORITY, isBrokerRateLimit } from '../broker/angelRateGate.js';
import { angelHeaders } from '../broker/angelHttp.js';
import { LATEST_END, LATEST_END_MCX, minutesOf } from '../accounts/ruleSchedule.js';
import { getBucketTimestamp, isBucketStart } from '../stream/candleAggregator.js';

const HISTORY_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../.cache/candle-history');
const ANGEL_CANDLE_URL = 'https://apiconnect.angelone.in/rest/secure/angelbroking/historical/v1/getCandleData';
const LOOKBACK_DAYS = {
    ONE_MINUTE: 5,
    TWO_MINUTE: 5,
    THREE_MINUTE: 10,
    FIVE_MINUTE: 20,
    TEN_MINUTE: 40,
    FIFTEEN_MINUTE: 60,
    THIRTY_MINUTE: 120,
    ONE_HOUR: 120,
    ONE_DAY: 365
};
const CHUNK_DAYS = {
    ONE_MINUTE: 5,
    TWO_MINUTE: 5,
    THREE_MINUTE: 10,
    FIVE_MINUTE: 20,
    TEN_MINUTE: 30,
    FIFTEEN_MINUTE: 30,
    THIRTY_MINUTE: 60,
    ONE_HOUR: 120,
    ONE_DAY: 365
};
const CHART_LIMIT = {
    ONE_MINUTE: 2000,
    TWO_MINUTE: 2000,
    THREE_MINUTE: 2000,
    FIVE_MINUTE: 2000,
    TEN_MINUTE: 2000,
    FIFTEEN_MINUTE: 2000,
    THIRTY_MINUTE: 2000,
    ONE_HOUR: 2000,
    ONE_DAY: 1000
};

function istParts(date) {
    const formatter = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Kolkata',
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
    });
    return Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
}

export function istDay(date = new Date()) {
    const map = istParts(date);
    return `${map.year}-${map.month}-${map.day}`;
}

export function formatIstDate(date) {
    const map = istParts(date);
    const hour = map.hour === '24' ? '00' : map.hour;
    return `${map.year}-${map.month}-${map.day} ${hour}:${map.minute}`;
}

export function mergeCandles(...groups) {
    const byTime = new Map();
    for (const group of groups) {
        if (!Array.isArray(group)) continue;
        for (const row of group) {
            const time = Number(row?.time);
            if (!Number.isFinite(time) || time <= 0) continue;
            const open = Number(row.open);
            const high = Number(row.high);
            const low = Number(row.low);
            const close = Number(row.close);
            if (![open, high, low, close].every(Number.isFinite)) continue;
            byTime.set(time, {
                time,
                open,
                high: Math.max(high, open, close),
                low: Math.min(low, open, close),
                close,
                volume: Number.isFinite(Number(row.volume)) ? Number(row.volume) : 0,
                status: row.status || 'finalized'
            });
        }
    }
    return Array.from(byTime.values()).sort((a, b) => a.time - b.time).slice(-2500);
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const PROCESS_STARTED_AT = Date.now();
const FETCH_TIMEOUT_MS = 15_000;
const FAILED_CHUNK_RETRY_MS = 2 * 60_000;
const TODAY_REFRESH_THROTTLE_MS = 2 * 60_000;
const COOLDOWN_BASE_MS = 5_000;
const COOLDOWN_MAX_MS = 30_000;
// Escalation resets after a quiet minute (see AngelRateGate STRIKE_DECAY_MS).
const COOLDOWN_DECAY_MS = 60_000;
// Candles that miss ticks are completed with the broker's: this long after the minute is over, and so often.
const REPAIR_DELAY_MS = 4_000;
const REPAIR_ATTEMPTS = 5;
// Nobody has traded a contract for this long: asking the broker again cannot complete its candles.
const QUIET_MS = 15 * 60_000;
const INTERVAL_SECONDS = {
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

/** True while the exchange session for this segment is open (IST, Mon-Fri). */
export function isMarketOpen(exchange = 'NSE', now = new Date()) {
    const ist = new Date(now.getTime() + IST_OFFSET_MS);
    const day = ist.getUTCDay();
    if (day === 0 || day === 6) return false;
    const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
    const ex = String(exchange || '').toUpperCase();
    if (ex === 'MCX' || ex === 'NCDEX') return minutes >= 9 * 60 && minutes < minutesOf(LATEST_END_MCX);
    return minutes >= 9 * 60 + 15 && minutes < minutesOf(LATEST_END);
}

function isNoDataError(message) {
    return /no data/i.test(String(message || ''));
}

export function istMidnightMs(date = new Date()) {
    const map = istParts(date);
    return Date.UTC(Number(map.year), Number(map.month) - 1, Number(map.day)) - IST_OFFSET_MS;
}

export function historyChunks(interval, now = new Date()) {
    const totalDays = LOOKBACK_DAYS[interval] || 5;
    const chunkDays = Math.max(1, CHUNK_DAYS[interval] || 1);
    const todayStart = istMidnightMs(now);
    const intraday = interval !== 'ONE_DAY';
    const chunks = [];
    for (let offset = 0; offset < totalDays; offset += chunkDays) {
        const daysInChunk = Math.min(chunkDays, totalDays - offset);
        const firstDay = todayStart - (offset + daysInChunk - 1) * 86400000;
        const lastDay = todayStart - offset * 86400000;
        const start = intraday ? firstDay + (9 * 60 + 15) * 60 * 1000 : firstDay;
        const sessionEnd = intraday
            ? lastDay + (15 * 60 + 30) * 60 * 1000
            : lastDay + 86400000 - 60 * 1000;
        const end = Math.min(now.getTime(), sessionEnd);
        if (end <= start) continue;
        chunks.push({
            id: istDay(new Date(firstDay + IST_OFFSET_MS)),
            fromdate: formatIstDate(new Date(start)),
            todate: formatIstDate(new Date(end))
        });
    }
    return chunks;
}

export function pendingHistoryChunks(interval, cache, now = new Date()) {
    const today = istDay(now);
    if (cache?.complete === true && cache.brokerDay === today) return [];
    if (cache?.brokerDay === today && cache?.complete !== false && !Array.isArray(cache?.fetchedDays)) return [];
    const fetched = new Set(cache?.fetchedDays || []);
    const failedAt = cache?.brokerDay === today ? (cache?.failedAt || {}) : {};
    const failed = cache?.brokerDay === today ? new Set(cache?.failedDays || []) : new Set();
    // A transient broker failure is retried after FAILED_CHUNK_RETRY_MS instead of
    // leaving a permanent hole in the chart for the rest of the day.
    const stillFailed = (id) => failed.has(id)
        && now.getTime() - Number(failedAt[id] || now.getTime()) < FAILED_CHUNK_RETRY_MS;
    return historyChunks(interval, now).filter((chunk) => !fetched.has(chunk.id) && !stillFailed(chunk.id));
}

export function shouldFetchBroker(cache, today, interval = 'ONE_MINUTE', now = new Date()) {
    if (!cache || !Array.isArray(cache.candles)) return true;
    if (cache.brokerDay !== today) return true;
    // Empty is an answer too, when the broker gave it: nobody has traded the contract.
    if (cache.candles.length === 0 && cache.complete !== true) return true;
    if (cache.complete === false) return pendingHistoryChunks(interval, cache, now).length > 0;
    return false;
}

export class HistoricalCandleService {
    sessionManager;
    candleAggregator;
    memory = new Map();
    inflight = new Map();
    // Who waits for a request under way: cache key -> functions that tell if they still need it.
    waiting = new Map();
    writes = new Map();
    symbolIndex = new Map();
    rateLimitedUntil = 0;
    rateLimitStrikes = 0;
    lastRateLimitAt = 0;
    todayRefreshAt = new Map();
    // Contracts a chart or a rule reads: symbol -> { exchange, symboltoken }
    wanted = new Map();
    // Contracts whose incomplete candles wait for the broker's: symbol -> timer
    repairs = new Map();
    // Contracts nobody trades: symbol -> when the broker said so
    quiet = new Map();

    constructor(sessionManager, candleAggregator = null) {
        this.sessionManager = sessionManager;
        this.candleAggregator = candleAggregator;
        candleAggregator?.on?.('candle:partial', ({ symbol }) => this.planRepair(symbol));
    }

    /**
     * A contract whose ticks started in the middle of a minute has candles that miss their beginning, and none for the
     * minutes before. One request for its 1-minute candles, right after that minute, completes those of every timeframe.
     */
    planRepair(symbol, attempt = 1) {
        if (!this.wanted.has(symbol) || this.repairs.has(symbol) || attempt > REPAIR_ATTEMPTS) return;
        const now = Date.now();
        const due = (Math.floor(now / 60_000) + 1) * 60_000 + REPAIR_DELAY_MS;
        const timer = setTimeout(async () => {
            await this.repairCandles(symbol).catch((error) => logWarn('Incomplete candles could not be completed yet', { symbol, attempt, error: error?.message }));
            this.repairs.delete(symbol);
            if (this.candleAggregator.partialIntervals(symbol).length > 0 && !this.isQuiet(symbol)) this.planRepair(symbol, attempt + 1);
        }, Math.max(due, this.rateLimitedUntil) - now);
        timer.unref?.();
        this.repairs.set(symbol, timer);
    }

    async repairCandles(symbol, { exchange, symboltoken } = this.wanted.get(symbol), priority = BROKER_PRIORITY.chart) {
        const chunk = historyChunks('ONE_MINUTE')[0];
        const intervals = this.candleAggregator.partialIntervals(symbol);
        if (!chunk || intervals.length === 0) return;
        await this.sessionManager.getValidSession();
        const fetchedAt = Date.now();
        const today = formatIstDate(new Date(istMidnightMs() + (9 * 60 + 15) * 60_000));
        const response = await brokerCall('getCandleData', () => fetchAngelCandles(this.sessionManager.getSdk(), {
            exchange, symboltoken, interval: 'ONE_MINUTE', fromdate: today, todate: chunk.todate
        }), { retryable: true, priority, dedupeKey: `repair:${exchange}:${symboltoken}:${fetchedAt}` });
        const minutes = this.normalizeBrokerCandles(response?.data);
        this.noteTrading(symbol, minutes, fetchedAt);
        this.completeCandles(symbol, intervals, minutes, fetchedAt);
        logInfo('Candles that missed ticks were completed with the candles of the broker', { symbol, intervals });
    }

    noteTrading(symbol, minutes, fetchedAt) {
        const opened = istMidnightMs() + (9 * 60 + 15) * 60_000;
        const last = Math.max(opened, (minutes[minutes.length - 1]?.time || 0) * 1000);
        if (fetchedAt - last > QUIET_MS) this.quiet.set(symbol, fetchedAt);
        else this.quiet.delete(symbol);
    }

    isQuiet(symbol) {
        return Date.now() - (this.quiet.get(symbol) || 0) < QUIET_MS;
    }

    /** Complete the candles of these timeframes with the broker's 1-minute ones. */
    completeCandles(symbol, intervals, minutes, fetchedAt) {
        for (const interval of intervals) {
            const candles = aggregateCandles(minutes, interval);
            const running = getBucketTimestamp(fetchedAt, interval);
            this.candleAggregator.seedFromHistory(symbol, interval, candles.filter((bar) => bar.time < running));
            this.candleAggregator.completeFromBroker(symbol, interval, candles, fetchedAt);
        }
    }

    /** A contract that no chart or rule has read yet has candles that miss ticks. Those of the others are repaired above. */
    missesTicks(symbol) {
        return !this.wanted.has(symbol) && !this.isQuiet(symbol) && (this.candleAggregator?.partialIntervals(symbol).length || 0) > 0;
    }

    /** The 1-minute candles of a contract that may be opened next. Everything that is needed now goes first. */
    async loadAhead({ exchange, token, symbol }) {
        const contract = { exchange, symboltoken: String(token) };
        const result = await this.getCandles({ ...contract, interval: 'ONE_MINUTE', symbol, needed: () => false, ahead: true });
        // The saved ones were up to date, so the broker was not asked.
        if (result.source !== 'broker-once' && this.missesTicks(symbol)) await this.repairCandles(symbol, contract, BROKER_PRIORITY.interactive);
        return !result.stale;
    }

    remember(symbol, interval, symbolRef) {
        if (!symbol || !interval || !symbolRef?.exchange || !symbolRef?.token) return;
        const exchange = String(symbolRef.exchange).toUpperCase();
        const symboltoken = String(symbolRef.token);
        this.symbolIndex.set(`${String(symbol).toUpperCase()}:${interval}`, {
            exchange,
            symboltoken,
            key: this.cacheKey(exchange, symboltoken, interval)
        });
    }

    cacheKey(exchange, symboltoken, interval) {
        return safeCacheKey(exchange, symboltoken, interval);
    }

    /** Requests nobody needs now (the watchlist's, those of a closed chart) let the others go first. */
    requestPriority(key) {
        return this.waiting.get(key)?.some((needed) => needed()) === false ? BROKER_PRIORITY.interactive : BROKER_PRIORITY.chart;
    }

    /** needed: tells, while the request waits in the queue, if its answer is needed now. ahead: nobody reads the contract yet. */
    async getCandles({ exchange, symboltoken, interval, symbol = null, allowBroker = true, needed = () => true, ahead = false }) {
        const normalizedInterval = interval || 'ONE_MINUTE';
        if (symbol && exchange && symboltoken) {
            this.remember(symbol, normalizedInterval, { exchange, token: symboltoken });
            if (allowBroker && !ahead) {
                this.wanted.set(symbol, { exchange: String(exchange).toUpperCase(), symboltoken: String(symboltoken) });
                if (this.candleAggregator?.partialIntervals?.(symbol).length > 0 && !this.isQuiet(symbol)) this.planRepair(symbol);
            }
        }

        // 2m bars are built from the 1m history: one broker call serves both timeframes.
        if (normalizedInterval === 'TWO_MINUTE' && exchange && symboltoken) {
            const oneMin = await this.getCandles({ exchange, symboltoken, interval: 'ONE_MINUTE', symbol, allowBroker, needed });
            const candles = mergeCandles(
                aggregateCandles(oneMin.candles || [], 'TWO_MINUTE'),
                this.withLive(symbol, 'TWO_MINUTE', [])
            );
            return { ...oneMin, ok: candles.length > 0, candles };
        }

        const key = exchange && symboltoken ? this.cacheKey(exchange, symboltoken, normalizedInterval) : '';
        const cached = key ? await this.readCache(key) : null;
        const merged = this.withLive(symbol, normalizedInterval, cached?.candles || []);
        const today = istDay();
        const refreshToday = key && cached && this.needsTodayRefresh(key, cached, merged, exchange, normalizedInterval, today);
        const canUseCache = cached && !refreshToday && !shouldFetchBroker(cached, today, normalizedInterval);

        const cooldownRemaining = Math.max(0, this.rateLimitedUntil - Date.now());
        if (!allowBroker || !exchange || !symboltoken || canUseCache || cooldownRemaining > 0) {
            if (merged.length === 0 && exchange && symboltoken && normalizedInterval !== 'ONE_MINUTE' && normalizedInterval !== 'ONE_DAY') {
                const oneMin = await this.readCache(this.cacheKey(exchange, symboltoken, 'ONE_MINUTE'));
                if (oneMin?.candles?.length) {
                    const aggregated = aggregateCandles(this.withLive(symbol, 'ONE_MINUTE', oneMin.candles), normalizedInterval);
                    if (aggregated.length > 0) {
                        return this.cachedResult(aggregated, canUseCache, cooldownRemaining);
                    }
                }
            }
            return this.cachedResult(merged, canUseCache, allowBroker && !canUseCache ? cooldownRemaining : 0);
        }

        const pending = this.inflight.get(key);
        if (pending) {
            this.waiting.get(key)?.push(needed);
            return pending;
        }

        if (refreshToday) this.todayRefreshAt.set(key, Date.now());
        this.waiting.set(key, [needed]);
        const request = this.fetchOnce(key, exchange, symboltoken, normalizedInterval, symbol, merged, { refreshToday });
        this.inflight.set(key, request);
        try {
            return await request;
        } finally {
            this.inflight.delete(key);
            this.waiting.delete(key);
        }
    }

    /**
     * What a chart can show at once, without asking the broker: the saved and live candles of its timeframe and,
     * for the minutes before them, candles built from the saved 1-minute ones.
     */
    async savedCandles(request) {
        const saved = await this.getCandles({ ...request, allowBroker: false });
        if (!saved.stale || ['ONE_MINUTE', 'TWO_MINUTE', 'ONE_DAY'].includes(request.interval)) return saved;
        const minutes = await this.getCandles({ ...request, interval: 'ONE_MINUTE', allowBroker: false });
        return this.cachedResult(mergeCandles(aggregateCandles(minutes.candles, request.interval), saved.candles), false);
    }

    /**
     * Today's chunk is normally fetched once. Refetch it (throttled) when the
     * chart would otherwise show a hole: the cache was written by a previous
     * process (restart mid-session), or the newest bar is far behind the clock
     * while the market is open (feed outage).
     */
    needsTodayRefresh(key, cached, merged, exchange, interval, today, now = Date.now()) {
        if (interval === 'ONE_DAY') return false;
        if (cached?.brokerDay !== today) return false;
        if (!isMarketOpen(exchange, new Date(now))) return false;
        if (now - (this.todayRefreshAt.get(key) || 0) < TODAY_REFRESH_THROTTLE_MS) return false;
        const fetchedAt = Number(cached.brokerFetchedAt || cached.savedAt || 0);
        if (fetchedAt < PROCESS_STARTED_AT) return true;
        const span = INTERVAL_SECONDS[interval] || 60;
        const newest = merged.length ? merged[merged.length - 1].time * 1000 : fetchedAt;
        return now - newest > (span * 3 + 120) * 1000;
    }

    noteRateLimit() {
        const now = Date.now();
        if (now - this.lastRateLimitAt > COOLDOWN_DECAY_MS) this.rateLimitStrikes = 0;
        this.lastRateLimitAt = now;
        this.rateLimitStrikes += 1;
        const delay = Math.min(COOLDOWN_MAX_MS, COOLDOWN_BASE_MS * (2 ** (this.rateLimitStrikes - 1)));
        this.rateLimitedUntil = Math.max(this.rateLimitedUntil, Date.now() + delay);
        return delay;
    }

    async appendLiveCandle(symbol, interval, candle) {
        const meta = this.symbolIndex.get(`${String(symbol || '').toUpperCase()}:${interval}`);
        if (!meta || !candle) return;
        const previous = this.writes.get(meta.key) || Promise.resolve();
        const next = previous.catch(() => {}).then(async () => {
            const cached = this.memory.get(meta.key) || await this.readCache(meta.key);
            const record = {
                ...(cached || {}),
                exchange: meta.exchange,
                symboltoken: meta.symboltoken,
                interval,
                symbol,
                brokerDay: cached?.brokerDay || null,
                savedAt: Date.now(),
                candles: mergeCandles(cached?.candles || [], [candle])
            };
            this.memory.set(meta.key, record);
            await mkdir(HISTORY_DIR, { recursive: true });
            await writeFile(this.diskPath(meta.key), JSON.stringify(record));
        }).catch((error) => {
            logInfo('Candle history cache write skipped', {
                error: error instanceof Error ? error.message : String(error)
            });
        });
        this.writes.set(meta.key, next);
        await next;
    }

    async fetchOnce(key, exchange, symboltoken, interval, symbol, fallback, { refreshToday = false } = {}) {
        const today = istDay();
        try {
            await this.sessionManager.getValidSession();
            const sdk = this.sessionManager.getSdk();
            const existing = this.memory.get(key) || await this.readCache(key);
            const fetchedDays = new Set(existing?.fetchedDays || []);
            if (refreshToday) {
                const todayChunk = historyChunks(interval, new Date())[0];
                if (todayChunk) fetchedDays.delete(todayChunk.id);
            }
            const pending = pendingHistoryChunks(interval, { ...(existing || {}), fetchedDays: [...fetchedDays], complete: false }, new Date());
            const failedDays = new Set(existing?.brokerDay === today ? (existing?.failedDays || []) : []);
            const failedAt = { ...(existing?.brokerDay === today ? (existing?.failedAt || {}) : {}) };
            let brokerSucceeded = false;
            let candles = mergeCandles(existing?.candles || [], fallback);
            const fetchedAt = Date.now();
            let brokerCandles = [];
            let lastError = null;
            let rateLimited = false;

            for (const chunk of pending) {
                if (Date.now() < this.rateLimitedUntil) {
                    rateLimited = true;
                    lastError = 'Broker cooldown';
                    break;
                }
                try {
                    logInfo('Candle history broker fetch', {
                        symbol,
                        interval,
                        fromdate: chunk.fromdate,
                        todate: chunk.todate
                    });
                    const response = await brokerCall('getCandleData', () => fetchAngelCandles(sdk, {
                        exchange,
                        symboltoken: String(symboltoken),
                        interval: brokerInterval(interval),
                        fromdate: chunk.fromdate,
                        todate: chunk.todate
                    }), {
                        retryable: true,
                        priority: () => this.requestPriority(key),
                        dedupeKey: `candle:${key}:${chunk.id}`
                    });
                    const rows = this.normalizeBrokerCandles(response?.data, interval);
                    brokerCandles = brokerCandles.concat(rows);
                    candles = mergeCandles(candles, rows);
                    fetchedDays.add(chunk.id);
                    failedDays.delete(chunk.id);
                    delete failedAt[chunk.id];
                    brokerSucceeded = true;
                    this.rateLimitStrikes = 0;
                } catch (error) {
                    lastError = error instanceof Error ? error.message : 'Historical request failed';
                    if (isNoDataError(lastError)) {
                        // Holiday / not-yet-traded contract: a valid empty answer, not a failure.
                        fetchedDays.add(chunk.id);
                        failedDays.delete(chunk.id);
                        delete failedAt[chunk.id];
                        brokerSucceeded = true;
                        lastError = null;
                        continue;
                    }
                    if (isBrokerRateLimit(error)) {
                        const delay = this.noteRateLimit();
                        rateLimited = true;
                        logWarn('Angel One historical candle rate-limit; serving cached/WebSocket candles and auto-retrying', {
                            symbol,
                            interval,
                            day: chunk.id,
                            cooldownMs: delay,
                            status: error?.status || 403,
                            detail: lastError
                        });
                        break;
                    }
                    logError('Failed to fetch historical candles from broker', {
                        symbol,
                        interval,
                        day: chunk.id,
                        status: error?.status || 0,
                        error: lastError
                    });
                    failedDays.add(chunk.id);
                    failedAt[chunk.id] = Date.now();
                    continue;
                }
            }

            const record = {
                exchange,
                symboltoken: String(symboltoken),
                interval,
                symbol,
                brokerDay: fetchedDays.size > 0 ? today : (existing?.brokerDay || null),
                complete: !rateLimited && failedDays.size === 0 && fetchedDays.size > 0 && pendingHistoryChunks(interval, {
                    brokerDay: today,
                    complete: false,
                    fetchedDays: [...fetchedDays],
                    failedDays: [...failedDays],
                    failedAt,
                    candles
                }).length === 0,
                fetchedDays: [...fetchedDays],
                failedDays: [...failedDays],
                failedAt,
                brokerFetchedAt: brokerSucceeded ? Date.now() : (existing?.brokerFetchedAt || 0),
                savedAt: Date.now(),
                candles
            };
            if (symbol && record.complete && interval === 'ONE_MINUTE') this.noteTrading(symbol, mergeCandles(brokerCandles), fetchedAt);
            if (candles.length > 0) {
                await this.writeCache(key, record);
                if (this.candleAggregator && symbol) {
                    this.candleAggregator.completeFromBroker(symbol, interval, brokerCandles, fetchedAt);
                    this.candleAggregator.reconcileWithBroker(symbol, interval, candles);
                    this.candleAggregator.seedFromHistory(symbol, interval, candles);
                    if (interval === 'ONE_MINUTE' && this.missesTicks(symbol)) {
                        this.completeCandles(symbol, this.candleAggregator.partialIntervals(symbol), brokerCandles, fetchedAt);
                    }
                }
                if (brokerSucceeded) {
                    return {
                        ok: true,
                        fromCache: false,
                        source: 'broker-once',
                        stale: !record.complete,
                        rateLimited,
                        retryable: rateLimited || failedDays.size > 0,
                        retryAfterMs: rateLimited ? Math.max(0, this.rateLimitedUntil - Date.now()) : FAILED_CHUNK_RETRY_MS,
                        message: record.complete
                            ? null
                            : 'Partial history loaded — fetching the rest from the broker…',
                        candles: this.withLive(symbol, interval, candles)
                    };
                }
            }

            if (candles.length === 0 && record.complete) {
                await this.writeCache(key, record);
                return { ...this.cachedResult(this.withLive(symbol, interval, []), true), fromCache: false, source: 'broker-once' };
            }

            if (!rateLimited) {
                logError('Failed to fetch historical candles from broker', { symbol, interval, error: lastError || 'Historical request failed' });
            }
            const merged = mergeCandles(candles, fallback);
            return {
                ok: merged.length > 0,
                fromCache: true,
                source: 'cache',
                stale: true,
                rateLimited,
                retryable: rateLimited || Boolean(lastError),
                retryAfterMs: rateLimited ? Math.max(0, this.rateLimitedUntil - Date.now()) : 10_000,
                error: lastError,
                message: merged.length > 0
                    ? 'Broker history unavailable — showing saved candles, retrying…'
                    : 'Waiting for broker history (retrying). Live candles build from ticks meanwhile.',
                candles: this.withLive(symbol, interval, merged)
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Historical request failed';
            const isLimited = isBrokerRateLimit(error);
            if (isLimited) {
                const delay = this.noteRateLimit();
                logWarn('Angel One historical candle cooldown active; falling back to cached/WebSocket candles', {
                    symbol,
                    interval,
                    cooldownMs: delay,
                    status: error?.status || 403
                });
            } else {
                logError('Failed to fetch historical candles from broker', { symbol, interval, error: message });
            }
            return {
                ok: fallback.length > 0,
                fromCache: true,
                source: 'cache',
                stale: true,
                rateLimited: isLimited,
                retryable: true,
                retryAfterMs: isLimited ? Math.max(0, this.rateLimitedUntil - Date.now()) : 10_000,
                error: message,
                message: fallback.length > 0
                    ? 'Broker history unavailable — showing saved candles, retrying…'
                    : 'Waiting for broker history (retrying). Live candles build from ticks meanwhile.',
                candles: fallback
            };
        }
    }

    cachedResult(candles, fresh, cooldownMs = 0) {
        return {
            ok: candles.length > 0,
            fromCache: true,
            source: fresh ? 'disk' : 'websocket',
            stale: !fresh,
            rateLimited: cooldownMs > 0,
            retryAfterMs: cooldownMs,
            message: candles.length === 0
                ? (fresh ? 'No trades in this contract yet.' : 'Waiting for broker history (retrying). Live candles build from ticks meanwhile.')
                : (fresh ? null : 'Showing saved candles — refreshing from the broker…'),
            candles
        };
    }

    withLive(symbol, interval, rows) {
        const history = this.candleAggregator?.getHistory?.(symbol, interval) || [];
        const active = this.candleAggregator?.getActiveCandle?.(symbol, interval);
        return mergeCandles(rows, history, active ? [active] : []);
    }

    normalizeBrokerCandles(rows, targetInterval = null) {
        if (!Array.isArray(rows)) return [];
        const normalized = [];
        for (const row of rows) {
            if (!Array.isArray(row) || row.length < 5) continue;
            const time = normalizeHistoricalTimestamp(row[0]);
            if (!Number.isFinite(time) || time <= 0) continue;
            normalized.push({
                time,
                open: Number(row[1]),
                high: Number(row[2]),
                low: Number(row[3]),
                close: Number(row[4]),
                volume: row.length >= 6 ? Number(row[5]) : 0,
                status: 'finalized'
            });
        }
        return targetInterval === 'TWO_MINUTE'
            ? aggregateCandles(normalized, targetInterval)
            : mergeCandles(normalized);
    }

    diskPath(key) {
        const safe = String(key || '').replace(/[^a-zA-Z0-9._-]+/g, '_');
        return path.join(HISTORY_DIR, `${safe}.json`);
    }

    async readCache(key) {
        if (!key) return null;
        const memory = this.memory.get(key);
        if (memory?.candles?.length) return memory;
        try {
            const parsed = JSON.parse(await readFile(this.diskPath(key), 'utf8'));
            if (!Array.isArray(parsed?.candles)) return null;
            // Older versions started the 2, 10 and 30 minute candles at other times.
            if (parsed.interval) parsed.candles = parsed.candles.filter((bar) => isBucketStart(bar.time, parsed.interval));
            this.memory.set(key, parsed);
            if (parsed.symbol && parsed.interval) {
                this.symbolIndex.set(`${String(parsed.symbol).toUpperCase()}:${parsed.interval}`, {
                    exchange: parsed.exchange,
                    symboltoken: parsed.symboltoken,
                    key
                });
            }
            return parsed;
        } catch {
            return null;
        }
    }

    async writeCache(key, record) {
        this.memory.set(key, record);
        const previous = this.writes.get(key) || Promise.resolve();
        const next = previous
            .catch(() => {})
            .then(async () => {
                await mkdir(HISTORY_DIR, { recursive: true });
                await writeFile(this.diskPath(key), JSON.stringify(record));
            })
            .catch((error) => {
                logInfo('Candle history cache write skipped', {
                    error: error instanceof Error ? error.message : String(error)
                });
            });
        this.writes.set(key, next);
        await next;
    }
}

export function chartCandleLimit(interval) {
    return CHART_LIMIT[interval] || 2000;
}

export function safeCacheKey(exchange, symboltoken, interval) {
    return `${exchange}_${symboltoken}_${interval}`.replace(/[^a-zA-Z0-9._-]+/g, '_');
}

async function fetchAngelCandles(sdk, params) {
    const token = sdk?.access_token;
    if (!token) throw new Error('SmartAPI session missing');
    const root = String(sdk?.root || 'https://apiconnect.angelone.in').replace(/\/+$/, '');
    const url = `${root}/rest/secure/angelbroking/historical/v1/getCandleData` || ANGEL_CANDLE_URL;
    // Without a timeout a hung socket would pin the in-flight promise for this
    // chart forever, and every later request for it would wait on that promise.
    const response = await fetch(url, {
        method: 'POST',
        headers: await angelHeaders(token),
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });
    const raw = await response.text();
    let body = {};
    try {
        body = raw ? JSON.parse(raw) : {};
    } catch {
        body = { message: raw.slice(0, 160) };
    }
    const detail = body?.message || body?.errorMessage || body?.errorcode || response.statusText || 'Historical request failed';
    if (!response.ok || body?.status === false) {
        const error = new Error(`HTTP ${response.status} ${detail}`.trim());
        error.status = response.status;
        error.rateLimited = response.status === 403 || response.status === 429
            || /exceeding access rate|rate limit|too many requests|access denied/i.test(String(detail));
        throw error;
    }
    return body;
}

function brokerInterval(interval) {
    return interval === 'TWO_MINUTE' ? 'ONE_MINUTE' : interval;
}

export function aggregateCandles(rows, interval) {
    if (!INTERVAL_SECONDS[interval] || interval === 'ONE_MINUTE') return mergeCandles(rows);
    const buckets = new Map();
    for (const candle of mergeCandles(rows)) {
        const time = getBucketTimestamp(candle.time * 1000, interval);
        const current = buckets.get(time);
        if (!current) {
            buckets.set(time, { ...candle, time, status: 'finalized' });
            continue;
        }
        buckets.set(time, {
            time,
            open: current.open,
            high: Math.max(current.high, candle.high),
            low: Math.min(current.low, candle.low),
            close: candle.close,
            volume: (current.volume || 0) + (candle.volume || 0),
            status: 'finalized'
        });
    }
    return Array.from(buckets.values()).sort((a, b) => a.time - b.time).slice(-2500);
}

function normalizeHistoricalTimestamp(value) {
    if (typeof value === 'number') {
        const ms = value > 1e12 ? value : value * (value < 1e11 ? 1000 : 1);
        return Math.floor(ms / 1000);
    }
    const text = String(value || '').trim();
    if (!text) return 0;
    const isoMatch = text.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)$/);
    if (isoMatch) {
        const ms = Date.parse(`${isoMatch[1]}T${isoMatch[2]}+05:30`);
        return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
    }
    const ms = Date.parse(text);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}
