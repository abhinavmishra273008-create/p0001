// The live automation path, shared by server.js and the tick replay (scripts/replayTicks.js),
// so a replay runs exactly the code that trades:
//
//   raw tick -> [recorder] -> risk stops -> candle aggregator -> candle events -> signal manager
//
// Events are handled one at a time per symbol, in arrival order: a tick or candle close
// is never judged while an earlier event of the same symbol (e.g. its exit order) is still
// running, and none is dropped. Every tick event is evaluated (no throttle, no coalescing).
//
// It also keeps a copy of every closed candle as the automation judged it, and reports
// loudly when a chart / history candle for the same minute differs (candle:mismatch).
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import { logError, logWarn } from '../logger.js';

const PRICE_EPS = 1e-6;
const MAX_CLOSED_PER_SERIES = 1_500;

function pickBar(bar) {
    return {
        time: Number(bar.time),
        open: Number(bar.open),
        high: Number(bar.high),
        low: Number(bar.low),
        close: Number(bar.close),
        volume: Number(bar.volume) || 0
    };
}

/** Fields where two bars of the same minute differ. */
export function diffBars(a, b, { volume = true } = {}) {
    const fields = ['open', 'high', 'low', 'close'];
    const out = fields.filter((f) => !(Math.abs(Number(a[f]) - Number(b[f])) <= PRICE_EPS));
    if (volume && (Number(a.volume) || 0) !== (Number(b.volume) || 0)) out.push('volume');
    return out;
}

export class AutomationPipeline extends EventEmitter {
    constructor({ candleAggregator, signalManager, extraManagers = [], riskService = null, tickRecorder = null, onTick = null } = {}) {
        super();
        this.candleAggregator = candleAggregator;
        this.signalManager = signalManager;
        this.extraManagers = Array.isArray(extraManagers) ? extraManagers.filter(Boolean) : [];
        this.riskService = riskService;
        this.tickRecorder = tickRecorder;
        this.onTick = typeof onTick === 'function' ? onTick : null;
        this.queues = new Map(); // symbol -> tail promise
        this.closed = new Map(); // `${symbol}:${interval}` -> Map(time -> bar as judged at its close)
        this.listeners = null;
        this.stats = { ticks: 0, events: 0, errors: 0, mismatches: 0 };
    }

    start() {
        if (this.listeners || !this.candleAggregator) return this;
        const onUpdate = (event) => this.handleCandleEvent('candle:tick', event);
        const onFinal = (event) => this.handleCandleEvent('candle:final', event);
        this.candleAggregator.on('candle:update', onUpdate);
        this.candleAggregator.on('candle:final', onFinal);
        // The broker completed candles that missed ticks: from now on these are the right ones.
        const onRepaired = ({ symbol, interval, closed }) => {
            const series = this.closed.get(`${symbol}:${interval}`);
            for (const candle of closed) if (series?.has(candle.time)) series.set(candle.time, pickBar(candle));
        };
        this.candleAggregator.on('candle:repaired', onRepaired);
        this.listeners = { onUpdate, onFinal, onRepaired };
        return this;
    }

    stop() {
        if (!this.listeners) return;
        this.candleAggregator.off('candle:update', this.listeners.onUpdate);
        this.candleAggregator.off('candle:final', this.listeners.onFinal);
        this.candleAggregator.off('candle:repaired', this.listeners.onRepaired);
        this.listeners = null;
    }

    /** Run `task` after every earlier task of the same symbol. Errors are logged, never thrown. */
    enqueue(symbol, task) {
        const key = String(symbol || '');
        const prev = this.queues.get(key) || Promise.resolve();
        const next = prev.then(task).catch((error) => {
            this.stats.errors += 1;
            logError('Automation event failed', { symbol: key, error: error instanceof Error ? error.message : String(error) });
        });
        this.queues.set(key, next);
        void next.finally(() => {
            if (this.queues.get(key) === next) this.queues.delete(key);
        });
        return next;
    }

    /** Resolves once every queued event has been handled. */
    async idle() {
        while (this.queues.size > 0) {
            await Promise.all(Array.from(this.queues.values()));
        }
    }

    /** One raw tick from the feed. `receivedAt` is when it arrived (local ms). */
    ingestTick(symbolRef, tick, receivedAt = Date.now()) {
        if (!symbolRef?.symbol || !tick) return;
        const receivedPerf = performance.now();
        this.stats.ticks += 1;
        this.tickRecorder?.record(symbolRef, tick, receivedAt);
        this.onTick?.(symbolRef, tick, receivedAt);
        const symbol = symbolRef.symbol;
        const ltp = Number(tick.ltp || 0);
        if (ltp > 0 && this.riskService?.processTick) {
            // Stops first: an SL hit on this tick closes the position before the rule sees it.
            this.enqueue(symbol, () => this.riskService.processTick(symbol, ltp, { tickReceivedAt: receivedAt, tickReceivedPerf: receivedPerf }));
        }
        // Strategy fast tick exits (e.g. Algo 2 target/C2C/universal profit) run right behind risk stops,
        // before candle aggregation so open exits are never delayed by candle/indicator work.
        if (ltp > 0 && this.extraManagers.length > 0) {
            for (const mgr of this.extraManagers) {
                if (typeof mgr?.processTick === 'function') {
                    this.enqueue(symbol, () => mgr.processTick(symbol, ltp, receivedAt, { tickReceivedAt: receivedAt, tickReceivedPerf: receivedPerf }));
                }
            }
        }
        // Synchronous: candles follow ticks in arrival order; the events it emits queue up behind stop/exit checks.
        this._lastTickPerf = receivedPerf;
        this.candleAggregator?.processTick(symbolRef, tick, receivedAt);
    }

    handleCandleEvent(type, event) {
        if (!event?.symbol || !event.candle) return;
        const isClose = type === 'candle:final';
        // A snapshot: the aggregator keeps mutating its forming candle while this waits in the queue.
        const candle = { ...event.candle };
        if (isClose) this.rememberClosed(event.symbol, event.interval, candle);
        const allManagers = [this.signalManager, ...this.extraManagers].filter(Boolean);
        const activeManagers = allManagers.filter((mgr) => {
            const used = mgr?.signalIntervalsInUse?.();
            return !used || used.has(event.interval);
        });
        if (activeManagers.length === 0) return;
        this.stats.events += 1;
        const payload = {
            type,
            symbol: event.symbol,
            interval: event.interval,
            candle,
            // Tick events: when that tick arrived. A clock close has no tick: when the clock closed it.
            receivedAt: event.receivedAt ?? (isClose ? Date.now() : (candle.lastUpdated ?? null)),
            receivedPerf: isClose ? performance.now() : (this._lastTickPerf ?? performance.now()),
            boundaryMs: event.boundaryMs ?? null,
            closedBy: event.closedBy ?? null
        };
        this.enqueue(event.symbol, async () => {
            for (const mgr of activeManagers) {
                await mgr.processCandleEvent?.(payload);
            }
        });
    }

    rememberClosed(symbol, interval, candle) {
        const key = `${symbol}:${interval}`;
        let series = this.closed.get(key);
        if (!series) {
            series = new Map();
            this.closed.set(key, series);
        }
        const bar = pickBar(candle);
        series.set(bar.time, bar);
        if (series.size > MAX_CLOSED_PER_SERIES) series.delete(series.keys().next().value);
        // The bar the aggregator committed to history must be the bar the rules judged.
        const history = this.candleAggregator?.getHistory?.(symbol, interval) || [];
        for (let i = history.length - 1; i >= 0 && i >= history.length - 5; i -= 1) {
            if (Number(history[i].time) !== bar.time) continue;
            this.reportMismatches('history', symbol, interval, [history[i]]);
            break;
        }
    }

    /** Closed candles as the automation judged them (for one symbol / interval). */
    closedCandles(symbol, interval) {
        return Array.from(this.closed.get(`${symbol}:${interval}`)?.values() || []);
    }

    /**
     * Debug check: every candle the chart shows for a minute the automation closed must be
     * identical to the automation's. Returns the mismatches (also emitted and logged loudly).
     */
    compareChartCandles(symbol, interval, chartCandles, source = 'chart') {
        return this.reportMismatches(source, symbol, interval, chartCandles);
    }

    /** Re-check the aggregator's whole history against the closed-candle snapshots. */
    verifyHistory(symbol, interval) {
        return this.reportMismatches('history', symbol, interval, this.candleAggregator?.getHistory?.(symbol, interval) || []);
    }

    reportMismatches(source, symbol, interval, bars) {
        const series = this.closed.get(`${symbol}:${interval}`);
        if (!series || !Array.isArray(bars) || bars.length === 0) return [];
        const out = [];
        for (const bar of bars) {
            const judged = series.get(Number(bar?.time));
            if (!judged) continue;
            const fields = diffBars(judged, bar);
            if (fields.length === 0) continue;
            const mismatch = { source, symbol, interval, time: judged.time, fields, automation: judged, other: pickBar(bar) };
            out.push(mismatch);
            this.stats.mismatches += 1;
            this.emit('candle:mismatch', mismatch);
        }
        if (out.length) {
            logWarn(`!!! CANDLE MISMATCH: ${out.length} closed ${interval} candle(s) of ${symbol} differ between the automation and the ${source} !!!`, {
                first: out[0]
            });
        }
        return out;
    }
}
