import { EventEmitter } from 'node:events';
import { brokerCall } from '../broker/angelRateGate.js';

export class AccountPollingService extends EventEmitter {
    sessionManager;
    snapshot = {
        positions: [],
        holdings: [],
        rms: {},
        margin: {
            availableCash: 0,
            netMargin: 0,
            collateral: 0,
            utilisedMargin: 0
        },
        dayPnl: 0,
        updatedAt: 0
    };
    timer = null;
    isPolling = false;
    lastHoldingsAt = 0;
    holdingsIntervalMs = 5 * 60_000;
    shouldPoll;

    constructor(sessionManager, shouldPoll = () => true) {
        super();
        this.sessionManager = sessionManager;
        this.shouldPoll = typeof shouldPoll === 'function' ? shouldPoll : () => true;
    }

    start(intervalMs = 30_000) {
        if (this.timer) {
            return;
        }
        void this.poll();
        this.timer = setInterval(() => {
            void this.poll();
        }, intervalMs);
    }

    stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    getSnapshot() {
        return this.snapshot;
    }

    async poll({ force = false } = {}) {
        if (this.isPolling) {
            return;
        }
        if (!force && !this.shouldPoll()) {
            return;
        }
        this.isPolling = true;

        try {
            await this.sessionManager.getValidSession();
            const sdk = this.sessionManager.getSdk();

            // Stagger broker REST API calls sequentially with a 1-second delay
            // Angel One restricts account/order endpoints to 1 request/second.
            // Parallel Promise.allSettled bursts immediately trigger 403 Rate Limit.
            // getPosition and getHolding are documented at 1/sec, getRMS at 2/sec.
            // Excess calls return 403. Spacing is owned by angelRateGate, not by a local sleep.
            const positions = await brokerCall('getPosition', () => sdk.getPosition(), { retryable: true, dedupeKey: 'account:positions', cacheTtlMs: 5_000 }).catch(() => null);
            // Holdings (delivery stock) only change T+1, and Angel throttles getHolding
            // hard: polling it every 30s was the main source of 403s in LIVE mode.
            const holdingsDue = force || Date.now() - this.lastHoldingsAt >= this.holdingsIntervalMs;
            const holdings = holdingsDue
                ? await brokerCall('getHolding', () => sdk.getHolding(), { retryable: false, dedupeKey: 'account:holdings', cacheTtlMs: 60_000 }).catch(() => null)
                : null;
            if (holdingsDue && holdings && holdings.status !== false) this.lastHoldingsAt = Date.now();
            const rms = await brokerCall('getRMS', () => sdk.getRMS(), { retryable: true, dedupeKey: 'account:rms', cacheTtlMs: 5_000 }).catch(() => null);

            const posValue = positions && positions.status !== false ? positions : this.snapshot.positions;
            const holdingsValue = holdings && holdings.status !== false ? holdings : this.snapshot.holdings;
            const rmsValue = rms && rms.status !== false ? rms : this.snapshot.rms;

            const parsedMargin = this.parseMarginDetails(rmsValue);

            this.snapshot = {
                positions: posValue,
                holdings: holdingsValue,
                rms: rmsValue,
                margin: parsedMargin,
                dayPnl: this.estimateDayPnl(posValue),
                updatedAt: Date.now()
            };

            this.emit('snapshot', this.snapshot);
        } catch {
            // Keep previous snapshot on transient network failure
        } finally {
            this.isPolling = false;
        }
    }

    parseMarginDetails(rms) {
        const data = rms?.data ?? {};
        const toNum = (val) => {
            if (typeof val === 'number') return val;
            const parsed = parseFloat(val);
            return Number.isFinite(parsed) ? parsed : 0;
        };

        const availableCash = toNum(data.availablecash || data.net);
        const netMargin = toNum(data.net);
        const collateral = toNum(data.collateral);
        const utilisedMargin = toNum(data.utiliseddebits || data.utilisedexposure || data.utilisedspan);

        return {
            availableCash,
            netMargin,
            collateral,
            utilisedMargin
        };
    }

    estimateDayPnl(positions) {
        if (!positions || typeof positions !== 'object') {
            return 0;
        }
        const data = positions.data;
        if (!Array.isArray(data)) {
            return 0;
        }
        return data.reduce((acc, item) => {
            if (!item || typeof item !== 'object') {
                return acc;
            }
            const pnlRaw = item.pnl;
            const pnl = typeof pnlRaw === 'number' ? pnlRaw : Number(pnlRaw ?? 0);
            return Number.isFinite(pnl) ? acc + pnl : acc;
        }, 0);
    }
}
