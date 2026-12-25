import { EventEmitter } from 'node:events';

// A refresh the user asks for may still use an answer this old.
const FORCED_MAX_AGE_MS = 5_000;

/** Positions, holdings and funds of the live primary account, for the screens. */
export class AccountPollingService extends EventEmitter {
    liveBroker;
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

    constructor(liveBroker, shouldPoll = () => true) {
        super();
        this.liveBroker = liveBroker;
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
            // The broker object spaces the requests and shares its answers with the rest of the app.
            // A request that fails keeps the last known value.
            const opts = force ? { maxAgeMs: FORCED_MAX_AGE_MS } : undefined;
            const read = (method) => this.liveBroker[method](opts).catch(() => null);
            const positions = await read('getPositions');
            // Holdings (delivery stock) hardly change within a day, and Angel refuses frequent requests for them.
            const holdingsDue = force || Date.now() - this.lastHoldingsAt >= this.holdingsIntervalMs;
            const holdings = holdingsDue ? await read('getHoldings') : null;
            if (holdings) this.lastHoldingsAt = Date.now();
            const rms = await read('getFunds');
            if (!positions && !holdings && !rms) return;

            const posValue = positions || this.snapshot.positions;
            const holdingsValue = holdings || this.snapshot.holdings;
            const rmsValue = rms || this.snapshot.rms;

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
