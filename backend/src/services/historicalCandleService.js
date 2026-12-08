import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { logError, logInfo, logWarn } from '../logger.js';
import { brokerCall } from '../broker/angelRateGate.js';
import { angelHeaders } from '../broker/angelHttp.js';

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
    const failed = cache?.brokerDay === today ? new Set(cache?.failedDays || []) : new Set();
    return historyChunks(interval, now).filter((chunk) => !fetched.has(chunk.id) && !failed.has(chunk.id));
}

export function shouldFetchBroker(cache, today, interval = 'ONE_MINUTE', now = new Date()) {
    if (!cache || !Array.isArray(cache.candles) || cache.candles.length === 0) return true;
    if (cache.brokerDay !== today) return true;
    if (cache.complete === false) return pendingHistoryChunks(interval, cache, now).length > 0;
    return false;
}

export class HistoricalCandleService {
    sessionManager;
    candleAggregator;
    memory = new Map();
    inflight = new Map();
    writes = new Map();
    symbolIndex = new Map();
    rateLimitedUntil = 0;

    constructor(sessionManager, candleAggregator = null) {
        this.sessionManager = sessionManager;
        this.candleAggregator = candleAggregator;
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

    async getCandles({ exchange, symboltoken, interval, symbol = null, allowBroker = true }) {
        const normalizedInterval = interval || 'ONE_MINUTE';
        if (symbol && exchange && symboltoken) {
            this.remember(symbol, normalizedInterval, { exchange, token: symboltoken });
        }
        const key = exchange && symboltoken ? this.cacheKey(exchange, symboltoken, normalizedInterval) : '';
        const cached = key ? await this.readCache(key) : null;
        const merged = this.withLive(symbol, normalizedInterval, cached?.candles || []);
        const today = istDay();
        const canUseCache = cached && !shouldFetchBroker(cached, today, normalizedInterval);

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

        // For TWO_MINUTE, reuse fresh ONE_MINUTE cache directly without burning an extra broker call
        if (normalizedInterval === 'TWO_MINUTE') {
            const oneMinKey = this.cacheKey(exchange, symboltoken, 'ONE_MINUTE');
            const oneMin = await this.readCache(oneMinKey);
            if (oneMin && !shouldFetchBroker(oneMin, today, 'ONE_MINUTE')) {
                const aggregated = aggregateCandles(this.withLive(symbol, 'ONE_MINUTE', oneMin.candles), 'TWO_MINUTE');
                if (aggregated.length > 0) {
                    return this.cachedResult(aggregated, true);
                }
            }
        }

        const pending = this.inflight.get(key);
        if (pending) return pending;

        const request = this.fetchOnce(key, exchange, symboltoken, normalizedInterval, symbol, merged);
        this.inflight.set(key, request);
        try {
            return await request;
        } finally {
            this.inflight.delete(key);
        }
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

    async fetchOnce(key, exchange, symboltoken, interval, symbol, fallback) {
        const today = istDay();
        try {
            await this.sessionManager.getValidSession();
            const sdk = this.sessionManager.getSdk();
            const existing = this.memory.get(key) || await this.readCache(key);
            const pending = pendingHistoryChunks(interval, existing || {}, new Date());
            const fetchedDays = new Set(existing?.fetchedDays || []);
            const failedDays = new Set(existing?.brokerDay === today ? (existing?.failedDays || []) : []);
            let candles = mergeCandles(existing?.candles || [], fallback);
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
                        dedupeKey: `candle:${key}:${chunk.id}`
                    });
                    candles = mergeCandles(candles, this.normalizeBrokerCandles(response?.data, interval));
                    fetchedDays.add(chunk.id);
                    failedDays.delete(chunk.id);
                } catch (error) {
                    lastError = error instanceof Error ? error.message : 'Historical request failed';
                    const limited = Boolean(error?.rateLimited) || error?.status === 403 || error?.status === 429 || /exceeding access rate|rate limit|access denied/i.test(lastError);
                    if (limited) {
                        this.rateLimitedUntil = Date.now() + 30_000;
                        rateLimited = true;
                        logWarn('Angel One historical candle rate-limit cooldown active (30s); serving cached/WebSocket candles and auto-retrying', {
                            symbol,
                            interval,
                            day: chunk.id,
                            status: error?.status || 403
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
                    continue;
                }
            }

            const record = {
                exchange,
                symboltoken: String(symboltoken),
                interval,
                symbol,
                brokerDay: fetchedDays.size > 0 ? today : (existing?.brokerDay || null),
                complete: !rateLimited && fetchedDays.size > 0 && pendingHistoryChunks(interval, {
                    brokerDay: today,
                    complete: false,
                    fetchedDays: [...fetchedDays],
                    failedDays: [...failedDays],
                    candles
                }).length === 0,
                fetchedDays: [...fetchedDays],
                failedDays: [...failedDays],
                savedAt: Date.now(),
                candles
            };
            if (candles.length > 0) {
                await this.writeCache(key, record);
                if (this.candleAggregator && symbol) {
                    this.candleAggregator.reconcileWithBroker(symbol, interval, candles);
                    this.candleAggregator.seedFromHistory(symbol, interval, candles);
                }
                if (fetchedDays.size > 0) {
                    return {
                        ok: true,
                        fromCache: false,
                        source: 'broker-once',
                        stale: !record.complete,
                        message: record.complete
                            ? null
                            : 'Jo history mili woh chart par hai. Live candle WebSocket se update ho rahi hai.',
                        candles: this.withLive(symbol, interval, candles)
                    };
                }
            }

            if (!rateLimited) {
                logError('Failed to fetch historical candles from broker', { symbol, interval, error: lastError || 'Historical request failed' });
            }
            return {
                ok: fallback.length > 0,
                fromCache: true,
                source: 'cache',
                stale: true,
                rateLimited,
                retryAfterMs: rateLimited ? Math.max(0, this.rateLimitedUntil - Date.now()) : 0,
                error: lastError,
                message: fallback.length > 0
                    ? 'Broker history nahi aayi. Saved candles dikha rahe hain. Live update WebSocket se aayega.'
                    : 'Historical candles nahi mili. Live ticks se candle banegi.',
                candles: fallback
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Historical request failed';
            const isLimited = Boolean(error?.rateLimited) || error?.status === 403 || error?.status === 429 || /exceeding access rate|rate limit|access denied/i.test(message);
            if (isLimited) {
                this.rateLimitedUntil = Date.now() + 30_000;
                logWarn('Angel One historical candle cooldown active (30s); falling back to cached/WebSocket candles', {
                    symbol,
                    interval,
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
                retryAfterMs: isLimited ? Math.max(0, this.rateLimitedUntil - Date.now()) : 0,
                error: message,
                message: fallback.length > 0
                    ? 'Broker history nahi aayi. Saved candles dikha rahe hain. Live update WebSocket se aayega.'
                    : 'Historical candles nahi mili. Live ticks se candle banegi.',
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
                ? 'Historical cache nahi mila. Live ticks se candle banegi.'
                : (fresh ? null : 'Saved candles dikha rahe hain. Live update WebSocket se aayega.'),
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
    const response = await fetch(url, {
        method: 'POST',
        headers: await angelHeaders(token),
        body: JSON.stringify(params)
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
        error.rateLimited = response.status === 403 || response.status === 429 || /rate|access denied/i.test(String(detail));
        throw error;
    }
    return body;
}

function brokerInterval(interval) {
    return interval === 'TWO_MINUTE' ? 'ONE_MINUTE' : interval;
}

export function aggregateCandles(rows, interval) {
    const seconds = {
        TWO_MINUTE: 120,
        THREE_MINUTE: 180,
        FIVE_MINUTE: 300,
        TEN_MINUTE: 600,
        FIFTEEN_MINUTE: 900,
        THIRTY_MINUTE: 1800,
        ONE_HOUR: 3600
    }[interval];
    if (!seconds) return mergeCandles(rows);
    const buckets = new Map();
    for (const candle of mergeCandles(rows)) {
        const time = Math.floor(candle.time / seconds) * seconds;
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
