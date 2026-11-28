import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { backendWsUrl } from '../lib/api';

function tickLtp(row) {
    return row?.tick?.ltp ?? row?.ltp;
}

function tickVolume(row) {
    return row?.tick?.volume ?? row?.volume;
}

function sameTicks(prev, next) {
    const prevKeys = Object.keys(prev || {});
    const nextKeys = Object.keys(next || {});
    if (prevKeys.length !== nextKeys.length) return false;
    for (const key of nextKeys) {
        const a = prev[key];
        const b = next[key];
        if (!a || tickLtp(a) !== tickLtp(b) || tickVolume(a) !== tickVolume(b) || a.stale !== b.stale) return false;
    }
    return true;
}

export function useBackendSocket(enabled) {
    const [connectionState, setConnectionState] = useState('DISCONNECTED');
    const [feedState, setFeedState] = useState({ state: 'DISCONNECTED', lastTickTime: 0, isStale: false });
    const [watchlist, setWatchlist] = useState([]);
    const [ticks, setTicks] = useState({});
    const [accountSnapshot, setAccountSnapshot] = useState(null);
    const [riskStatus, setRiskStatus] = useState(null);
    const [riskLogs, setRiskLogs] = useState([]);
    const [riskAlert, setRiskAlert] = useState(null);
    const wsRef = useRef(null);
    const candleListenersRef = useRef(new Set());
    const chartSubsRef = useRef(new Map());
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
                const queued = pendingRef.current.splice(0);
                for (const payload of queued) {
                    socket.send(JSON.stringify(payload));
                }
                for (const sub of chartSubsRef.current.values()) {
                    socket.send(JSON.stringify({ type: 'chart:subscribe', ...sub }));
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
                        setTicks((prev) => (sameTicks(prev, payload.ticks) ? prev : payload.ticks));
                    }
                    if (payload.accountSnapshot) {
                        setAccountSnapshot(payload.accountSnapshot);
                    }
                    if (payload.riskStatus) {
                        setRiskStatus(payload.riskStatus);
                    }
                    if (payload.type === 'risk:status' && payload.status) {
                        setRiskStatus(payload.status);
                    }
                    if (payload.type === 'risk:log' && payload.log) {
                        setRiskLogs((prev) => [payload.log, ...prev].slice(0, 100));
                    }
                    if (payload.type === 'risk:alert' && payload.alert) {
                        setRiskAlert(payload.alert);
                    }
                    if (payload.type === 'account:snapshot' && payload.snapshot) {
                        setAccountSnapshot(payload.snapshot);
                    }

                    if (payload.type === 'candle:update' || payload.type === 'candle:final' || payload.type === 'chart:init' || payload.type === 'chart:reconciled') {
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
        const sub = { symbol, interval, ...extra };
        chartSubsRef.current.set(`${symbol}:${interval}`, sub);
        if (wsRef.current?.readyState === WebSocket.OPEN) {
            wsRef.current.send(JSON.stringify({ type: 'chart:subscribe', ...sub }));
        }
    }, []);

    const unsubscribeChart = useCallback((symbol, interval = 'ONE_MINUTE') => {
        if (!symbol) return;
        chartSubsRef.current.delete(`${symbol}:${interval}`);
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

    const sortedWatchlist = useMemo(() => {
        return [...watchlist].sort((a, b) => a.symbol.localeCompare(b.symbol));
    }, [watchlist]);

    return {
        connectionState,
        feedState,
        watchlist: sortedWatchlist,
        ticks,
        accountSnapshot,
        riskStatus,
        riskLogs,
        riskAlert,
        clearRiskAlert: () => setRiskAlert(null),
        send,
        subscribeChart,
        unsubscribeChart,
        addCandleListener
    };
}
