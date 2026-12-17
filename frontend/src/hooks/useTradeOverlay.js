import { useEffect, useMemo, useState } from 'react';
import { apiGet } from '../lib/api';
import { orderMarkers, riskPriceLines } from '../lib/tradeMarks';

/**
 * Orders and risk status for the live terminal chart: arrows on the bars where the
 * symbol was bought / sold, and the open position's entry / SL / CTC / profit-lock lines.
 * The raw order book and risk status are returned too, so the order ticket shares this poll.
 * Polls while `enabled` (the live order book is cached server-side, so this never hits the
 * broker's rate limit) and reloads at once when `refreshKey` changes (e.g. an order was placed).
 */
export function useTradeOverlay({ symbol, interval, enabled = true, refreshKey = 0, pollMs = 4000 }) {
    const [orders, setOrders] = useState([]);
    const [risk, setRisk] = useState(null);

    useEffect(() => {
        if (!enabled) return undefined;
        let alive = true;
        const load = async () => {
            const [ordersRes, riskRes] = await Promise.allSettled([apiGet('/api/trade/orders'), apiGet('/api/risk/status')]);
            if (!alive) return;
            if (ordersRes.status === 'fulfilled' && Array.isArray(ordersRes.value?.data)) setOrders(ordersRes.value.data);
            if (riskRes.status === 'fulfilled' && riskRes.value?.ok !== false) setRisk(riskRes.value);
        };
        void load();
        const timer = setInterval(() => void load(), pollMs);
        return () => {
            alive = false;
            clearInterval(timer);
        };
    }, [enabled, refreshKey, pollMs]);

    const markers = useMemo(() => orderMarkers(orders, symbol, interval), [orders, symbol, interval]);
    const priceLines = useMemo(() => riskPriceLines(risk, symbol), [risk, symbol]);
    return { markers, priceLines, risk, orders };
}
