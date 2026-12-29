import { useCallback, useEffect, useRef, useState } from 'react';
import { applyClosedCandle, applyTickToBar, bucketTime, sameBar, sanitizeCandles } from '../lib/indicators';
import { sameSymbol } from '../lib/symbols';

const TICK_MAX_AGE_MS = 12_000;

/**
 * History + live candle for one chart (terminal, option chain, automation strike).
 *
 * - Subscribes the backend chart room for symbol/interval and loads history
 *   from `chart:init` / `chart:reconciled`.
 * - Server candle events are coalesced to one paint per animation frame.
 * - A candle the server closed (candle:final) replaces the chart's bar exactly, so the
 *   chart shows the candle the automation judged; a difference is logged as an error.
 * - Live ticks only move the close / high / low of the server's forming bar between
 *   server updates. They never open a new bar (the server's candle:update does, with
 *   the true first tick as its open) and never change a closed bar.
 * - Switching timeframe on the same symbol keeps the old bars on screen until
 *   the new history arrives, and ignores ticks meanwhile (wrong bucket size).
 *
 * `fallbackLtp` seeds a one-bar chart when the server has no history yet.
 */
export function useLiveCandles({
    enabled = true,
    symbol,
    interval,
    exchange,
    token,
    tick,
    fallbackLtp = 0,
    subscribeChart,
    unsubscribeChart,
    addCandleListener
}) {
    const [candles, setCandles] = useState([]);
    const [liveCandle, setLiveCandleState] = useState(null);
    const [notice, setNotice] = useState('');

    // Mirror of liveCandle so event handlers never need a state updater with
    // side effects (StrictMode runs updaters twice).
    const liveRef = useRef(null);
    const prevSymbolRef = useRef(null);
    const switchingRef = useRef(false);
    const fallbackRef = useRef(fallbackLtp);
    fallbackRef.current = fallbackLtp;

    const setLive = useCallback((next) => {
        if (next === liveRef.current) return;
        liveRef.current = next;
        setLiveCandleState(next);
    }, []);

    const active = Boolean(enabled && symbol && subscribeChart && addCandleListener);

    useEffect(() => {
        if (!active) {
            prevSymbolRef.current = null;
            switchingRef.current = false;
            setCandles([]);
            setLive(null);
            setNotice('');
            return undefined;
        }

        const isSameSymbol = sameSymbol(prevSymbolRef.current, symbol);
        prevSymbolRef.current = symbol;
        switchingRef.current = isSameSymbol;

        subscribeChart(symbol, interval, {
            exchange: exchange || undefined,
            symboltoken: token || undefined
        });
        if (isSameSymbol) {
            setNotice('Updating timeframe…');
        } else {
            setCandles([]);
            setLive(null);
            setNotice(`Loading ${symbol} candles…`);
        }

        let alive = true;
        let pending = null;
        let paintFrame = 0;

        const removeListener = addCandleListener((event) => {
            if (!alive || !sameSymbol(event.symbol, symbol) || event.interval !== interval) return;

            if (event.type === 'candle:update' || event.type === 'candle:final' || event.type === 'chart:update') {
                switchingRef.current = false;
                setNotice('');
                if (event.type === 'candle:final') {
                    const shown = liveRef.current?.time === event.candle?.time ? liveRef.current : null;
                    setCandles((prev) => {
                        const { rows, mismatch } = applyClosedCandle(shown ? [...prev, shown] : prev, event.candle);
                        if (mismatch) {
                            console.error(`[chart] closed ${interval} candle of ${symbol} differs from the bar the chart had built`, mismatch);
                        }
                        return rows;
                    });
                }
                pending = event.candle;
                if (paintFrame) return;
                paintFrame = requestAnimationFrame(() => {
                    paintFrame = 0;
                    const next = pending;
                    pending = null;
                    // Also when only its status is new: a price that comes late must not change a closed bar.
                    if (next && !(sameBar(liveRef.current, next) && liveRef.current.status === next.status)) setLive(next);
                });
            } else if (event.type === 'chart:init' || event.type === 'chart:reconciled') {
                switchingRef.current = false;
                if (Array.isArray(event.candles) && event.candles.length > 0) {
                    setCandles(sanitizeCandles(event.candles));
                    setLive(null);
                    setNotice(event.stale ? (event.message || '') : '');
                } else {
                    const ltp = Number(fallbackRef.current);
                    if (!liveRef.current && Number.isFinite(ltp) && ltp > 0) {
                        setLive(applyTickToBar(null, ltp, bucketTime(Date.now(), interval)));
                    }
                    setNotice(event.message || '');
                }
            }
        });

        return () => {
            alive = false;
            if (paintFrame) cancelAnimationFrame(paintFrame);
            unsubscribeChart?.(symbol, interval);
            removeListener();
        };
    }, [active, symbol, exchange, token, interval, subscribeChart, unsubscribeChart, addCandleListener, setLive]);

    // Live WebSocket tick -> forming candle.
    useEffect(() => {
        if (!active || switchingRef.current || !tick || tick.stale) return;
        const raw = tick.tick || tick;
        const ltp = Number(raw?.ltp);
        if (!Number.isFinite(ltp) || ltp <= 0) return;
        if (tick.updatedAt && Date.now() - tick.updatedAt > TICK_MAX_AGE_MS) return;

        const bucket = bucketTime(raw.exchangeTimestamp || tick.updatedAt || Date.now(), interval);
        const prev = liveRef.current;
        // Only the server opens and closes bars: a tick for another minute, or for a bar the
        // server already closed, waits for the server's own update.
        if (!prev || bucket !== prev.time || prev.status === 'finalized') return;
        const next = applyTickToBar(prev, ltp, bucket);
        if (!sameBar(prev, next)) setLive(next);
    }, [active, tick, interval, setLive]);

    return { candles, liveCandle, notice };
}
