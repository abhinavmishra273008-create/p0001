import { useEffect, useRef, useState } from 'react';
import { RECORDING_API, useApi } from '../lib/apiContext';
import { readCandles, saveCandles } from '../lib/chartCache';
import { ChartSession } from '../lib/chartSession';
import { INTERVAL_SECONDS } from '../lib/indicators';
import { sameSymbol } from '../lib/symbols';

// With waitForPast a chart of fewer bars than this is not drawn before the broker's answer, for at most this long.
const FEW_BARS = 10;
const WAIT_FOR_PAST_MS = 15_000;
const NO_CANDLES = [];
const NO_VIEW = { key: '', candles: NO_CANDLES, liveCandle: null, notice: '', pastPending: false };

// The candles of the last charts that were open: going back to one shows it at once, while the server sends its
// newest candles. Kept per subscribe function, so the charts of a recording never mix with the live ones.
const MAX_KEPT_CHARTS = 24;
const keptCharts = new WeakMap(); // subscribeChart -> Map(`SYMBOL:INTERVAL` -> candles)

const chartKey = (symbol, interval) => `${String(symbol).toUpperCase()}:${interval}`;

function keepChart(owner, key, candles) {
    if (!keptCharts.has(owner)) keptCharts.set(owner, new Map());
    const kept = keptCharts.get(owner);
    kept.delete(key);
    kept.set(key, candles);
    if (kept.size > MAX_KEPT_CHARTS) kept.delete(kept.keys().next().value);
}

/**
 * History + live candle for one chart (terminal, option chain, automation strike). What happens to the candles is in
 * ChartSession: one for each symbol and timeframe, so nothing of the last chart can get into the next one.
 *
 * - Subscribes the backend chart room for symbol/interval, which answers with the history.
 * - A chart that was open before is drawn from its kept candles at once, after a refresh from those saved in the
 *   browser. Otherwise there are no candles until the history arrives; CandleChart keeps the last drawing meanwhile.
 *
 * `waitForPast`: "Loading" instead of a chart of only the last few live bars, until the past candles come.
 */
export function useLiveCandles({
    enabled = true,
    symbol,
    interval,
    exchange,
    token,
    tick,
    waitForPast = false,
    subscribeChart,
    unsubscribeChart,
    addCandleListener
}) {
    const [shown, setShown] = useState(NO_VIEW);
    const sessionRef = useRef(null);
    const isRecording = useApi() === RECORDING_API;
    const active = Boolean(enabled && symbol && subscribeChart && addCandleListener);
    const key = active ? chartKey(symbol, interval) : '';

    useEffect(() => {
        if (!active) {
            setShown(NO_VIEW);
            return undefined;
        }
        const kept = keptCharts.get(subscribeChart)?.get(key);
        let saved = null;
        const session = new ChartSession({
            symbol,
            interval,
            kept,
            onView: (view) => {
                setShown({ key, ...view });
                if (isRecording || session.loading || view.candles === saved) return;
                saved = view.candles;
                saveCandles(key, saved, INTERVAL_SECONDS[interval] || 60);
            }
        });
        sessionRef.current = session;
        const removeListener = addCandleListener((event) => {
            if (sameSymbol(event.symbol, symbol) && event.interval === interval) session.onEvent(event);
        });
        subscribeChart(symbol, interval, {
            exchange: exchange || undefined,
            symboltoken: token || undefined
        });
        session.paint();
        if (!kept && !isRecording) void readCandles(key).then((candles) => session.showSaved(candles));
        const pastTimer = setTimeout(() => session.stopWaiting(), WAIT_FOR_PAST_MS);

        return () => {
            clearTimeout(pastTimer);
            session.stop();
            sessionRef.current = null;
            if (session.candles.length > 0) keepChart(subscribeChart, key, session.candles);
            unsubscribeChart?.(symbol, interval);
            removeListener();
        };
    }, [active, key, symbol, interval, exchange, token, isRecording, subscribeChart, unsubscribeChart, addCandleListener]);

    useEffect(() => {
        sessionRef.current?.onTick(tick);
    }, [tick]);

    if (!active) return NO_VIEW;
    // Not the chart asked for yet: its candles must not be read as those of the new one.
    const view = shown.key === key ? shown : null;
    if (!view || (waitForPast && view.pastPending && view.candles.length < FEW_BARS)) {
        return { candles: NO_CANDLES, liveCandle: null, notice: `Loading ${symbol} candles…` };
    }
    return view;
}
