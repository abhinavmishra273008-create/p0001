export class AccountPollingService {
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

    constructor(sessionManager) {
        this.sessionManager = sessionManager;
    }

    start(intervalMs = 10_000) {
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

    async poll() {
        try {
            await this.sessionManager.getValidSession();
            const sdk = this.sessionManager.getSdk();
            const [positions, holdings, rms] = await Promise.allSettled([
                sdk.getPosition(),
                sdk.getHolding(),
                sdk.getRMS()
            ]);

            const posValue = positions.status === 'fulfilled' ? positions.value : [];
            const holdingsValue = holdings.status === 'fulfilled' ? holdings.value : [];
            const rmsValue = rms.status === 'fulfilled' ? rms.value : {};

            const parsedMargin = this.parseMarginDetails(rmsValue);

            this.snapshot = {
                positions: posValue,
                holdings: holdingsValue,
                rms: rmsValue,
                margin: parsedMargin,
                dayPnl: this.estimateDayPnl(posValue),
                updatedAt: Date.now()
            };
        } catch {
            // Keep previous snapshot on transient network failure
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
