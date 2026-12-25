import { logWarn } from '../logger.js';

const IST_OFFSET_MS = 19_800_000;
// One reading a second, over half a minute.
const MAX_SAMPLES = 30;
const SAMPLE_MS = 1_000;
// A comparison with a web server is asked for again after this time.
const HTTP_CHECK_MS = 60_000;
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
 *
 * A tick that is handled late looks the same as a wrong clock. Two things tell them apart: of each second only
 * the tick that waited least counts, and a web server is asked for the time before the clock is blamed. When that
 * clock agrees, the app itself is behind with its work.
 */
export class ClockSyncMonitor {
    constructor({ maxDriftMs = 2_000, warnThresholdMs = null, onAlert = null } = {}) {
        this.maxDriftMs = Math.max(250, Number(warnThresholdMs ?? maxDriftMs) || 2_000);
        this.onAlert = typeof onAlert === 'function' ? onAlert : null;
        this.samples = []; // localMs - referenceMs, the smallest of each second
        this.sampleSecond = 0;
        this.httpDriftMs = null;
        this.httpCheckedAt = 0;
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

        this.lastCheckedAt = localMs;
        this.lastSource = 'exchange-tick';
        const second = Math.floor(localMs / SAMPLE_MS);
        if (second === this.sampleSecond) {
            const last = this.samples.length - 1;
            this.samples[last] = Math.min(this.samples[last], diff);
            return null;
        }
        // A new second starts: the one before is complete and can be judged.
        const health = this.samples.length > 0 ? this.getHealth(localMs) : null;
        this.sampleSecond = second;
        this.samples.push(diff);
        if (this.samples.length > MAX_SAMPLES) this.samples.shift();

        if (health && !health.inSync && localMs - this.lastAlertAt >= ALERT_COOLDOWN_MS) {
            this.lastAlertAt = localMs;
            void this.alert();
        }
        return health;
    }

    async alert() {
        if (Date.now() - this.httpCheckedAt > HTTP_CHECK_MS) await this.checkHttpDate();
        const health = this.getHealth();
        if (health.inSync) return;
        this.driftAlerts += 1;
        const behind = health.status === 'APP_BEHIND';
        const alert = {
            code: behind ? 'APP_BEHIND_WARNING' : 'CLOCK_DRIFT_WARNING',
            message: behind
                ? `The app is behind: it handles prices ${(health.driftMs / 1000).toFixed(1)} s after they were sent. The clock of the computer is right. Close other programs`
                : `Server clock differs from exchange/IST time by ${health.driftMs}ms (limit ±${this.maxDriftMs}ms); run NTP sync`,
            driftMs: health.driftMs,
            maxDriftMs: this.maxDriftMs,
            istNow: health.istNow
        };
        logWarn(alert.code, alert);
        this.onAlert?.(alert);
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
            // The header has whole seconds: on average it is half a second old.
            this.httpDriftMs = Math.round((t0 + t1) / 2) - serverMs - 500;
            this.httpCheckedAt = t1;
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
        const driftMs = this.samples.length > 0 ? this.getDriftMs() : (this.httpDriftMs ?? 0);
        const inSync = Math.abs(driftMs) <= this.maxDriftMs;
        const clockIsRight = this.httpDriftMs != null && Math.abs(this.httpDriftMs) <= this.maxDriftMs;
        return {
            status: inSync ? 'OK' : (driftMs > 0 && clockIsRight ? 'APP_BEHIND' : 'DRIFT_WARNING'),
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
