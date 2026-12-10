import { useState, useEffect, useMemo, useRef } from 'react';
import { apiGet, apiPost, apiPut, apiDelete } from '../lib/api';
import { TONE_TEXT, dayChange } from '../lib/priceTone';
import { LivePrice } from './LivePrice';
import { computeOrderPnl, fillPrice } from '../lib/orderPnl';

const formatOrderTime = (ord) => {
    if (ord.createdAt) {
        return new Date(ord.createdAt).toLocaleTimeString('en-IN', { hour12: false, timeZone: 'Asia/Kolkata' });
    }
    return ord.updatetime || ord.exchorderupdatetime || '';
};

const formatPnl = (value) => `${value >= 0 ? '+' : '-'}₹${Math.abs(Number(value) || 0).toFixed(2)}`;
const pnlTone = (value) => (value > 0 ? 'text-emerald-400' : value < 0 ? 'text-rose-400' : 'text-slate-300');

const isAutomatedOrder = (ord) => ord.automated === true || /^ALGO|AUTO/i.test(String(ord.ordertag || ''));

export function TradingPanel({ selectedSymbol, ticks, brokerMode = 'PAPER', onOrderPlaced, onAutomateSymbol, initialTab = 'ticket' }) {
    const [side, setSide] = useState('BUY');
    const [symbol, setSymbol] = useState(selectedSymbol || '');
    const [symbolSuggestions, setSymbolSuggestions] = useState([]);
    const [typingSymbol, setTypingSymbol] = useState(false);
    const [orderType, setOrderType] = useState('MARKET');
    const [productType, setProductType] = useState('INTRADAY');
    const [quantity, setQuantity] = useState(1);
    const [lotSize, setLotSize] = useState(1);
    const [price, setPrice] = useState('');
    const [showConfirm, setShowConfirm] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [feedback, setFeedback] = useState(null);
    const [orderBook, setOrderBook] = useState([]);
    const [activeTab, setActiveTab] = useState(initialTab === 'orders' ? 'orders' : 'ticket'); // 'ticket' | 'orders'
    const [risk, setRisk] = useState({
        ctc_enabled: false, ctc_trigger_points: 10,
        sl_enabled: false, sl_points: 10,
        pl_enabled: false, pl_trigger_amount: 1000, pl_lock_amount: 1000,
        ue_enabled: false, ue_max_loss: 5000, ue_max_profit: 5000, ue_profit_mode: 'AMOUNT',
        csl_enabled: false, csl_max_count: 3
    });
    const [riskStatus, setRiskStatus] = useState(null);
    const riskDirtyRef = useRef(false);

    useEffect(() => {
        if (selectedSymbol) {
            setSymbol(selectedSymbol);
            setTypingSymbol(false);
            setSymbolSuggestions([]);
            const currentLtp = ticks[selectedSymbol]?.tick?.ltp;
            if (currentLtp && orderType === 'LIMIT' && !price) {
                setPrice(currentLtp.toString());
            }
        }
    }, [selectedSymbol]);

    const symbolTick = ticks[symbol];
    const currentLtp = Number(symbolTick?.tick?.ltp) || 0;
    const ltpTone = symbolTick?.stale ? 'text-slate-400' : TONE_TEXT[dayChange(currentLtp, symbolTick?.tick?.close).tone];

    // Switching to LIMIT pre-fills the current price so the ticket is ready to send.
    useEffect(() => {
        if (orderType === 'LIMIT' && !price && currentLtp > 0) {
            setPrice(currentLtp.toFixed(2));
        }
    }, [orderType]); // eslint-disable-line react-hooks/exhaustive-deps

    const orderPnl = useMemo(
        () => computeOrderPnl(orderBook, (sym) => Number(ticks?.[sym]?.tick?.ltp ?? ticks?.[sym]?.ltp) || 0),
        [orderBook, ticks]
    );

    const effectivePrice = orderType === 'MARKET' ? currentLtp : (parseFloat(price) || currentLtp);
    const orderQuantity = quantity * lotSize;
    const estimatedValue = orderQuantity * (effectivePrice || 0);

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

    useEffect(() => {
        if (activeTab === 'orders') {
            void fetchOrderBook();
            // Paper orders are local and cheap to read: poll fast so automated fills show up promptly.
            const interval = setInterval(fetchOrderBook, brokerMode === 'PAPER' ? 3000 : 15000);
            return () => clearInterval(interval);
        }
    }, [activeTab, brokerMode]);

    const handleSubmitOrder = async () => {
        if (submitting) return;
        setSubmitting(true);
        setFeedback(null);
        const startedAt = performance.now();
        try {
            const payload = {
                confirm: true,
                symbol: symbol.trim().toUpperCase(),
                side,
                orderType,
                productType,
                quantity: orderQuantity,
                price: orderType === 'LIMIT' ? parseFloat(price) : undefined
            };

            const result = await apiPost('/api/trade/order', payload);
            const roundTripMs = Math.round(performance.now() - startedAt);
            const brokerMs = Number.isFinite(result?.latencyMs) ? ` · broker ${result.latencyMs}ms` : '';
            setFeedback({
                type: 'success',
                message: `${brokerMode === 'PAPER' ? '📝 Paper' : '🟢 Real'} ${side} ${orderQuantity} ${payload.symbol} ${result.message ? `— ${result.message}` : 'placed'} · ID ${result.orderId || '-'} · ${roundTripMs}ms${brokerMs}`
            });
            setShowConfirm(false);
            if (onOrderPlaced) onOrderPlaced(result);
            void fetchOrderBook();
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

    useEffect(() => {
        void apiGet('/api/indicators/settings').then((res) => {
            if (res?.data?.risk) setRisk((current) => ({ ...current, ...res.data.risk }));
        }).catch(() => {});
        void apiGet('/api/risk/status').then((res) => setRiskStatus(res)).catch(() => {});
        const interval = setInterval(() => {
            void apiGet('/api/risk/status').then((res) => {
                setRiskStatus(res);
                if (!riskDirtyRef.current && res?.settings) {
                    setRisk((current) => ({ ...current, ...res.settings }));
                }
            }).catch(() => {});
        }, 3000);
        return () => clearInterval(interval);
    }, []);

    const updateRisk = (key, value) => {
        riskDirtyRef.current = true;
        setRisk((current) => ({ ...current, [key]: value }));
    };

    const saveRisk = async () => {
        try {
            await apiPost('/api/risk/settings', { risk });
            riskDirtyRef.current = false;
            setFeedback({ type: 'success', message: 'Risk settings saved & synced with Automation' });
            const status = await apiGet('/api/risk/status');
            setRiskStatus(status);
        } catch (err) {
            setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Risk settings save failed' });
        }
    };

    useEffect(() => {
        const lookup = symbol.trim();
        if (!lookup) {
            setLotSize(1);
            setSymbolSuggestions([]);
            return;
        }
        const timeout = setTimeout(() => {
            void apiGet(`/api/instruments/search?q=${encodeURIComponent(lookup)}`).then((res) => {
                const list = Array.isArray(res?.data) ? res.data : [];
                const exact = list.find((item) => item.symbol?.toUpperCase() === lookup.toUpperCase());
                setLotSize(Math.max(1, Number(exact?.lotSize || 1)));
                setSymbolSuggestions(typingSymbol && lookup.length >= 2 ? list.slice(0, 8) : []);
            }).catch(() => {
                setLotSize(1);
                setSymbolSuggestions([]);
            });
        }, 250);
        return () => clearTimeout(timeout);
    }, [symbol, typingSymbol]);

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
                        LTP: <strong className={ltpTone}><LivePrice value={currentLtp} /></strong>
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
                    <div className="relative">
                        <div className="flex items-center justify-between mb-1">
                            <label className="block text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
                                Trading Symbol (Stocks / IPOs / F&amp;O)
                            </label>
                            {onAutomateSymbol && symbol.trim() && (
                                <button
                                    type="button"
                                    onClick={() => onAutomateSymbol(symbol.trim().toUpperCase())}
                                    className="rounded border border-cyan-500/40 bg-cyan-500/15 hover:bg-cyan-500/25 px-2 py-0.5 text-[10px] font-bold text-cyan-300"
                                >
                                    ⚡ Automate
                                </button>
                            )}
                        </div>
                        <input
                            type="text"
                            required
                            placeholder="Search any stock, IPO, or F&O..."
                            value={symbol}
                            onChange={(e) => {
                                setTypingSymbol(true);
                                setSymbol(e.target.value.toUpperCase());
                            }}
                            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 uppercase"
                        />
                        {symbolSuggestions.length > 0 && (
                            <div className="absolute left-0 right-0 top-full mt-1 z-30 max-h-48 overflow-y-auto rounded-lg border border-slate-700 bg-slate-900 shadow-xl">
                                {symbolSuggestions.map((item, idx) => (
                                    <button
                                        key={`${item.exchange}-${item.token}-${idx}`}
                                        type="button"
                                        onClick={() => {
                                            setTypingSymbol(false);
                                            setSymbol(item.symbol);
                                            setLotSize(Math.max(1, Number(item.lotSize || 1)));
                                            setSymbolSuggestions([]);
                                        }}
                                        className="flex w-full items-center justify-between px-3 py-1.5 text-left text-xs text-slate-200 hover:bg-slate-800 border-b border-slate-800/60 last:border-0"
                                    >
                                        <span>
                                            <strong className="text-slate-100">{item.symbol}</strong>
                                            {item.name && item.name !== item.symbol ? <span className="ml-1.5 text-[10px] text-slate-400">{item.name}</span> : null}
                                        </span>
                                        <span className="text-[10px] text-cyan-400">{item.exchange}{item.lotSize > 1 ? ` · Lot ${item.lotSize}` : ''}</span>
                                    </button>
                                ))}
                            </div>
                        )}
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
                                Lots
                            </label>
                            <div className="flex items-center gap-1">
                                <button
                                    type="button"
                                    onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                                    className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-sm font-bold text-slate-200 hover:bg-slate-800"
                                >
                                    -
                                </button>
                                <input
                                    type="number"
                                    min="1"
                                    step="1"
                                    required
                                    value={quantity}
                                    onChange={(e) => setQuantity(Math.max(1, parseInt(e.target.value, 10) || 1))}
                                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2 py-2 text-center text-sm text-slate-100"
                                />
                                <button
                                    type="button"
                                    onClick={() => setQuantity((q) => q + 1)}
                                    className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-sm font-bold text-slate-200 hover:bg-slate-800"
                                >
                                    +
                                </button>
                            </div>
                            <div className="mt-1 text-[10px] text-slate-500">
                                1 lot = {lotSize} units · {orderQuantity} units
                            </div>
                        </div>
                        <div>
                            <label className="block text-[11px] font-semibold text-slate-400 uppercase tracking-wider mb-1">
                                Price (₹)
                            </label>
                            <input
                                type="number"
                                min="0"
                                step="0.05"
                                disabled={orderType === 'MARKET'}
                                placeholder={orderType === 'MARKET' ? 'Market Price' : '0.00'}
                                value={orderType === 'MARKET' ? '' : price}
                                onChange={(e) => setPrice(e.target.value)}
                                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 disabled:opacity-50"
                            />
                        </div>
                    </div>

                    {/* Estimated Value Bar */}
                    <div className="flex items-center justify-between rounded-lg bg-slate-950/70 p-2.5 text-xs border border-slate-800">
                        <span className="text-slate-400">
                            {brokerMode === 'PAPER' ? 'Est. Order Value (₹):' : 'Est. Order Value:'}
                        </span>
                        <span className="font-semibold text-cyan-300 font-mono">
                            {brokerMode === 'PAPER' ? `₹${estimatedValue.toFixed(2)}` : `₹${estimatedValue.toFixed(2)}`}
                        </span>
                    </div>

                    {/* Submit Button */}
                    <button
                        type="submit"
                        disabled={submitting}
                        className={`w-full py-2.5 text-xs font-bold rounded-lg transition-all ${
                            side === 'BUY'
                                ? 'bg-emerald-500 hover:bg-emerald-400 text-slate-950 shadow-lg shadow-emerald-500/20'
                                : 'bg-rose-500 hover:bg-rose-400 text-slate-950 shadow-lg shadow-rose-500/20'
                        }`}
                    >
                        {submitting
                            ? 'Placing Order...'
                            : `${side} ${symbol || 'STOCK'} · ${brokerMode === 'PAPER' ? 'PAPER' : 'REAL'}`}
                    </button>
                </form>
            )}

            {/* View 2: Order Book */}
            {activeTab === 'orders' && (
                <div className="space-y-2">
                    {orderBook.length > 0 && (
                        <div className="grid grid-cols-3 gap-2 rounded-lg border border-slate-800 bg-slate-950/60 p-2 text-[11px]">
                            <div>
                                <div className="text-slate-500">Booked P&amp;L</div>
                                <div className={`text-sm font-bold ${pnlTone(orderPnl.realized)}`}>{formatPnl(orderPnl.realized)}</div>
                            </div>
                            <div>
                                <div className="text-slate-500">Open P&amp;L (live)</div>
                                <div className={`text-sm font-bold ${pnlTone(orderPnl.unrealized)}`}>{formatPnl(orderPnl.unrealized)}</div>
                            </div>
                            <div>
                                <div className="text-slate-500">Total</div>
                                <div className={`text-sm font-bold ${pnlTone(orderPnl.realized + orderPnl.unrealized)}`}>{formatPnl(orderPnl.realized + orderPnl.unrealized)}</div>
                            </div>
                        </div>
                    )}
                <div className={`space-y-2 overflow-y-auto ${initialTab === 'orders' ? 'max-h-[70vh]' : 'max-h-80'}`}>
                    {orderBook.length === 0 ? (
                        <div className="text-center py-8 text-xs text-slate-400">No orders placed today.</div>
                    ) : (
                        orderBook.map((ord, idx) => (
                            <div key={ord.orderid || idx} className="rounded-lg border border-slate-800 bg-slate-950/60 p-2 text-xs">
                                <div className="flex items-center justify-between gap-2">
                                    <span className="flex min-w-0 items-center gap-1.5">
                                        <span className="truncate font-bold text-slate-200">{ord.tradingsymbol || ord.symbol}</span>
                                        {isAutomatedOrder(ord) && (
                                            <span className="rounded bg-cyan-500/20 px-1.5 py-0.5 text-[9px] font-bold uppercase text-cyan-300">Algo</span>
                                        )}
                                        {formatOrderTime(ord) && (
                                            <span className="text-[10px] text-slate-500">{formatOrderTime(ord)}</span>
                                        )}
                                    </span>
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
                                        {ord.transactiontype || ord.side} {ord.quantity} @ ₹{fillPrice(ord) || 'MKT'}
                                    </span>
                                    <span>{ord.ordertype} | {ord.producttype}</span>
                                </div>
                                {(() => {
                                    const info = orderPnl.byOrder.get(ord);
                                    if (!info) return null;
                                    if (info.realized !== null) {
                                        return (
                                            <div className="mt-1 flex items-center justify-between text-[11px]">
                                                <span className="text-slate-500">Exit · booked P&amp;L</span>
                                                <span className={`font-bold ${pnlTone(info.realized)}`}>{formatPnl(info.realized)}</span>
                                            </div>
                                        );
                                    }
                                    if (info.openQty > 0) {
                                        return (
                                            <div className="mt-1 flex items-center justify-between text-[11px]">
                                                <span className="text-slate-500">Open {info.openQty} · live P&amp;L</span>
                                                <span className={`font-bold ${info.unrealized == null ? 'text-slate-500' : pnlTone(info.unrealized)}`}>
                                                    {info.unrealized == null ? 'waiting for price' : formatPnl(info.unrealized)}
                                                </span>
                                            </div>
                                        );
                                    }
                                    return (
                                        <div className="mt-1 text-right text-[10px] text-slate-500">Entry · closed (P&amp;L on its exit order)</div>
                                    );
                                })()}
                                {(ord.status || '').toLowerCase() === 'rejected' && ord.text && (
                                    <div className="mt-1 text-[10px] text-rose-300">{ord.text}</div>
                                )}
                            </div>
                        ))
                    )}
                </div>
                </div>
            )}

            {/* Confirmation Modal */}
            {showConfirm && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
                    <div className="panel max-w-sm w-full space-y-4 border border-cyan-500/30">
                        <h3 className="text-sm font-bold text-slate-100 flex items-center gap-2">
                            <span className={`inline-block w-2.5 h-2.5 rounded-full ${side === 'BUY' ? 'bg-emerald-400' : 'bg-rose-400'}`} />
                            Confirm {brokerMode === 'PAPER' ? 'Paper' : 'Live'} {side} Order
                        </h3>
                        <div className="rounded-lg bg-slate-950 p-3 space-y-2 text-xs">
                            <div className="flex justify-between">
                                <span className="text-slate-400">Symbol:</span>
                                <span className="font-bold text-slate-200">{symbol}</span>
                            </div>
                            <div className="flex justify-between">
                                <span className="text-slate-400">Order & Product:</span>
                                <span className="font-bold text-slate-200">{orderType} ({productType})</span>
                            </div>
                            <div className="flex justify-between">
                                <span className="text-slate-400">Est. Price:</span>
                                <span className="font-bold text-slate-200">₹{effectivePrice.toFixed(2)}</span>
                            </div>
                            <div className="flex justify-between">
                                <span className="text-slate-400">Lots:</span>
                                <span className="font-bold text-slate-200">{quantity} lot(s) × {lotSize} units = {orderQuantity} units</span>
                            </div>
                            <div className="flex justify-between border-t border-slate-800 pt-2">
                                <span className="text-slate-400 font-semibold">Total Value:</span>
                                <span className="font-bold text-cyan-300">₹{estimatedValue.toFixed(2)}</span>
                            </div>
                        </div>

                        <p className="text-[11px] text-amber-400/90 leading-tight">
                            {brokerMode === 'PAPER'
                                ? 'This is a paper trade and does not use real money.'
                                : 'This order will route to Angel One for real-money execution.'}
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
                                autoFocus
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

            {/* Risk Management Controls */}
            <div className="rounded-lg border border-slate-800 bg-slate-950/50 p-3 space-y-2 mt-4">
                <div className="flex items-center justify-between">
                    <span className="text-[11px] font-bold text-slate-300 uppercase tracking-wider">Risk Management</span>
                    {riskStatus?.halted && (
                        <span className="rounded border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 text-[10px] font-bold text-rose-300">
                            HALTED: {riskStatus.haltReason}
                        </span>
                    )}
                </div>

                {/*
                    Toggle and input fields for all 5 risk management settings
                */}
                {[
                    { enabledKey: 'ctc_enabled', valueKey: 'ctc_trigger_points', label: 'CTC Trigger', unit: 'points' },
                    { enabledKey: 'sl_enabled', valueKey: 'sl_points', label: 'Stop Loss', unit: 'points' },
                    { enabledKey: 'pl_enabled', valueKey: 'pl_trigger_amount', label: 'Profit Lock Trigger', unit: '₹' },
                    { enabledKey: 'ue_enabled', valueKey: 'ue_max_loss', label: 'Universal Max Loss', unit: '₹' },
                    { enabledKey: 'csl_enabled', valueKey: 'csl_max_count', label: 'Consecutive SL Count', unit: 'hits' }
                ].map(({ enabledKey, valueKey, label, unit }) => {
                    const isEnabled = risk[enabledKey];
                    return (
                        <div key={enabledKey} className="grid grid-cols-[1fr_72px] items-center gap-2">
                            <label className="flex items-center gap-2 text-[11px] text-slate-300">
                                <input
                                    type="checkbox"
                                    checked={Boolean(isEnabled)}
                                    onChange={(e) => updateRisk(enabledKey, e.target.checked)}
                                    className="accent-cyan-500"
                                />
                                {label}
                            </label>
                            <input
                                type="number"
                                min={enabledKey === 'csl_enabled' ? '1' : '0'}
                                value={risk[valueKey] ?? 0}
                                onChange={(e) => updateRisk(valueKey, Number(e.target.value) || 0)}
                                className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100"
                                title={unit}
                            />
                        </div>
                    );
                })}

                <div className="grid grid-cols-2 gap-2">
                    <label className="text-[10px] text-slate-400">
                        Profit Lock Amount (₹)
                        <input
                            type="number"
                            min="0"
                            value={risk.pl_lock_amount}
                            onChange={(e) => updateRisk('pl_lock_amount', Number(e.target.value) || 0)}
                            className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100"
                        />
                    </label>
                    <label className="text-[10px] text-slate-400">
                        <div className="flex items-center justify-between gap-1">
                            <span>Universal Max Profit ({risk.ue_profit_mode === 'PERCENT' ? '%' : '₹'}, 0 off)</span>
                            <span className="inline-flex rounded border border-slate-700 bg-slate-900 overflow-hidden">
                                <button
                                    type="button"
                                    onClick={() => updateRisk('ue_profit_mode', 'AMOUNT')}
                                    className={`px-1.5 py-0.5 text-[10px] font-bold ${
                                        risk.ue_profit_mode !== 'PERCENT' ? 'bg-cyan-500 text-slate-950' : 'text-slate-400'
                                    }`}
                                >
                                    ₹
                                </button>
                                <button
                                    type="button"
                                    onClick={() => updateRisk('ue_profit_mode', 'PERCENT')}
                                    className={`px-1.5 py-0.5 text-[10px] font-bold ${
                                        risk.ue_profit_mode === 'PERCENT' ? 'bg-cyan-500 text-slate-950' : 'text-slate-400'
                                    }`}
                                >
                                    %
                                </button>
                            </span>
                        </div>
                        <input
                            type="number"
                            min="0"
                            step={risk.ue_profit_mode === 'PERCENT' ? '0.1' : '1'}
                            value={risk.ue_max_profit}
                            onChange={(e) => updateRisk('ue_max_profit', Number(e.target.value) || 0)}
                            className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100"
                        />
                    </label>
                </div>

                <button
                    type="button"
                    onClick={saveRisk}
                    className="w-full rounded-lg border border-cyan-500/40 bg-cyan-500/10 py-1.5 text-xs font-bold text-cyan-300 hover:bg-cyan-500/20"
                >
                    Save Risk Settings
                </button>
                {riskStatus?.consecutiveSlHits !== undefined && (
                    <div className="text-[10px] text-slate-500">
                        Consecutive SL: {riskStatus.consecutiveSlHits}
                    </div>
                )}
            </div>
        </section>
    );
}
