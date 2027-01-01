/**
 * Single broker REST gate.
 *
 * Angel's RateLimit page says excess calls fail with 403, not 429.
 * The prose only defines a per-second cap. The table also publishes two
 * unlabeled extra numbers. Those are enforced here as per-minute, per-hour,
 * and per-day ceilings so neither reading of the extra columns can be exceeded.
 * Caps are strictly inside the published numbers.
 */

const SECOND = 1_000;
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const GLOBAL_PAUSE_CAP_MS = 1_000;
const MAX_BUCKET_PAUSE_MS = 120_000;
// After a refused candle request no other one is sent for this long; each further refusal in a row takes the next
// wait. Saved and live candles fill the charts meanwhile. Orders and account reads have their own, short waits.
const REFUSED_WAITS_MS = { getCandleData: [30_000, 60_000, 120_000, 240_000, 300_000] };
// A 403 counts toward escalation only if the previous one was recent; after a
// quiet minute the endpoint starts again from the base delay.
const STRIKE_DECAY_MS = 60_000;
// Angel refuses candle requests well below its published limits. After a refusal they go out further apart
// for a while, and those that can wait (see hasRoom) are not sent at all.
const CAREFUL_MS = 5 * 60_000;
const CAREFUL_GAP_MS = { getCandleData: 2_000 };
// Requests that can wait keep this distance to the last one.
const SPARE_GAP_MS = 6_000;
// Account reads (positions, funds, orders) give up after this long. When Angel's hourly or daily
// limit is used up a request could wait for hours, and with it everything that waits for the answer.
const READ_MAX_WAIT_MS = 10_000;
// Orders and their status never wait for other reads.
const TIME_CRITICAL_BUCKETS = new Set(['orderMutations', 'orderStatus']);

/** Priorities for the shared queue: user-facing chart loads jump background polls. */
export const BROKER_PRIORITY = {
    background: 0,
    interactive: 5,
    chart: 10,
    // Order placement/modify/cancel must never queue behind reads.
    order: 100
};

export const BROKER_LIMITS = {
    login: { perSecond: 1, perMinute: 1, perHour: 8, perDay: 20 },
    generateTokens: { perSecond: 1, perMinute: 20, perHour: 100, perDay: 200 },
    getProfile: { perSecond: 2, perMinute: 30, perHour: 200, perDay: 400 },
    getRMS: { perSecond: 1, perMinute: 30, perHour: 400, perDay: 800 },
    getPosition: { perSecond: 1, perMinute: 20, perHour: 200, perDay: 400 },
    getHolding: { perSecond: 1, perMinute: 20, perHour: 200, perDay: 400 },
    getOrderBook: { perSecond: 1, perMinute: 20, perHour: 200, perDay: 400 },
    getTradeBook: { perSecond: 1, perMinute: 20, perHour: 200, perDay: 400 },
    // Status of one order, asked for until it is filled. Angel allows about 10 a second here.
    orderStatus: { perSecond: 5, perMinute: 200, perHour: 900, perDay: 3000 },
    getCandleData: { perSecond: 1, perMinute: 15, perHour: 500, perDay: 1500 },
    optionGreek: { perSecond: 1, perMinute: 20, perHour: 200, perDay: 400 },
    quote: { perSecond: 1, perMinute: 50, perHour: 2000, perDay: 5000 },
    orderMutations: { perSecond: 7, perMinute: 400, perHour: 800, perDay: 800 },
    unspecifiedRead: { perSecond: 1, perMinute: 20, perHour: 200, perDay: 400 }
};

function countSince(stamps, now, windowMs) {
    let count = 0;
    for (let i = stamps.length - 1; i >= 0; i -= 1) {
        if (now - stamps[i] >= windowMs) break;
        count += 1;
    }
    return count;
}

export function isBrokerRateLimit(error) {
    if (!error) return false;
    if (error.rateLimited) return true;
    const status = Number(error.status || error.statusCode || error.response?.status);
    if (status === 403 || status === 429) return true;
    const message = String(error.message || error.errorMessage || '');
    return /exceeding access rate|rate limit|too many requests|access denied/i.test(message);
}

/**
 * smartapi-javascript resolves (instead of rejecting!) HTTP 403/429 responses as
 * `{ status: 403, message: 'Forbidden' }` or `{ status: false, message: 'Access denied because of exceeding access rate' }`.
 * Detect those payloads so they trigger global rate-limit backoff and are never cached as valid responses.
 */
export function isBrokerRateLimitPayload(value) {
    if (!value || typeof value !== 'object') return false;
    const numStatus = Number(value.status ?? value.statusCode);
    if (numStatus === 403 || numStatus === 429) return true;
    if (value.status === false) {
        const msg = String(value.message || value.errorMessage || '');
        if (/exceeding access rate|rate limit|too many requests|access denied/i.test(msg)) {
            return true;
        }
    }
    return false;
}

/** The answer would take longer than the caller can wait (see READ_MAX_WAIT_MS). */
function limitUsedUpError(bucket, waitMs) {
    const error = new Error(`BROKER_LIMIT_USED_UP: the next ${bucket} request to the broker is possible in ${Math.ceil(waitMs / 1000)} s.`);
    error.retryAfterMs = waitMs;
    return error;
}

export function retryDelayMs(error, attempt) {
    const header = error?.retryAfter ?? error?.response?.headers?.['retry-after'];
    const parsed = Number(header);
    if (Number.isFinite(parsed) && parsed >= 0) {
        return Math.min(60_000, parsed > 1000 ? parsed : parsed * 1000);
    }
    return Math.min(60_000, 1_000 * (2 ** attempt));
}

export class AngelRateGate {
    constructor({ now = () => Date.now(), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
        this.now = now;
        this.sleep = sleep;
        this.history = new Map();
        this.pausedUntil = new Map();
        this.globalReadPausedUntil = 0;
        this.lastGlobalReadAt = 0;
        this.queue = [];
        this.pumping = false;
        this.inflight = new Map();
        this.cache = new Map();
        this.strikes = new Map();
        this.strikeAt = new Map();
        this.seq = 0;
        this.wakeSleeper = null;
    }

    /** Interrupt the pump's idle sleep so a newly queued item is considered immediately. */
    wake() {
        const resolve = this.wakeSleeper;
        this.wakeSleeper = null;
        if (resolve) resolve();
    }

    delayFor(bucket, now = this.now()) {
        const limits = BROKER_LIMITS[bucket] || BROKER_LIMITS.unspecifiedRead;
        const bucketPaused = this.pausedUntil.get(bucket) || 0;
        const globalPaused = TIME_CRITICAL_BUCKETS.has(bucket) ? 0 : this.globalReadPausedUntil;
        const paused = Math.max(bucketPaused, globalPaused);
        if (paused > now) return paused - now;
        const stamps = this.history.get(bucket) || [];
        const checks = [
            [limits.perSecond, SECOND],
            [limits.perMinute, MINUTE],
            [limits.perHour, HOUR],
            [limits.perDay, DAY]
        ];
        for (const [max, windowMs] of checks) {
            if (countSince(stamps, now, windowMs) < max) continue;
            const oldest = stamps[stamps.length - countSince(stamps, now, windowMs)];
            return Math.max(50, oldest + windowMs - now + 50);
        }
        const last = stamps[stamps.length - 1];
        if (limits.perSecond <= 1 && last !== undefined && now - last < 1_100) {
            return 1_100 - (now - last);
        }
        const carefulGap = this.refusedLately(bucket, now) ? CAREFUL_GAP_MS[bucket] || 0 : 0;
        if (last !== undefined && now - last < carefulGap) return carefulGap - (now - last);
        if (!TIME_CRITICAL_BUCKETS.has(bucket) && this.lastGlobalReadAt > 0 && now - this.lastGlobalReadAt < 500) {
            return 500 - (now - this.lastGlobalReadAt);
        }
        return 0;
    }

    refusedLately(bucket, now = this.now()) {
        return this.strikeAt.has(bucket) && now - Math.max(this.strikeAt.get(bucket), this.pausedUntil.get(bucket) || 0) < CAREFUL_MS;
    }

    /** Room for a request that can wait: a third of the limits stays free for what is needed at once. */
    hasRoom(bucket, now = this.now()) {
        const limits = BROKER_LIMITS[bucket] || BROKER_LIMITS.unspecifiedRead;
        const stamps = this.history.get(bucket) || [];
        if (this.refusedLately(bucket, now) || now - (stamps[stamps.length - 1] ?? -Infinity) < SPARE_GAP_MS) return false;
        return this.delayFor(bucket, now) === 0 && !this.queue.some((item) => item.bucket === bucket)
            && [[limits.perMinute, MINUTE], [limits.perHour, HOUR], [limits.perDay, DAY]]
                .every(([max, windowMs]) => countSince(stamps, now, windowMs) < max * 2 / 3);
    }

    mark(bucket, now = this.now()) {
        const stamps = this.history.get(bucket) || [];
        const kept = stamps.filter((stamp) => now - stamp < DAY);
        kept.push(now);
        this.history.set(bucket, kept);
        if (!TIME_CRITICAL_BUCKETS.has(bucket)) {
            this.lastGlobalReadAt = now;
        }
    }

    pause(bucket, until) {
        const now = this.now();
        const current = this.pausedUntil.get(bucket) || 0;
        this.pausedUntil.set(bucket, Math.max(current, until));
        if (bucket !== 'orderMutations') {
            // Angel throttles per endpoint. A 403 on getHolding must not freeze
            // chart history, so the shared read pause is capped at one second.
            this.globalReadPausedUntil = Math.max(this.globalReadPausedUntil, Math.min(until, now + GLOBAL_PAUSE_CAP_MS));
        }
    }

    /** Escalating per-bucket backoff: repeated 403s on one endpoint back it off harder. */
    penalize(bucket, error, attempt) {
        const now = this.now();
        const waits = REFUSED_WAITS_MS[bucket];
        if (waits) return this.pauseLonger(bucket, waits, error, now);
        const recent = now - (this.strikeAt.get(bucket) || 0) < STRIKE_DECAY_MS;
        const strikes = (recent ? (this.strikes.get(bucket) || 0) : 0) + 1;
        this.strikes.set(bucket, strikes);
        this.strikeAt.set(bucket, now);
        const base = retryDelayMs(error, attempt);
        const escalated = Math.min(MAX_BUCKET_PAUSE_MS, base * (2 ** Math.max(0, strikes - 1)));
        this.pause(bucket, this.now() + escalated);
        return Math.min(base, escalated);
    }

    /** The next wait of the list. The refusals count until a request succeeds or there was none for CAREFUL_MS. */
    pauseLonger(bucket, waits, error, now) {
        const paused = this.pausedFor(bucket, now);
        // Refused together with the one that started this wait: it is the same refusal.
        if (paused > 0) return paused;
        const strikes = (this.refusedLately(bucket, now) ? (this.strikes.get(bucket) || 0) : 0) + 1;
        this.strikes.set(bucket, strikes);
        this.strikeAt.set(bucket, now);
        // Angel may ask for a longer wait itself.
        const wait = Math.max(waits[Math.min(strikes, waits.length) - 1], retryDelayMs(error, 0));
        this.pause(bucket, now + wait);
        return wait;
    }

    /** How long this endpoint still waits after a refusal. */
    pausedFor(bucket, now = this.now()) {
        return Math.max(0, (this.pausedUntil.get(bucket) || 0) - now);
    }

    bucketStrikes(bucket) {
        return this.strikes.get(bucket) || 0;
    }

    /**
     * Requests with the same dedupeKey share one answer: the last one when it is younger than
     * cacheTtlMs, else the one under way. fresh: the answer must be newer than this call.
     * priority: a number, or a function when it can change while the request waits in the queue.
     * maxWaitMs: give up when the request cannot be sent within this time.
     */
    schedule({ bucket, run, dedupeKey = null, cacheTtlMs = 0, fresh = false, retryable = false, priority = 0, maxWaitMs = Infinity }) {
        if (!bucket || typeof run !== 'function') {
            return Promise.reject(new Error('broker schedule requires bucket and run'));
        }
        if (dedupeKey) {
            const cached = this.cache.get(dedupeKey);
            if (!fresh && cached && this.now() - cached.at < cacheTtlMs) return Promise.resolve(cached.value);
            const pending = this.inflight.get(dedupeKey);
            if (pending && !(fresh && pending.item.sent)) return pending.promise;
        }
        const wait = this.delayFor(bucket);
        if (wait > maxWaitMs) return Promise.reject(limitUsedUpError(bucket, wait));

        let settle;
        const promise = new Promise((resolve, reject) => {
            settle = { resolve, reject };
        });
        const item = {
            bucket,
            run,
            dedupeKey,
            cacheTtlMs,
            retryable,
            get priority() {
                const value = Number(typeof priority === 'function' ? priority() : priority) || 0;
                return bucket === 'orderMutations' ? Math.max(BROKER_PRIORITY.order, value) : value;
            },
            seq: this.seq += 1,
            attempt: 0,
            notBefore: 0,
            expiresAt: this.now() + maxWaitMs,
            sent: false,
            ...settle
        };
        if (dedupeKey) this.inflight.set(dedupeKey, { promise, item });
        this.queue.push(item);
        if (this.pumping) this.wake();
        else void this.pump();
        return promise.finally(() => {
            if (dedupeKey && this.inflight.get(dedupeKey)?.promise === promise) this.inflight.delete(dedupeKey);
        });
    }

    /** The last answer is out of date (e.g. positions after a fill): the next reader asks again. */
    forget(dedupeKey) {
        this.cache.delete(dedupeKey);
    }

    async pump() {
        if (this.pumping) return;
        this.pumping = true;
        try {
            while (this.queue.length > 0) {
                const now = this.now();
                for (const item of this.queue.filter((queued) => queued.expiresAt <= now)) {
                    this.queue.splice(this.queue.indexOf(item), 1);
                    item.reject(limitUsedUpError(item.bucket, this.delayFor(item.bucket, now)));
                }
                if (this.queue.length === 0) break;
                // Highest priority ready item first (chart history beats background
                // polling), FIFO inside the same priority.
                let readyIndex = -1;
                let wait = 250;
                for (let i = 0; i < this.queue.length; i += 1) {
                    const item = this.queue[i];
                    const notBeforeDelay = Math.max(0, (item.notBefore || 0) - now);
                    const bucketDelay = this.delayFor(item.bucket, now);
                    const delay = Math.max(notBeforeDelay, bucketDelay);
                    if (delay === 0) {
                        const best = readyIndex === -1 ? null : this.queue[readyIndex];
                        if (!best || item.priority > best.priority || (item.priority === best.priority && item.seq < best.seq)) {
                            readyIndex = i;
                        }
                        continue;
                    }
                    wait = Math.min(wait, delay);
                }
                if (readyIndex === -1) {
                    await Promise.race([
                        this.sleep(wait),
                        new Promise((resolve) => { this.wakeSleeper = resolve; })
                    ]);
                    this.wakeSleeper = null;
                    continue;
                }
                const item = this.queue.splice(readyIndex, 1)[0];
                this.mark(item.bucket, this.now());
                item.sent = true;
                void this.finish(item);
            }
        } finally {
            this.pumping = false;
            if (this.queue.length > 0) void this.pump();
        }
    }

    async finish(item) {
        try {
            const value = await item.run();
            if (isBrokerRateLimitPayload(value)) {
                const err = new Error(String(value.message || value.errorMessage || 'HTTP 403 Access denied because of exceeding access rate'));
                err.status = Number(value.status ?? value.statusCode) || 403;
                err.rateLimited = true;
                err.payload = value;
                throw err;
            }
            this.strikes.delete(item.bucket);
            if (item.dedupeKey && item.cacheTtlMs > 0) {
                this.cache.set(item.dedupeKey, { at: this.now(), value });
            }
            item.resolve(value);
        } catch (error) {
            if (isBrokerRateLimit(error)) {
                const delay = this.penalize(item.bucket, error, item.attempt + 1);
                if (item.retryable && item.attempt < 2) {
                    item.attempt += 1;
                    item.notBefore = this.now() + delay;
                    item.sent = false;
                    this.queue.push(item);
                    void this.pump();
                    return;
                }
            }
            item.reject(error);
        }
    }
}

export const angelRateGate = new AngelRateGate();

export function brokerCall(bucket, run, options = {}) {
    return angelRateGate.schedule({
        bucket,
        run,
        dedupeKey: options.dedupeKey || null,
        cacheTtlMs: options.cacheTtlMs || 0,
        fresh: options.fresh === true,
        retryable: Boolean(options.retryable),
        priority: options.priority || 0,
        maxWaitMs: options.maxWaitMs ?? Infinity
    });
}

/**
 * A read whose answer can be trusted. The SDK never throws: a failed request comes back as {}, [],
 * { status: 500 } or { status: false }. Taken as an answer that would mean "no positions" or
 * "no orders", so here it is an error. No positions at all is { status: true, data: null }.
 * askedAt tells how old a shared answer is.
 */
export function brokerRead(bucket, run, options = {}) {
    return brokerCall(bucket, async () => {
        const askedAt = Date.now();
        const value = await run();
        // The gate itself waits and asks again when Angel's rate limit refused the request.
        if (isBrokerRateLimitPayload(value)) return value;
        if (value?.status !== true) throw new Error(`${bucket}: ${value?.message || 'the broker did not answer'}`);
        return { ...value, askedAt };
    }, { retryable: true, maxWaitMs: READ_MAX_WAIT_MS, ...options });
}

/** Like brokerRead(), for a list: `data` is always an array. */
export async function brokerReadList(bucket, run, options = {}) {
    const value = await brokerRead(bucket, run, options);
    return Array.isArray(value.data) ? value : { ...value, data: [] };
}
