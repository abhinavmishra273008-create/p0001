import { applyClosedCandle, applyTickToBar, bucketTime, sameBar, sanitizeCandles } from './indicators';

const TICK_MAX_AGE_MS = 12_000;
/** Prices move the last candle at most this often: 4 times a second. */
export const PAINT_MS = 250;

/** The server's list, after the older candles the chart has already: a shorter list never makes the chart shorter. */
export function withOlder(shown, candles) {
    const rows = sanitizeCandles(candles);
    if (!rows.length || !shown.length || shown[0].time >= rows[0].time) return rows;
    return sanitizeCandles([...shown.filter((bar) => bar.time < rows[0].time), ...rows]);
}

/**
 * The candles of one chart (one symbol, one timeframe) from its opening to its closing, outside React.
 *
 * - Until the server's candles are there, live candles wait and are added to them afterwards. Saved ones may be
 *   shown meanwhile.
 * - A candle the server closed replaces the chart's bar exactly, so the chart shows the candle the automation judged;
 *   a difference is logged as an error.
 * - Prices only move the close / high / low of the server's forming bar. They never open a bar (the server does, with
 *   the true first price as its open) and never change a closed one.
 * - `onView({ candles, liveCandle, notice, pastPending })`: at once for the first candles, then at most every PAINT_MS.
 */
export class ChartSession {
    constructor({ symbol, interval, kept = null, onView }) {
        Object.assign(this, { symbol, interval, onView });
        this.candles = kept || [];
        this.live = null;
        this.loading = true;
        this.early = { closed: [], live: null }; // what came while loading
        this.waiting = true; // the broker's candles are not complete: a live candle does not take the message away
        this.pastPending = true;
        this.notice = this.openingNotice();
        this.paintTimer = 0;
        this.paintedAt = 0;
    }

    openingNotice() {
        return `${this.candles.length ? 'Updating' : 'Loading'} ${this.symbol} candles…`;
    }

    /** Candles saved in this browser, unless the server was faster. */
    showSaved(candles) {
        if (!this.loading || this.candles.length || !candles?.length) return;
        this.candles = sanitizeCandles(candles);
        this.notice = this.openingNotice();
        this.paint();
    }

    onEvent(event) {
        if (event.type === 'chart:init' || event.type === 'chart:reconciled') this.onHistory(event);
        else if (event.candle) {
            if (this.loading) {
                if (event.type === 'candle:final') this.early.closed.push(event.candle);
                this.early.live = event.candle;
                return;
            }
            if (!this.waiting) this.notice = '';
            if (event.type === 'candle:final') {
                this.close(event.candle);
                this.live = event.candle;
                this.paintSoon();
            // Also when only its status is new: a price that comes late must not change a closed bar.
            } else if (!sameBar(this.live, event.candle) || this.live.status !== event.candle.status) {
                this.live = event.candle;
                this.paintSoon();
            }
        }
    }

    onHistory(event) {
        const recording = event.source === 'recording';
        this.waiting = Boolean(event.stale && event.message);
        if (!event.moreToCome) this.pastPending = false;
        if (event.candles?.length > 0) {
            this.candles = withOlder(recording ? [] : this.candles, event.candles);
            // The list has the forming bar too, unless it was made before that bar began.
            if (recording || !(this.live?.time > this.lastTime())) this.live = null;
            this.notice = event.stale ? (event.message || '') : '';
        } else {
            this.notice = event.message || '';
        }
        const first = this.loading;
        this.addEarly();
        if (first || recording) this.paint();
        else this.paintSoon();
    }

    /** The history takes too long: the live candles are shown without it. */
    stopWaiting() {
        this.pastPending = false;
        this.addEarly();
        this.paint();
    }

    addEarly() {
        if (!this.loading) return;
        this.loading = false;
        const { closed, live } = this.early;
        this.early = { closed: [], live: null };
        for (const candle of closed) if (candle.time >= this.lastTime()) this.close(candle);
        if (live?.time > this.lastTime()) this.live = live;
    }

    close(candle) {
        const shown = this.live?.time === candle.time ? this.live : null;
        const { rows, mismatch } = applyClosedCandle(shown ? [...this.candles.filter((bar) => bar.time < shown.time), shown] : this.candles, candle);
        if (mismatch) console.error(`[chart] closed ${this.interval} candle of ${this.symbol} differs from the bar the chart had built`, mismatch);
        this.candles = rows;
    }

    onTick(tick) {
        if (this.loading || !tick || tick.stale) return;
        const raw = tick.tick || tick;
        const ltp = Number(raw?.ltp);
        if (!Number.isFinite(ltp) || ltp <= 0) return;
        if (tick.updatedAt && Date.now() - tick.updatedAt > TICK_MAX_AGE_MS) return;
        const bucket = bucketTime(raw.exchangeTimestamp || tick.updatedAt || Date.now(), this.interval);
        // A price of another minute, or of a bar the server closed already, waits for the server's own update.
        if (!this.live || bucket !== this.live.time || this.live.status === 'finalized') return;
        const next = applyTickToBar(this.live, ltp, bucket);
        if (sameBar(this.live, next)) return;
        this.live = next;
        this.paintSoon();
    }

    lastTime() {
        return this.candles[this.candles.length - 1]?.time || 0;
    }

    paintSoon() {
        if (this.paintTimer) return;
        const wait = this.paintedAt + PAINT_MS - performance.now();
        if (wait <= 0) this.paint();
        else this.paintTimer = setTimeout(() => this.paint(), wait);
    }

    paint() {
        clearTimeout(this.paintTimer);
        this.paintTimer = 0;
        this.paintedAt = performance.now();
        this.onView({ candles: this.candles, liveCandle: this.live, notice: this.notice, pastPending: this.pastPending });
    }

    stop() {
        clearTimeout(this.paintTimer);
        this.onView = () => {};
    }
}
