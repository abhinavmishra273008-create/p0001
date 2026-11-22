import { useState, useEffect, useMemo } from 'react';
import { apiGet, apiPost } from '../lib/api';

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
    const [activeTab, setActiveTab] = useState('ticket'); // 'ticket' | 'orders'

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
            const interval = setInterval(fetchOrderBook, 5000);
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
                price: orderType === 'LIMIT' ? parseFloat(price) : undefined
            };

            const result = await apiPost('/api/trade/order', payload);
            setFeedback({
                type: 'success',
                message: `Order submitted! ID: ${result.orderId || 'SUCCESS'}`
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

    return (
        <section className="panel">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3 mb-4">
                <div className="flex gap-2">
                    <button
                        onClick={() => setActiveTab('ticket')}
                        className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
                            activeTab === 'ticket' ? 'bg-cyan-500 text-slate-950' : 'bg-slate-800 text-slate-300'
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

            {activeTab === 'ticket' ? (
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
                        {side} {symbol || 'STOCK'}
                    </button>
                </form>
            ) : (
                /* Order Book List */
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
                            <div className="flex justify-between border-t border-slate-800 pt-2">
                                <span className="text-slate-400 font-semibold">Total Value:</span>
                                <span className="font-bold text-cyan-300">₹{estimatedValue.toFixed(2)}</span>
                            </div>
                        </div>

                        <p className="text-[11px] text-amber-400/90 leading-tight">
                            Note: This order will be routed to Angel One exchange servers under your active account.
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

