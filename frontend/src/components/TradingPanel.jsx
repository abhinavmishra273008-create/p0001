import { useState, useEffect, useMemo } from 'react';
import { apiGet, apiPost, apiDelete } from '../lib/api';

export function TradingPanel({ selectedSymbol, ticks, onOrderPlaced }) {
    const [side, setSide] = useState('BUY');
    const [symbol, setSymbol] = useState(selectedSymbol || '');
    const [orderType, setOrderType] = useState('MARKET');
    const [productType, setProductType] = useState('INTRADAY');
    const [quantity, setQuantity] = useState(1);
    const [price, setPrice] = useState('');
    const [showConfirm, setShowConfirm] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [feedback, setFeedback] = useState(null);
    const [orderBook, setOrderBook] = useState([]);
    const [activeTab, setActiveTab] = useState('ticket'); // 'ticket' | 'orders' | 'guards'

    // Risk Management (Stop Loss & Cost-to-Cost)
    const [enableRisk, setEnableRisk] = useState(true);
    const [maxLoss, setMaxLoss] = useState(500); // In rupees
    const [enableC2C, setEnableC2C] = useState(true); // Cost to Cost toggle
    const [c2cTriggerPct, setC2cTriggerPct] = useState(0.5); // 0.5% profit threshold
    const [guardsData, setGuardsData] = useState({ active: [], history: [] });

    useEffect(() => {
        if (selectedSymbol) {
            setSymbol(selectedSymbol);
            const currentLtp = ticks[selectedSymbol]?.tick?.ltp;
            if (currentLtp && orderType === 'LIMIT' && !price) {
                setPrice(currentLtp.toString());
            }
        }
    }, [selectedSymbol]);

    const currentLtp = useMemo(() => {
        return ticks[symbol]?.tick?.ltp || 0;
    }, [ticks, symbol]);

    const effectivePrice = orderType === 'MARKET' ? currentLtp : (parseFloat(price) || currentLtp);
    const estimatedValue = (quantity || 0) * (effectivePrice || 0);

    // Calculated Stop Loss Price based on Max Loss
    const calculatedSlPrice = useMemo(() => {
        if (!effectivePrice || !quantity || !maxLoss) return 0;
        const lossPerShare = maxLoss / quantity;
        if (side === 'BUY') {
            return Math.max(0.05, effectivePrice - lossPerShare);
        } else {
            return effectivePrice + lossPerShare;
        }
    }, [effectivePrice, quantity, maxLoss, side]);

    // C2C Activation Price
    const c2cActivationPrice = useMemo(() => {
        if (!effectivePrice) return 0;
        const factor = c2cTriggerPct / 100;
        return side === 'BUY' ? effectivePrice * (1 + factor) : effectivePrice * (1 - factor);
    }, [effectivePrice, c2cTriggerPct, side]);

    const fetchOrderBook = async () => {
        try {
            const res = await apiGet('/api/trade/orders');
            if (res.ok && Array.isArray(res.data)) {
                setOrderBook(res.data);
            }
        } catch {
            // silent fail on orderbook poll
        }
    };

    const fetchGuards = async () => {
        try {
            const res = await apiGet('/api/trade/guards');
            if (res.ok && res.data) {
                setGuardsData(res.data);
            }
        } catch {
            // silent fail on guards poll
        }
    };

    useEffect(() => {
        if (activeTab === 'orders') {
            void fetchOrderBook();
            const interval = setInterval(fetchOrderBook, 20000);
            return () => clearInterval(interval);
        }
        if (activeTab === 'guards') {
            void fetchGuards();
            const interval = setInterval(fetchGuards, 2000);
            return () => clearInterval(interval);
        }
    }, [activeTab]);

    const handleSubmitOrder = async () => {
        setSubmitting(true);
        setFeedback(null);
        try {
            const payload = {
                confirm: true,
                symbol: symbol.trim().toUpperCase(),
                side,
                orderType,
                productType,
                quantity: parseInt(quantity, 10),
                price: orderType === 'LIMIT' ? parseFloat(price) : undefined,
                maxLoss: enableRisk && maxLoss > 0 ? parseFloat(maxLoss) : undefined,
                enableC2C: enableRisk && enableC2C,
                c2cTriggerPct: enableRisk && enableC2C ? parseFloat(c2cTriggerPct) : undefined
            };

            const result = await apiPost('/api/trade/order', payload);
            setFeedback({
                type: 'success',
                message: `Order submitted! ID: ${result.orderId || 'SUCCESS'}${enableC2C ? ' | ⚡ C2C & SL Guard Active' : ''}`
            });
            setShowConfirm(false);
            if (onOrderPlaced) onOrderPlaced(result);
            void fetchOrderBook();
            void fetchGuards();
        } catch (err) {
            setFeedback({
                type: 'error',
                message: err instanceof Error ? err.message : 'Order submission failed'
            });
            setShowConfirm(false);
        } finally {
            setSubmitting(false);
        }
    };

    const handleMoveToC2C = async (id) => {
        try {
            await apiPost(`/api/trade/guards/${id}/c2c`, {});
            void fetchGuards();
        } catch (err) {
            setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Failed to move to C2C' });
        }
    };

    const handleCancelGuard = async (id) => {
        try {
            await apiDelete(`/api/trade/guards/${id}`);
            void fetchGuards();
        } catch (err) {
            setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Failed to cancel guard' });
        }
    };

    return (
        <section className="panel">
            {/* Top Tabs */}
            <div className="flex items-center justify-between border-b border-slate-800 pb-3 mb-4">
                <div className="flex gap-2">
                    <button
                        onClick={() => setActiveTab('ticket')}
                        className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
                            activeTab === 'ticket' ? 'bg-cyan-500 text-slate-950 shadow-md shadow-cyan-500/20' : 'bg-slate-800 text-slate-300'
                        }`}
                    >
                        Order Ticket
                    </button>
                    <button
                        onClick={() => setActiveTab('guards')}
                        className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors flex items-center gap-1.5 ${
                            activeTab === 'guards' ? 'bg-cyan-500 text-slate-950 shadow-md shadow-cyan-500/20' : 'bg-slate-800 text-slate-300'
                        }`}
                    >
                        <span>🛡️ Active C2C/SL Guards</span>
                        {guardsData.active.length > 0 && (
                            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                        )}
                    </button>
                    <button
                        onClick={() => setActiveTab('orders')}
                        className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
                            activeTab === 'orders' ? 'bg-cyan-500 text-slate-950' : 'bg-slate-800 text-slate-300'
                        }`}
                    >
                        Order Book ({orderBook.length})
                    </button>
                </div>
                {currentLtp > 0 && (
                    <span className="text-xs text-slate-400">
                        LTP: <strong className="text-cyan-300">₹{currentLtp.toFixed(2)}</strong>
                    </span>
                )}
            </div>

            {feedback && (
                <div
                    className={`mb-4 rounded-lg p-3 text-xs font-medium border ${
                        feedback.type === 'success'
                            ? 'bg-emerald-950/60 border-emerald-500/50 text-emerald-300'
                            : 'bg-rose-950/60 border-rose-500/50 text-rose-300'
                    }`}
                >
                    {feedback.message}
                </div>
            )}

            {activeTab === 'ticket' && (
                <form
                    onSubmit={(e) => {
                        e.preventDefault();
                        if (!symbol) return;
                        setShowConfirm(true);
                    }}
                    className="space-y-3"
                >
                    {/* Buy / Sell Toggle */}
                    <div className="grid grid-cols-2 gap-2">
                        <button
                            type="button"
                            onClick={() => setSide('BUY')}
                            className={`py-2 text-xs font-bold rounded-lg transition-all ${
                                side === 'BUY'
                                    ? 'bg-emerald-500 text-slate-950 shadow-md shadow-emerald-500/20'
                                    : 'bg-slate-800 text-slate-400'
                            }`}
                        >
                            BUY
                        </button>
                        <button
                            type="button"
                            onClick={() => setSide('SELL')}
                            className={`py-2 text-xs font-bold rounded-lg transition-all ${
                                side === 'SELL'
                                    ? 'bg-rose-500 text-slate-950 shadow-md shadow-rose-500/20'
                                    : 'bg-slate-800 text-slate-400'
                            }`}
                        >
                            SELL
                        </button>
                    </div>

                    {/* Symbol input */}
                    <div>
                        <label className="block text-[11px] font-semibold text-slate-400 uppercase tracking-wider mb-1">
                            Trading Symbol
                        </label>
                        <input
                            type="text"
                            required
                            placeholder="e.g. SBIN-EQ, RELIANCE-EQ"
                            value={symbol}
                            onChange={(e) => setSymbol(e.target.value.toUpperCase())}
                            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 uppercase"
                        />
                    </div>

                    {/* Product & Order Type */}
                    <div className="grid grid-cols-2 gap-2">
                        <div>
                            <label className="block text-[11px] font-semibold text-slate-400 uppercase tracking-wider mb-1">
                                Product
                            </label>
                            <select
                                value={productType}
                                onChange={(e) => setProductType(e.target.value)}
                                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-200"
                            >
                                <option value="INTRADAY">Intraday (MIS)</option>
                                <option value="DELIVERY">Delivery (CNC)</option>
                            </select>
                        </div>
                        <div>
                            <label className="block text-[11px] font-semibold text-slate-400 uppercase tracking-wider mb-1">
                                Order Type
                            </label>
                            <select
                                value={orderType}
                                onChange={(e) => setOrderType(e.target.value)}
                                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-200"
                            >
                                <option value="MARKET">Market</option>
                                <option value="LIMIT">Limit</option>
                            </select>
                        </div>
                    </div>

                    {/* Quantity & Price */}
                    <div className="grid grid-cols-2 gap-2">
                        <div>
                            <label className="block text-[11px] font-semibold text-slate-400 uppercase tracking-wider mb-1">
                                Quantity
                            </label>
                            <input
                                type="number"
                                min="1"
                                max="50"
                                required
                                value={quantity}
                                onChange={(e) => setQuantity(Math.max(1, parseInt(e.target.value, 10) || 1))}
                                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
                            />
                        </div>
                        <div>
                            <label className="block text-[11px] font-semibold text-slate-400 uppercase tracking-wider mb-1">
                                Price (₹)
                            </label>
                            <input
                                type="number"
                                step="0.05"
                                disabled={orderType === 'MARKET'}
                                placeholder={orderType === 'MARKET' ? 'Market Price' : '0.00'}
                                value={orderType === 'MARKET' ? '' : price}
                                onChange={(e) => setPrice(e.target.value)}
                                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 disabled:opacity-50"
                            />
                        </div>
                    </div>

                    {/* RISK MANAGEMENT: STOP-LOSS & COST-TO-COST (C2C) */}
                    <div className="rounded-xl border border-cyan-500/30 bg-slate-950/90 p-3 space-y-3">
                        <div className="flex items-center justify-between">
                            <span className="text-xs font-bold text-cyan-300 flex items-center gap-1.5">
                                <span>🛡️ Automated SL & Cost-to-Cost</span>
                            </span>
                            <label className="relative inline-flex items-center cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={enableRisk}
                                    onChange={(e) => setEnableRisk(e.target.checked)}
                                    className="sr-only peer"
                                />
                                <div className="w-9 h-5 bg-slate-800 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-cyan-500" />
                            </label>
                        </div>

                        {enableRisk && (
                            <div className="space-y-3 pt-1 border-t border-slate-800/80">
                                {/* 1. Stop Loss: Max Money to Lose */}
                                <div>
                                    <div className="flex items-center justify-between mb-1.5">
                                        <span className="text-[11px] text-slate-300 font-semibold">
                                            Max Money I Set to Lose (SL):
                                        </span>
                                        <span className="text-xs font-bold text-rose-400">
                                            ₹{maxLoss}
                                        </span>
                                    </div>
                                    <div className="flex items-center gap-1.5 mb-2">
                                        {[250, 500, 1000, 2000].map((amt) => (
                                            <button
                                                key={amt}
                                                type="button"
                                                onClick={() => setMaxLoss(amt)}
                                                className={`px-2 py-1 text-[11px] font-semibold rounded transition-colors ${
                                                    maxLoss === amt
                                                        ? 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                                                        : 'bg-slate-900 text-slate-400 border border-slate-800'
                                                }`}
                                            >
                                                ₹{amt}
                                            </button>
                                        ))}
                                        <input
                                            type="number"
                                            min="50"
                                            step="50"
                                            placeholder="Custom ₹"
                                            value={maxLoss}
                                            onChange={(e) => setMaxLoss(Number(e.target.value))}
                                            className="w-20 rounded border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] text-slate-100"
                                        />
                                    </div>
                                    <div className="flex justify-between text-[11px] text-slate-400 bg-slate-900/60 p-1.5 rounded">
                                        <span>Auto-Exit Stop Loss Price:</span>
                                        <strong className="text-rose-300 font-mono">
                                            ₹{calculatedSlPrice.toFixed(2)}
                                        </strong>
                                    </div>
                                </div>

                                {/* 2. Cost-to-Cost (C2C) Protection */}
                                <div className="pt-2 border-t border-slate-800/60 space-y-2">
                                    <div className="flex items-center justify-between">
                                        <label className="flex items-center gap-2 cursor-pointer">
                                            <input
                                                type="checkbox"
                                                checked={enableC2C}
                                                onChange={(e) => setEnableC2C(e.target.checked)}
                                                className="rounded bg-slate-900 border-slate-700 text-cyan-500 focus:ring-0"
                                            />
                                            <span className="text-xs font-bold text-emerald-400">
                                                ⚡ Enable Cost-to-Cost (C2C)
                                            </span>
                                        </label>
                                        <div className="flex items-center gap-1 text-[11px] text-slate-400">
                                            <span>Profit Trigger:</span>
                                            <select
                                                value={c2cTriggerPct}
                                                onChange={(e) => setC2cTriggerPct(Number(e.target.value))}
                                                className="bg-slate-900 border border-slate-700 rounded px-1.5 py-0.5 text-xs text-slate-200"
                                            >
                                                <option value={0.3}>+0.3%</option>
                                                <option value={0.5}>+0.5%</option>
                                                <option value={1.0}>+1.0%</option>
                                                <option value={2.0}>+2.0%</option>
                                            </select>
                                        </div>
                                    </div>

                                    <p className="text-[11px] text-slate-400 leading-relaxed bg-slate-900/60 p-2 rounded border border-slate-800/50">
                                        <strong className="text-emerald-300">How C2C works:</strong> When the graph increases in profit by <strong>+{c2cTriggerPct}%</strong> (at ₹{c2cActivationPrice.toFixed(2)}), let it be! As soon as the price goes down back to your initial entry point (<strong>₹{effectivePrice.toFixed(2)}</strong>), the trade stops automatically at <strong>₹0 loss</strong>!
                                    </p>
                                </div>
                            </div>
                        )}
                    </div>

                    {/* Estimated Value Bar */}
                    <div className="flex items-center justify-between rounded-lg bg-slate-950/70 p-2.5 text-xs border border-slate-800">
                        <span className="text-slate-400">Est. Order Value:</span>
                        <span className="font-semibold text-cyan-300">₹{estimatedValue.toFixed(2)}</span>
                    </div>

                    {/* Submit Button */}
                    <button
                        type="submit"
                        className={`w-full py-2.5 text-xs font-bold rounded-lg transition-all ${
                            side === 'BUY'
                                ? 'bg-emerald-500 hover:bg-emerald-400 text-slate-950 shadow-lg shadow-emerald-500/20'
                                : 'bg-rose-500 hover:bg-rose-400 text-slate-950 shadow-lg shadow-rose-500/20'
                        }`}
                    >
                        {side} {symbol || 'STOCK'} {enableC2C && '· WITH C2C & SL'}
                    </button>
                </form>
            )}

            {/* View 2: Active C2C / SL Guards */}
            {activeTab === 'guards' && (
                <div className="space-y-3">
                    <div className="flex items-center justify-between text-xs text-slate-400 mb-1">
                        <span>Active Guarded Trades ({guardsData.active.length})</span>
                        <button
                            onClick={fetchGuards}
                            className="text-[11px] text-cyan-400 hover:underline"
                        >
                            Refresh
                        </button>
                    </div>

                    {guardsData.active.length === 0 ? (
                        <div className="text-center py-8 text-xs text-slate-500 bg-slate-950/40 rounded-lg border border-slate-900">
                            No active guarded trades. When you place a trade with SL or C2C, it will appear here and monitor ticks in real-time.
                        </div>
                    ) : (
                        guardsData.active.map((g) => {
                            const pnl = g.currentPnl || 0;
                            return (
                                <div
                                    key={g.id}
                                    className="rounded-xl border border-slate-800 bg-slate-950/80 p-3 space-y-2 text-xs"
                                >
                                    <div className="flex items-center justify-between">
                                        <div className="flex items-center gap-2">
                                            <span className={`px-1.5 py-0.5 font-bold rounded text-[10px] ${
                                                g.side === 'BUY' ? 'bg-emerald-500/20 text-emerald-400' : 'bg-rose-500/20 text-rose-400'
                                            }`}>
                                                {g.side}
                                            </span>
                                            <span className="font-bold text-slate-100">{g.symbol}</span>
                                            <span className="text-slate-400 text-[11px]">({g.quantity} Qty)</span>
                                        </div>

                                        <span className={`font-bold font-mono ${pnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                                            {pnl >= 0 ? '+' : ''}₹{pnl.toFixed(2)}
                                        </span>
                                    </div>

                                    {/* Entry, Current & SL Prices */}
                                    <div className="grid grid-cols-3 gap-2 py-1.5 bg-slate-900/60 px-2.5 rounded text-[11px]">
                                        <div>
                                            <span className="text-slate-500 block">Entry:</span>
                                            <strong className="text-slate-200">₹{g.entryPrice.toFixed(2)}</strong>
                                        </div>
                                        <div>
                                            <span className="text-slate-500 block">Current LTP:</span>
                                            <strong className="text-cyan-300">₹{(g.currentLtp || g.entryPrice).toFixed(2)}</strong>
                                        </div>
                                        <div>
                                            <span className="text-slate-500 block">Current SL:</span>
                                            <strong className={g.c2cActivated ? 'text-emerald-400 font-bold' : 'text-rose-400'}>
                                                ₹{(g.slPrice || 0).toFixed(2)}
                                            </strong>
                                        </div>
                                    </div>

                                    {/* C2C Status Badge */}
                                    <div className="flex items-center justify-between pt-1">
                                        {g.c2cActivated ? (
                                            <span className="px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 text-[10px] font-bold flex items-center gap-1 animate-pulse">
                                                <span>⚡ C2C ACTIVE (SL LOCKED AT ENTRY)</span>
                                            </span>
                                        ) : g.enableC2C ? (
                                            <span className="text-[10px] text-slate-400">
                                                C2C triggers at: <strong>₹{g.c2cTriggerPrice.toFixed(2)}</strong>
                                            </span>
                                        ) : (
                                            <span className="text-[10px] text-slate-500">Fixed SL Only</span>
                                        )}

                                        <div className="flex gap-1.5">
                                            {!g.c2cActivated && g.enableC2C && (
                                                <button
                                                    onClick={() => handleMoveToC2C(g.id)}
                                                    className="px-2 py-1 text-[10px] font-bold bg-cyan-600 hover:bg-cyan-500 text-slate-950 rounded transition-colors"
                                                >
                                                    Move to C2C Now
                                                </button>
                                            )}
                                            <button
                                                onClick={() => handleCancelGuard(g.id)}
                                                className="px-2 py-1 text-[10px] font-semibold bg-rose-900/40 hover:bg-rose-900/70 text-rose-300 rounded border border-rose-800/40"
                                            >
                                                Square Off
                                            </button>
                                        </div>
                                    </div>
                                </div>
                            );
                        })
                    )}

                    {/* Historical Guards */}
                    {guardsData.history.length > 0 && (
                        <div className="pt-2 border-t border-slate-800 space-y-1.5">
                            <span className="text-[11px] text-slate-500 font-semibold block">Recently Closed Guards:</span>
                            {guardsData.history.slice(0, 5).map((h, i) => (
                                <div key={i} className="flex items-center justify-between text-[11px] bg-slate-950/40 p-2 rounded border border-slate-900">
                                    <span className="text-slate-300 font-semibold">{h.symbol} ({h.side})</span>
                                    <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                                        h.closeReason === 'COST_TO_COST_HIT'
                                            ? 'bg-emerald-500/20 text-emerald-300'
                                            : h.closeReason === 'STOP_LOSS_HIT'
                                            ? 'bg-rose-500/20 text-rose-300'
                                            : 'bg-slate-800 text-slate-400'
                                    }`}>
                                        {h.closeReason === 'COST_TO_COST_HIT' ? '⚡ Exited Cost-to-Cost (₹0 Loss)' : h.closeReason}
                                    </span>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            )}

            {/* View 3: Order Book */}
            {activeTab === 'orders' && (
                <div className="space-y-2 max-h-80 overflow-y-auto">
                    {orderBook.length === 0 ? (
                        <div className="text-center py-8 text-xs text-slate-400">No orders placed today.</div>
                    ) : (
                        orderBook.map((ord, idx) => (
                            <div key={idx} className="rounded-lg border border-slate-800 bg-slate-950/60 p-2 text-xs">
                                <div className="flex items-center justify-between">
                                    <span className="font-bold text-slate-200">{ord.tradingsymbol || ord.symbol}</span>
                                    <span
                                        className={`badge ${
                                            (ord.status || '').toLowerCase() === 'complete'
                                                ? 'bg-emerald-500/20 text-emerald-400'
                                                : (ord.status || '').toLowerCase() === 'rejected'
                                                ? 'bg-rose-500/20 text-rose-400'
                                                : 'bg-amber-500/20 text-amber-300'
                                        }`}
                                    >
                                        {ord.status || 'PENDING'}
                                    </span>
                                </div>
                                <div className="mt-1 flex items-center justify-between text-slate-400 text-[11px]">
                                    <span>
                                        {ord.transactiontype || ord.side} {ord.quantity} @ ₹{ord.price || ord.averageprice || 'MKT'}
                                    </span>
                                    <span>{ord.ordertype} | {ord.producttype}</span>
                                </div>
                            </div>
                        ))
                    )}
                </div>
            )}

            {/* Confirmation Modal */}
            {showConfirm && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
                    <div className="panel max-w-sm w-full space-y-4 border border-cyan-500/30">
                        <h3 className="text-sm font-bold text-slate-100 flex items-center gap-2">
                            <span className={`inline-block w-2.5 h-2.5 rounded-full ${side === 'BUY' ? 'bg-emerald-400' : 'bg-rose-400'}`} />
                            Confirm Live {side} Order
                        </h3>
                        <div className="rounded-lg bg-slate-950 p-3 space-y-2 text-xs">
                            <div className="flex justify-between">
                                <span className="text-slate-400">Symbol:</span>
                                <span className="font-bold text-slate-200">{symbol}</span>
                            </div>
                            <div className="flex justify-between">
                                <span className="text-slate-400">Quantity:</span>
                                <span className="font-bold text-slate-200">{quantity}</span>
                            </div>
                            <div className="flex justify-between">
                                <span className="text-slate-400">Order & Product:</span>
                                <span className="font-bold text-slate-200">{orderType} ({productType})</span>
                            </div>
                            <div className="flex justify-between">
                                <span className="text-slate-400">Est. Price:</span>
                                <span className="font-bold text-slate-200">₹{effectivePrice.toFixed(2)}</span>
                            </div>
                            {enableRisk && (
                                <>
                                    <div className="flex justify-between border-t border-slate-800/80 pt-1.5 text-rose-300">
                                        <span>Max Loss Stop-Loss:</span>
                                        <span className="font-bold">₹{calculatedSlPrice.toFixed(2)} (-₹{maxLoss})</span>
                                    </div>
                                    {enableC2C && (
                                        <div className="flex justify-between text-emerald-400">
                                            <span>Cost-to-Cost (C2C):</span>
                                            <span className="font-bold">Active at +{c2cTriggerPct}% profit</span>
                                        </div>
                                    )}
                                </>
                            )}
                            <div className="flex justify-between border-t border-slate-800 pt-2">
                                <span className="text-slate-400 font-semibold">Total Value:</span>
                                <span className="font-bold text-cyan-300">₹{estimatedValue.toFixed(2)}</span>
                            </div>
                        </div>

                        <p className="text-[11px] text-amber-400/90 leading-tight">
                            Note: This order will route to Angel One. Our real-time tick engine will protect your position with SL and C2C.
                        </p>

                        <div className="grid grid-cols-2 gap-2">
                            <button
                                type="button"
                                disabled={submitting}
                                onClick={() => setShowConfirm(false)}
                                className="py-2 text-xs font-semibold rounded-lg bg-slate-800 text-slate-300 hover:bg-slate-700"
                            >
                                Cancel
                            </button>
                            <button
                                type="button"
                                disabled={submitting}
                                onClick={handleSubmitOrder}
                                className={`py-2 text-xs font-bold rounded-lg ${
                                    side === 'BUY' ? 'bg-emerald-500 text-slate-950' : 'bg-rose-500 text-slate-950'
                                }`}
                            >
                                {submitting ? 'Placing...' : `Confirm ${side}`}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </section>
    );
}
