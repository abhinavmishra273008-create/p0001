import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { backendWsUrl, getAuthToken } from '../lib/api';

function tickLtp(row) {
    return row?.tick?.ltp ?? row?.ltp;
}

function tickVolume(row) {
    return row?.tick?.volume ?? row?.volume;
}

function tickOi(row) {
    return row?.tick?.openInterest ?? row?.openInterest;
}

function sameTick(a, b) {
    return Boolean(a && b)
        && tickLtp(a) === tickLtp(b)
        && tickVolume(a) === tickVolume(b)
        && tickOi(a) === tickOi(b)
        && a.stale === b.stale;
}

/**
 * Merge a delta (`{ SYMBOL: record }` plus a `removed` list) into the current
 * map. Returns the same object when nothing visible changed so React skips
 * the render; otherwise a new object that reuses unchanged records.
 */
function mergeTicks(prev, changed, removed) {
    let next = null;
    for (const [symbol, record] of Object.entries(changed || {})) {
        if (sameTick(prev[symbol], record)) continue;
        if (!next) next = { ...prev };
        next[symbol] = record;
    }
    for (const symbol of removed || []) {
        if (!(symbol in (next || prev))) continue;
        if (!next) next = { ...prev };
        delete next[symbol];
    }
    return next || prev;
}

export function useBackendSocket(enabled) {
    const [connectionState, setConnectionState] = useState('DISCONNECTED');
    const [feedState, setFeedState] = useState({ state: 'DISCONNECTED', lastTickTime: 0, isStale: false });
    const [recorderState, setRecorderState] = useState({ displayStatus: 'Stopped', recording: false, lastSavedAt: null, gapsLogged: 0 });
    const [watchlist, setWatchlist] = useState([]);
    const [ticks, setTicks] = useState({});
    const [accountSnapshot, setAccountSnapshot] = useState(null);
    // Recording mode: the open recording, its prices and its charts, apart from the live ones.
    const [recordingSession, setRecordingSession] = useState(null);
    const [recordingTicks, setRecordingTicks] = useState({});
    const recordingListenersRef = useRef(new Set());
    const recordingChartsRef = useRef(new Map()); // `${symbol}:${interval}` -> { symbol, interval, count }
    const wsRef = useRef(null);
    const candleListenersRef = useRef(new Set());
    const chartSubsRef = useRef(new Map());
    const chartRefCountRef = useRef(new Map());
    const pendingRef = useRef([]);

    useEffect(() => {
        if (!enabled) {
            wsRef.current?.close();
            wsRef.current = null;
            setConnectionState('DISCONNECTED');
            return undefined;
        }

        let stopped = false;
        let retry = 0;
        let socket = null;
        let retryTimer = 0;

        const connect = () => {
            if (stopped) return;
            socket = new WebSocket(backendWsUrl());
            wsRef.current = socket;
            setConnectionState('RECONNECTING');

            socket.onopen = () => {
                if (stopped) return;
                retry = 0;
                setConnectionState('CONNECTED');
                const token = getAuthToken();
                if (token) socket.send(JSON.stringify({ type: 'auth', token }));
                const queued = pendingRef.current.splice(0);
                for (const payload of queued) {
                    socket.send(JSON.stringify(payload));
                }
                for (const sub of chartSubsRef.current.values()) {
                    socket.send(JSON.stringify({ type: 'chart:subscribe', ...sub }));
                }
                for (const { symbol, interval } of recordingChartsRef.current.values()) {
                    socket.send(JSON.stringify({ type: 'recording:subscribe', symbol, interval }));
                }
            };

            socket.onclose = () => {
                if (wsRef.current === socket) wsRef.current = null;
                if (stopped) return;
                setConnectionState('DISCONNECTED');
                const wait = Math.min(10_000, 500 * (2 ** retry));
                retry += 1;
                retryTimer = window.setTimeout(connect, wait);
            };

            socket.onmessage = (event) => {
                try {
                    const payload = JSON.parse(event.data);

                    if (payload.type === 'recording') {
                        if (payload.state !== undefined) setRecordingSession(payload.state);
                        if (payload.state === null) setRecordingTicks({});
                        else if (payload.ticks) setRecordingTicks((prev) => mergeTicks(prev, payload.ticks));
                        if (payload.event) {
                            for (const listener of recordingListenersRef.current) listener(payload.event);
                        }
                        return;
                    }

                    if (payload.streamState) {
                        setConnectionState((prev) => (prev === payload.streamState ? prev : payload.streamState));
                    }
                    if (payload.feedState) {
                        setFeedState((prev) => (
                            prev.state === payload.feedState.state
                                && prev.lastTickTime === payload.feedState.lastTickTime
                                && prev.isStale === payload.feedState.isStale
                                ? prev
                                : payload.feedState
                        ));
                    }
                    if (payload.watchlist) {
                        setWatchlist(payload.watchlist);
                    }
                    if (payload.ticks) {
                        if (payload.delta) {
                            setTicks((prev) => mergeTicks(prev, payload.ticks, payload.removed));
                        } else {
                            // Full snapshot (bootstrap after connect/reconnect) replaces state.
                            setTicks(payload.ticks);
                        }
                    }
                    if (payload.type === 'account:snapshot' && payload.snapshot) {
                        setAccountSnapshot(payload.snapshot);
                    }
                    if (payload.type === 'feed:health' && payload.feedState) {
                        setFeedState(payload.feedState);
                    }
                    if (payload.recorder) {
                        setRecorderState(payload.recorder);
                    }

                    if (
                        payload.type === 'candle:update'
                        || payload.type === 'candle:final'
                        || payload.type === 'chart:init'
                        || payload.type === 'chart:update'
                        || payload.type === 'chart:reconciled'
                        || payload.type === 'algo:status'
                        || payload.type === 'haHold:status'
                    ) {
                        for (const listener of candleListenersRef.current) {
                            listener(payload);
                        }
                    }
                } catch {
                    // Ignore parse errors
                }
            };
        };

        connect();

        return () => {
            stopped = true;
            window.clearTimeout(retryTimer);
            socket?.close();
        };
    }, [enabled]);

    const send = useCallback((payload) => {
        if (wsRef.current?.readyState === WebSocket.OPEN) {
            wsRef.current.send(JSON.stringify(payload));
            return;
        }
        pendingRef.current.push(payload);
        if (pendingRef.current.length > 50) pendingRef.current.shift();
    }, []);

    const subscribeChart = useCallback((symbol, interval = 'ONE_MINUTE', extra = {}) => {
        if (!symbol) return;
        const key = `${symbol}:${interval}`;
        const sub = { symbol, interval, ...extra };
        chartSubsRef.current.set(key, sub);
        // Several charts (main chart, option chain, automation) can show the same
        // symbol; count them so one closing does not stop the others' feed.
        chartRefCountRef.current.set(key, (chartRefCountRef.current.get(key) || 0) + 1);
        if (wsRef.current?.readyState === WebSocket.OPEN) {
            wsRef.current.send(JSON.stringify({ type: 'chart:subscribe', ...sub }));
        }
    }, []);

    const unsubscribeChart = useCallback((symbol, interval = 'ONE_MINUTE') => {
        if (!symbol) return;
        const key = `${symbol}:${interval}`;
        const remaining = (chartRefCountRef.current.get(key) || 1) - 1;
        if (remaining > 0) {
            chartRefCountRef.current.set(key, remaining);
            return;
        }
        chartRefCountRef.current.delete(key);
        chartSubsRef.current.delete(key);
        if (wsRef.current?.readyState === WebSocket.OPEN) {
            wsRef.current.send(JSON.stringify({ type: 'chart:unsubscribe', symbol, interval }));
        }
    }, []);

    const addCandleListener = useCallback((callback) => {
        candleListenersRef.current.add(callback);
        return () => {
            candleListenersRef.current.delete(callback);
        };
    }, []);

    const subscribeRecordingChart = useCallback((symbol, interval = 'ONE_MINUTE') => {
        if (!symbol) return;
        const key = `${symbol}:${interval}`;
        const count = (recordingChartsRef.current.get(key)?.count || 0) + 1;
        recordingChartsRef.current.set(key, { symbol, interval, count });
        if (wsRef.current?.readyState === WebSocket.OPEN) {
            wsRef.current.send(JSON.stringify({ type: 'recording:subscribe', symbol, interval }));
        }
    }, []);

    const unsubscribeRecordingChart = useCallback((symbol, interval = 'ONE_MINUTE') => {
        const key = `${symbol}:${interval}`;
        const chart = recordingChartsRef.current.get(key);
        if (!chart) return;
        if (chart.count > 1) recordingChartsRef.current.set(key, { ...chart, count: chart.count - 1 });
        else recordingChartsRef.current.delete(key);
    }, []);

    const addRecordingListener = useCallback((callback) => {
        recordingListenersRef.current.add(callback);
        return () => {
            recordingListenersRef.current.delete(callback);
        };
    }, []);

    const sortedWatchlist = useMemo(() => {
        return [...watchlist].sort((a, b) => a.symbol.localeCompare(b.symbol));
    }, [watchlist]);

    return {
        connectionState,
        feedState,
        recorderState,
        watchlist: sortedWatchlist,
        ticks,
        accountSnapshot,
        send,
        subscribeChart,
        unsubscribeChart,
        addCandleListener,
        recordingSession,
        recordingTicks,
        subscribeRecordingChart,
        unsubscribeRecordingChart,
        addRecordingListener
    };
}
