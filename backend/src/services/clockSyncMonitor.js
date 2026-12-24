import { logWarn } from '../logger.js';

const IST_OFFSET_MS = 19_800_000;
const MAX_SAMPLES = 40;
const ALERT_COOLDOWN_MS = 60_000;

function formatIst(ms) {
    return new Date(Number(ms) + IST_OFFSET_MS).toISOString().replace('Z', '+05:30');
}

function toEpochMs(raw) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return null;
    if (n > 1e12) return n;
    if (n > 1e9) return n * 1000;
    return null;
}

/**
 * Monitors local server clock skew against live broker exchange timestamps
 * and optional HTTP Date headers (NTP sanity check). Zero external dependencies.
 * Alerts if server clock drifts beyond `maxDriftMs` (default 2000ms) from IST/exchange time.
 */
export class ClockSyncMonitor {
    constructor({ maxDriftMs = 2_000, warnThresholdMs = null, onAlert = null } = {}) {
        this.maxDriftMs = Math.max(250, Number(warnThresholdMs ?? maxDriftMs) || 2_000);
        this.onAlert = typeof onAlert === 'function' ? onAlert : null;
        this.samples = []; // localMs - referenceMs
        this.lastCheckedAt = null;
        this.lastSource = 'none';
        this.lastAlertAt = 0;
        this.driftAlerts = 0;
    }

    /** Feed a live exchange timestamp alongside local receipt time. */
    recordExchangeSample(exchangeTimestamp, receivedAt = Date.now()) {
        const exMs = toEpochMs(exchangeTimestamp);
        const localMs = Number(receivedAt);
        if (!exMs || !Number.isFinite(localMs)) return null;
        // Ignore obviously malformed timestamps (> 24h away)
        const diff = localMs - exMs;
        if (Math.abs(diff) > 86_400_000) return null;

        this.samples.push(diff);
        if (this.samples.length > MAX_SAMPLES) this.samples.shift();
        this.lastCheckedAt = localMs;
        this.lastSource = 'exchange-tick';

        const health = this.getHealth(localMs);
        if (!health.inSync && localMs - this.lastAlertAt >= ALERT_COOLDOWN_MS) {
            this.lastAlertAt = localMs;
            this.driftAlerts += 1;
            const alert = {
                code: 'CLOCK_DRIFT_WARNING',
                message: `Server clock differs from exchange/IST time by ${health.driftMs}ms (limit ±${this.maxDriftMs}ms); run NTP sync`,
                driftMs: health.driftMs,
                maxDriftMs: this.maxDriftMs,
                istNow: health.istNow
            };
            logWarn('CLOCK_DRIFT_WARNING: Server clock differs from exchange/IST time by > maxDriftMs; run NTP sync', alert);
            this.onAlert?.(alert);
        }
        return health;
    }

    /** Optional lightweight HTTP Date header check (NTP sanity check without extra npm packages). */
    async checkHttpDate(url = 'https://apiconnect.angelone.in/', fetchImpl = globalThis.fetch) {
        if (typeof fetchImpl !== 'function') return this.getHealth();
        try {
            const t0 = Date.now();
            const res = await fetchImpl(url, { method: 'HEAD', signal: AbortSignal.timeout(3_000) });
            const t1 = Date.now();
            const dateHdr = res?.headers?.get?.('date');
            if (!dateHdr) return this.getHealth();
            const serverMs = Date.parse(dateHdr);
            if (!Number.isFinite(serverMs)) return this.getHealth();
            const midpoint = Math.round((t0 + t1) / 2);
            const diff = midpoint - serverMs;
            this.samples.push(diff);
            if (this.samples.length > MAX_SAMPLES) this.samples.shift();
            this.lastCheckedAt = t1;
            this.lastSource = 'http-date-ntp';
        } catch {
            // Offline or blocked: rely on live exchange tick timestamps
        }
        return this.getHealth();
    }

    getDriftMs() {
        if (this.samples.length === 0) return 0;
        const sorted = [...this.samples].sort((a, b) => a - b);
        const mid = Math.floor(sorted.length / 2);
        return Math.round(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2);
    }

    getHealth(nowMs = Date.now()) {
        const driftMs = this.getDriftMs();
        const inSync = this.samples.length === 0 || Math.abs(driftMs) <= this.maxDriftMs;
        return {
            status: inSync ? 'OK' : 'DRIFT_WARNING',
            timezone: 'Asia/Kolkata (IST, UTC+05:30)',
            istNow: formatIst(nowMs),
            driftMs,
            maxDriftMs: this.maxDriftMs,
            inSync,
            samples: this.samples.length,
            source: this.lastSource,
            lastCheckedAt: this.lastCheckedAt,
            driftAlerts: this.driftAlerts
        };
    }
}
