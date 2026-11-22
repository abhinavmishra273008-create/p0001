import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { env } from '../config.js';
import { logError, logInfo } from '../logger.js';

const HISTORY_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../.cache/candle-history');
const ANGEL_CANDLE_URL = 'https://apiconnect.angelone.in/rest/secure/angelbroking/historical/v1/getCandleData';

let clientIdentity = null;

function localIdentity() {
    const nets = os.networkInterfaces();
    for (const list of Object.values(nets)) {
        for (const item of list || []) {
            if (item.internal || !item.mac || item.mac === '00:00:00:00:00:00') continue;
            if (item.family === 'IPv4' || item.family === 4) {
                return { ip: item.address, mac: item.mac };
            }
        }
    }
    return { ip: '127.0.0.1', mac: '00:00:00:00:00:00' };
}

async function angelClientIdentity() {
    if (clientIdentity?.publicIp) return clientIdentity;
    const local = localIdentity();
    let publicIp = '';
    try {
        const response = await fetch('https://api.ipify.org?format=json');
        const body = await response.json();
        publicIp = String(body.ip || '');
    } catch {
        publicIp = '';
    }
    clientIdentity = { ...local, publicIp: publicIp || local.ip };
    return clientIdentity;
}

export async function fetchAngelCandles(sdk, params) {
    const identity = await angelClientIdentity();
    const token = sdk?.access_token;
    if (!token) {
        throw new Error('SmartAPI session missing');
    }
    const response = await fetch(ANGEL_CANDLE_URL, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: `Bearer ${token}`,
            'X-PrivateKey': env.ANGELONE_API_KEY,
            'X-UserType': 'USER',
            'X-SourceID': 'WEB',
            'X-ClientLocalIP': identity.ip,
            'X-ClientPublicIP': identity.publicIp,
            'X-MACAddress': identity.mac
        },
        body: JSON.stringify(params)
    });
    const body = await response.json().catch(() => ({}));
    const message = body?.message || body?.errorMessage || response.statusText || 'Historical request failed';
    if (!response.ok || body?.status === false) {
        const error = new Error(message);
        error.rateLimited = response.status === 403 || /rate|access denied/i.test(message);
        throw error;
    }
    return body;
}

function istParts(date) {
    const formatter = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Kolkata',
        hourCycle: 'h23',
        weekday: 'short',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
    });
    return Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
}

function istDateAt(year, month, day, hour, minute) {
    return new Date(Date.UTC(year, month - 1, day, hour, minute) - (5.5 * 60 * 60 * 1000));
}

export function marketRangeEnd(now = new Date()) {
    let cursor = now;
    for (let i = 0; i < 8; i += 1) {
        const parts = istParts(cursor);
        const year = Number(parts.year);
        const month = Number(parts.month);
        const day = Number(parts.day);
        const open = istDateAt(year, month, day, 9, 15);
        const close = istDateAt(year, month, day, 15, 30);
        const weekend = parts.weekday === 'Sat' || parts.weekday === 'Sun';
        if (!weekend && cursor >= open && cursor <= close) return cursor;
        if (!weekend && cursor > close) return close;
        cursor = new Date(open.getTime() - (15 * 60 * 60 * 1000));
    }
    return now;
}

/**
 * Format Date to IST "YYYY-MM-DD HH:mm" for Angel One SmartAPI
 */
export function formatIstDate(date) {
    const map = istParts(date);
    const hour = map.hour === '24' ? '00' : map.hour;
    return `${map.year}-${map.month}-${map.day} ${hour}:${map.minute}`;
}

export function computeLookbackRange(interval, customFrom, customTo, now = new Date()) {
    if (customFrom && customTo) {
        return {
            fromdate: formatIstDate(new Date(customFrom)),
            todate: formatIstDate(new Date(customTo))
        };
    }

    const toDate = marketRangeEnd(customTo ? new Date(customTo) : now);
    let daysBack = 5;
    switch (interval) {
        case 'ONE_MINUTE':
            daysBack = 3;
            break;
        case 'FIVE_MINUTE':
            daysBack = 10;
            break;
        case 'FIFTEEN_MINUTE':
            daysBack = 20;
            break;
        case 'ONE_HOUR':
            daysBack = 40;
            break;
        case 'ONE_DAY':
            daysBack = 365;
            break;
        default:
            daysBack = 5;
    }

    const fromDate = new Date(toDate.getTime() - daysBack * 24 * 60 * 60 * 1000);
    const fromParts = istParts(fromDate);
    const sessionFrom = istDateAt(Number(fromParts.year), Number(fromParts.month), Number(fromParts.day), 9, 15);
    return {
        fromdate: formatIstDate(sessionFrom),
        todate: formatIstDate(toDate)
    };
}

export class HistoricalCandleService {
    sessionManager;
    candleAggregator;
    cache = new Map();
    CACHE_TTL_MS = 180_000;
    inflight = null;
    rateLimitedUntil = 0;

    constructor(sessionManager, candleAggregator = null) {
        this.sessionManager = sessionManager;
        this.candleAggregator = candleAggregator;
    }

    async getCandles({ exchange, symboltoken, interval, fromdate, todate, symbol = null }) {
        const normalizedInterval = interval || 'ONE_MINUTE';
        const dateRange = computeLookbackRange(normalizedInterval, fromdate, todate);
        const cacheKey = `${exchange}:${symboltoken}:${normalizedInterval}:${dateRange.fromdate.slice(0, 10)}:${dateRange.todate.slice(0, 10)}`;
        const cached = this.cache.get(cacheKey);
        const now = Date.now();

        if (cached && now - cached.timestamp < this.CACHE_TTL_MS && cached.data.length > 0) {
            return {
                ok: true,
                fromCache: true,
                candles: this.attachProvisionalCandle(symbol, normalizedInterval, cached.data)
            };
        }

        if (now < this.rateLimitedUntil) {
            const stale = await this.readFallback(cacheKey, symbol, normalizedInterval, cached?.data);
            return {
                ok: stale.length > 0,
                fromCache: true,
                stale: true,
                message: 'Broker rate limit. Last saved candles dikha rahe hain.',
                candles: this.attachProvisionalCandle(symbol, normalizedInterval, stale)
            };
        }

        if (!this.inflight) this.inflight = new Map();
        const pending = this.inflight.get(cacheKey);
        if (pending) {
            const shared = await pending;
            return {
                ...shared,
                candles: this.attachProvisionalCandle(symbol, normalizedInterval, shared.candles || [])
            };
        }

        const request = this.fetchBrokerCandles(cacheKey, exchange, symboltoken, normalizedInterval, dateRange, symbol);
        this.inflight.set(cacheKey, request);
        try {
            return await request;
        } finally {
            this.inflight.delete(cacheKey);
        }
    }

    async fetchBrokerCandles(cacheKey, exchange, symboltoken, normalizedInterval, dateRange, symbol) {
        const now = Date.now();
        try {
            await this.sessionManager.getValidSession();
            const sdk = this.sessionManager.getSdk();
            const queryParams = {
                exchange,
                symboltoken,
                interval: normalizedInterval,
                fromdate: dateRange.fromdate,
                todate: dateRange.todate
            };
            const response = await fetchAngelCandles(sdk, queryParams);

            if (!Array.isArray(response.data) || response.data.length === 0) {
                const stale = await this.readFallback(cacheKey, symbol, normalizedInterval);
                return {
                    ok: stale.length > 0,
                    stale: stale.length > 0,
                    candles: this.attachProvisionalCandle(symbol, normalizedInterval, stale),
                    message: response?.message || 'No candle data available'
                };
            }

            const normalized = this.normalizeBrokerCandles(response.data);
            this.cache.set(cacheKey, { timestamp: now, data: normalized });
            await this.writeDiskCache(cacheKey, normalized);

            if (this.candleAggregator && symbol) {
                this.candleAggregator.reconcileWithBroker(symbol, normalizedInterval, normalized);
            }

            return {
                ok: true,
                candles: this.attachProvisionalCandle(symbol, normalizedInterval, normalized)
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Broker historical candle fetch failed';
            if (error?.rateLimited) {
                this.rateLimitedUntil = Date.now() + 60_000;
            }
            logError('Failed to fetch historical candles from broker', {
                exchange,
                symboltoken,
                interval: normalizedInterval,
                error: message
            });
            const stale = await this.readFallback(cacheKey, symbol, normalizedInterval);
            return {
                ok: stale.length > 0,
                stale: stale.length > 0,
                error: message,
                message,
                candles: this.attachProvisionalCandle(symbol, normalizedInterval, stale)
            };
        }
    }

    async readFallback(cacheKey, symbol, interval, memoryRows) {
        if (Array.isArray(memoryRows) && memoryRows.length > 0) return memoryRows;
        const disk = await this.readDiskCache(cacheKey);
        if (disk.length > 0) return disk;
        return this.aggregatorHistory(symbol, interval);
    }

    aggregatorHistory(symbol, interval) {
        if (!this.candleAggregator || !symbol) return [];
        const rows = this.candleAggregator.candleHistory?.get(`${symbol}:${interval}`);
        return Array.isArray(rows) ? rows : [];
    }

    diskPath(cacheKey) {
        const safe = cacheKey.replace(/[^a-zA-Z0-9._-]+/g, '_');
        return path.join(HISTORY_DIR, `${safe}.json`);
    }

    async readDiskCache(cacheKey) {
        try {
            const raw = await readFile(this.diskPath(cacheKey), 'utf8');
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed?.data) ? parsed.data : [];
        } catch {
            return [];
        }
    }

    async writeDiskCache(cacheKey, data) {
        try {
            await mkdir(HISTORY_DIR, { recursive: true });
            await writeFile(this.diskPath(cacheKey), JSON.stringify({ savedAt: Date.now(), data }));
        } catch (error) {
            logInfo('Candle history cache write skipped', {
                error: error instanceof Error ? error.message : String(error)
            });
        }
    }

    normalizeBrokerCandles(rows) {
        if (!Array.isArray(rows)) return [];

        const seenTimes = new Set();
        const validCandles = [];

        for (const row of rows) {
            if (!Array.isArray(row) || row.length < 5) continue;

            const parsedTime = Math.floor(new Date(row[0]).getTime() / 1000);
            if (!Number.isFinite(parsedTime) || parsedTime <= 0) continue;
            if (seenTimes.has(parsedTime)) continue;
            seenTimes.add(parsedTime);

            const open = Number(row[1]);
            const high = Number(row[2]);
            const low = Number(row[3]);
            const close = Number(row[4]);
            const volume = row.length >= 6 ? Number(row[5]) : 0;
            if (![open, high, low, close].every(Number.isFinite)) continue;

            validCandles.push({
                time: parsedTime,
                open,
                high: Math.max(high, open, close),
                low: Math.min(low, open, close),
                close,
                volume: Number.isFinite(volume) ? volume : 0,
                status: 'finalized'
            });
        }

        validCandles.sort((a, b) => a.time - b.time);
        return validCandles;
    }

    attachProvisionalCandle(symbol, interval, historicalCandles) {
        const rows = Array.isArray(historicalCandles) ? historicalCandles : [];
        if (!this.candleAggregator || !symbol) return rows;

        const provisional = this.candleAggregator.getActiveCandle(symbol, interval);
        if (!provisional) return rows;

        const copy = [...rows];
        const last = copy[copy.length - 1];
        if (last && last.time === provisional.time) {
            copy[copy.length - 1] = {
                time: last.time,
                open: last.open,
                high: Math.max(last.high, provisional.high),
                low: Math.min(last.low, provisional.low),
                close: provisional.close,
                volume: Math.max(last.volume || 0, provisional.volume || 0),
                status: 'provisional'
            };
        } else if (!last || provisional.time > last.time) {
            copy.push({
                time: provisional.time,
                open: provisional.open,
                high: provisional.high,
                low: provisional.low,
                close: provisional.close,
                volume: provisional.volume,
                status: 'provisional'
            });
        }
        return copy;
    }
}
