import { useEffect, useMemo, useRef, useState } from 'react';
import { backendWsUrl } from '../lib/api';
export function useBackendSocket(enabled) {
    const [connectionState, setConnectionState] = useState('DISCONNECTED');
    const [watchlist, setWatchlist] = useState([]);
    const [ticks, setTicks] = useState({});
    const wsRef = useRef(null);
    useEffect(() => {
        if (!enabled) {
            wsRef.current?.close();
            wsRef.current = null;
            setConnectionState('DISCONNECTED');
            return;
        }
        const ws = new WebSocket(backendWsUrl());
        wsRef.current = ws;
        setConnectionState('RECONNECTING');
        ws.onopen = () => setConnectionState('CONNECTED');
        ws.onclose = () => setConnectionState('DISCONNECTED');
        ws.onmessage = (event) => {
            const payload = JSON.parse(event.data);
            setConnectionState(payload.streamState);
            if (payload.watchlist) {
                setWatchlist(payload.watchlist);
            }
            setTicks(payload.ticks);
        };
        return () => {
            ws.close();
        };
    }, [enabled]);
    const sortedWatchlist = useMemo(() => {
        return [...watchlist].sort((a, b) => a.symbol.localeCompare(b.symbol));
    }, [watchlist]);
    return {
        connectionState,
        watchlist: sortedWatchlist,
        ticks,
        send: (payload) => {
            if (wsRef.current?.readyState === WebSocket.OPEN) {
                wsRef.current.send(JSON.stringify(payload));
            }
        }
    };
}
