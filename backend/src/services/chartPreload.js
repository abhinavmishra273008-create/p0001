import { logWarn } from '../logger.js';

// Strikes loaded on each side of the one a rule or an open chart is on.
const STRIKES_EACH_SIDE = 3;
// More than are planned at once: contracts the market moved away from stay ready, and in market hours they keep
// their live prices until the close.
const MAX_CONTRACTS = 30;
const MAX_CONTRACTS_IN_MARKET = 100;
const CHECK_MS = 1_000;
// The broker has a finished minute a moment later.
const AFTER_MINUTE_MS = 4_000;
const RETRY_MS = 5 * 60_000;
const MAX_RETRY_MS = 30 * 60_000;

/**
 * Keeps the charts ready that are likely to be opened next, so they open without waiting for the broker: the strikes
 * around those of the rules and of the open charts, CE and PE, and their index. They get live prices, and their
 * 1-minute candles are loaded once, one contract at a time and only while the broker's limit has room for it.
 */
export class ChartPreload {
    constructor({ instrumentService, candles, getCentres, canLoad, isMarketOpen, onChange }) {
        Object.assign(this, { instrumentService, candles, getCentres, canLoad, isMarketOpen, onChange });
        this.contracts = new Map(); // symbol -> { instrument, loaded, notBefore, retryMs }
        this.checking = false;
    }

    start() {
        this.timer = setInterval(() => {
            void this.check().catch((error) => logWarn('Charts could not be loaded ahead', { error: error?.message }));
        }, CHECK_MS);
        this.timer.unref?.();
    }

    stop() {
        clearInterval(this.timer);
    }

    /** The contracts that need live prices. */
    instruments() {
        return Array.from(this.contracts.values(), ({ instrument }) => instrument);
    }

    /** An option and its neighbours with their index, the nearest strike first. */
    around(centre) {
        const spot = centre?.name ? this.instrumentService.getSpotInstrument(centre.name) : null;
        const options = centre?.expiry && centre.strike > 0 ? this.instrumentService.getOptionsByUnderlyingAndExpiry(centre.name, centre.expiry) : [];
        const strikes = [...new Set(options.map(({ strike }) => strike))];
        const at = strikes.indexOf(centre?.strike);
        if (at < 0) return [];
        const away = new Map(strikes.map((strike, index) => [strike, Math.abs(index - at)]));
        const near = options.filter(({ strike }) => away.get(strike) <= STRIKES_EACH_SIDE)
            .sort((a, b) => away.get(a.strike) - away.get(b.strike));
        return [spot, ...near].filter(Boolean);
    }

    async plan() {
        const wanted = new Map();
        for (const centre of await this.getCentres()) {
            for (const instrument of this.around(centre)) wanted.set(instrument.symbol, instrument);
        }
        const max = this.isMarketOpen() ? MAX_CONTRACTS_IN_MARKET : MAX_CONTRACTS;
        const before = this.contracts;
        const next = new Map();
        for (const [symbol, instrument] of wanted) {
            if (next.size >= max) break;
            next.set(symbol, before.get(symbol) || { instrument, loaded: false, notBefore: this.firstLoadAt(), retryMs: RETRY_MS });
        }
        const isNew = [...next.keys()].some((symbol) => !before.has(symbol));
        for (const [symbol, entry] of before) {
            if (next.size >= max) break;
            if (!next.has(symbol)) next.set(symbol, entry);
        }
        this.contracts = next;
        if (isNew) this.onChange();
    }

    /** Its live prices start in the middle of a minute: one request after that minute has all of it. */
    firstLoadAt(now = Date.now()) {
        return this.isMarketOpen() ? (Math.floor((now + CHECK_MS) / 60_000) + 1) * 60_000 + AFTER_MINUTE_MS : now;
    }

    async check() {
        if (this.checking) return;
        this.checking = true;
        try {
            await this.plan();
            if (!this.canLoad()) return;
            const now = Date.now();
            const due = [...this.contracts].find(([symbol, entry]) => now >= entry.notBefore && (!entry.loaded || this.candles.missesTicks(symbol)));
            if (!due) return;
            const [symbol, entry] = due;
            const loaded = await this.candles.loadAhead(entry.instrument).catch(() => false);
            entry.loaded ||= loaded;
            const complete = loaded && !this.candles.missesTicks(symbol);
            entry.notBefore = complete ? 0 : Date.now() + entry.retryMs;
            entry.retryMs = complete ? RETRY_MS : Math.min(MAX_RETRY_MS, entry.retryMs * 2);
        } finally {
            this.checking = false;
        }
    }
}
