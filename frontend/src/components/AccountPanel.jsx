import { useState } from 'react';

export function AccountPanel({ snapshot, onTradeSymbol }) {
    const [subTab, setSubTab] = useState('positions'); // 'positions' | 'holdings' | 'margin'

    const positions = Array.isArray(snapshot?.positions?.data) ? snapshot.positions.data : [];
    const holdings = Array.isArray(snapshot?.holdings?.data) ? snapshot.holdings.data : [];
    const margin = snapshot?.margin || { availableCash: 0, netMargin: 0, collateral: 0, utilisedMargin: 0 };
    const dayPnl = snapshot?.dayPnl ?? 0;

    return (
        <section className="space-y-4">
            {/* Wallet & Key Margins Summary */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                <div className="panel p-3 border-emerald-500/20">
                    <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">Available Cash</div>
                    <div className="text-xl font-bold text-emerald-400 mt-1">
                        ₹{margin.availableCash.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </div>
                    <div className="text-[10px] text-slate-500 mt-0.5">Angel One Trading Balance</div>
                </div>

                <div className="panel p-3 border-cyan-500/20">
                    <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">Collateral Margin</div>
                    <div className="text-xl font-bold text-cyan-400 mt-1">
                        ₹{margin.collateral.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </div>
                    <div className="text-[10px] text-slate-500 mt-0.5">Pledge benefit</div>
                </div>

                <div className="panel p-3 border-amber-500/20">
                    <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">Margin Utilized</div>
                    <div className="text-xl font-bold text-amber-300 mt-1">
                        ₹{margin.utilisedMargin.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </div>
                    <div className="text-[10px] text-slate-500 mt-0.5">Open order & position debits</div>
                </div>

                <div className={`panel p-3 border ${dayPnl >= 0 ? 'border-emerald-500/40 bg-emerald-950/20' : 'border-rose-500/40 bg-rose-950/20'}`}>
                    <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">Day Real-Time P&L</div>
                    <div className={`text-xl font-bold mt-1 ${dayPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                        {dayPnl >= 0 ? '+' : ''}₹{dayPnl.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </div>
                    <div className="text-[10px] text-slate-500 mt-0.5">
                        Updated {snapshot?.updatedAt ? new Date(snapshot.updatedAt).toLocaleTimeString() : 'connecting...'}
                    </div>
                </div>
            </div>

            {/* Tabbed Portfolio Container */}
            <div className="panel space-y-4">
                <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                    <div className="flex gap-2">
                        <button
                            onClick={() => setSubTab('positions')}
                            className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
                                subTab === 'positions' ? 'bg-cyan-500 text-slate-950 font-bold' : 'bg-slate-800 text-slate-300'
                            }`}
                        >
                            Open Positions ({positions.length})
                        </button>
                        <button
                            onClick={() => setSubTab('holdings')}
                            className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
                                subTab === 'holdings' ? 'bg-cyan-500 text-slate-950 font-bold' : 'bg-slate-800 text-slate-300'
                            }`}
                        >
                            Demat Holdings ({holdings.length})
                        </button>
                        <button
                            onClick={() => setSubTab('margin')}
                            className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
                                subTab === 'margin' ? 'bg-cyan-500 text-slate-950 font-bold' : 'bg-slate-800 text-slate-300'
                            }`}
                        >
                            Margin Limits
                        </button>
                    </div>
                    <div className="text-xs text-slate-400 hidden sm:block">
                        Auto-polled every 10 seconds from Angel One
                    </div>
                </div>

                {/* SubTab 1: Positions */}
                {subTab === 'positions' && (
                    <div className="overflow-x-auto">
                        {positions.length === 0 ? (
                            <div className="text-center py-10 text-xs text-slate-400">
                                No open intraday or carry-forward positions active in Angel One.
                            </div>
                        ) : (
                            <table className="w-full text-left text-xs">
                                <thead>
                                    <tr className="border-b border-slate-800 text-slate-400">
                                        <th className="py-2 px-3">Symbol</th>
                                        <th className="py-2 px-3">Product</th>
                                        <th className="py-2 px-3 text-right">Net Qty</th>
                                        <th className="py-2 px-3 text-right">Avg Price</th>
                                        <th className="py-2 px-3 text-right">LTP</th>
                                        <th className="py-2 px-3 text-right">P&L (₹)</th>
                                        <th className="py-2 px-3 text-center">Action</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {positions.map((pos, idx) => {
                                        const pnl = parseFloat(pos.pnl || '0');
                                        const sym = pos.tradingsymbol || pos.symbolname;
                                        const netQty = parseInt(pos.netqty || '0', 10);
                                        return (
                                            <tr key={idx} className="border-b border-slate-900/60 hover:bg-slate-950/40">
                                                <td className="py-2.5 px-3 font-semibold text-slate-100">{sym}</td>
                                                <td className="py-2.5 px-3 text-slate-400">{pos.producttype}</td>
                                                <td className="py-2.5 px-3 text-right font-medium text-slate-200">{netQty}</td>
                                                <td className="py-2.5 px-3 text-right text-slate-300">{parseFloat(pos.avgnetprice || '0').toFixed(2)}</td>
                                                <td className="py-2.5 px-3 text-right text-cyan-300">{parseFloat(pos.ltp || '0').toFixed(2)}</td>
                                                <td className={`py-2.5 px-3 text-right font-bold ${pnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                                                    {pnl >= 0 ? '+' : ''}{pnl.toFixed(2)}
                                                </td>
                                                <td className="py-2.5 px-3 text-center">
                                                    {netQty !== 0 && onTradeSymbol && (
                                                        <button
                                                            onClick={() => onTradeSymbol(sym, netQty > 0 ? 'SELL' : 'BUY', Math.abs(netQty))}
                                                            className="rounded bg-rose-500/20 hover:bg-rose-500/30 text-rose-300 border border-rose-500/40 px-2 py-1 text-[11px] font-semibold"
                                                        >
                                                            Square Off
                                                        </button>
                                                    )}
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        )}
                    </div>
                )}

                {/* SubTab 2: Holdings */}
                {subTab === 'holdings' && (
                    <div className="overflow-x-auto">
                        {holdings.length === 0 ? (
                            <div className="text-center py-10 text-xs text-slate-400">
                                No equity delivery holdings found in this Demat account.
                            </div>
                        ) : (
                            <table className="w-full text-left text-xs">
                                <thead>
                                    <tr className="border-b border-slate-800 text-slate-400">
                                        <th className="py-2 px-3">Stock</th>
                                        <th className="py-2 px-3 text-right">Quantity</th>
                                        <th className="py-2 px-3 text-right">Avg Cost</th>
                                        <th className="py-2 px-3 text-right">LTP</th>
                                        <th className="py-2 px-3 text-right">Current Value</th>
                                        <th className="py-2 px-3 text-right">Overall P&L</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {holdings.map((h, idx) => {
                                        const qty = parseInt(h.quantity || '0', 10);
                                        const avgCost = parseFloat(h.averageprice || '0');
                                        const ltp = parseFloat(h.ltp || '0');
                                        const curVal = qty * ltp;
                                        const pnl = parseFloat(h.profitandloss || '0');
                                        const pnlPct = parseFloat(h.pnlpercentage || '0');
                                        return (
                                            <tr key={idx} className="border-b border-slate-900/60 hover:bg-slate-950/40">
                                                <td className="py-2.5 px-3 font-semibold text-slate-100">{h.tradingsymbol || h.symbolname}</td>
                                                <td className="py-2.5 px-3 text-right text-slate-300">{qty}</td>
                                                <td className="py-2.5 px-3 text-right text-slate-300">₹{avgCost.toFixed(2)}</td>
                                                <td className="py-2.5 px-3 text-right text-cyan-300">₹{ltp.toFixed(2)}</td>
                                                <td className="py-2.5 px-3 text-right font-medium text-slate-200">₹{curVal.toFixed(2)}</td>
                                                <td className={`py-2.5 px-3 text-right font-bold ${pnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                                                    {pnl >= 0 ? '+' : ''}₹{pnl.toFixed(2)} ({pnlPct.toFixed(2)}%)
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        )}
                    </div>
                )}

                {/* SubTab 3: Margin / RMS */}
                {subTab === 'margin' && (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                        <div className="rounded-lg bg-slate-950 p-3 space-y-2 border border-slate-800">
                            <h4 className="font-semibold text-slate-300 border-b border-slate-800 pb-1">Fund Summary</h4>
                            <div className="flex justify-between">
                                <span className="text-slate-400">Net Balance:</span>
                                <span className="font-bold text-slate-200">₹{margin.netMargin.toFixed(2)}</span>
                            </div>
                            <div className="flex justify-between">
                                <span className="text-slate-400">Available Cash:</span>
                                <span className="font-bold text-emerald-400">₹{margin.availableCash.toFixed(2)}</span>
                            </div>
                            <div className="flex justify-between">
                                <span className="text-slate-400">Total Collateral:</span>
                                <span className="font-bold text-cyan-400">₹{margin.collateral.toFixed(2)}</span>
                            </div>
                        </div>
                        <div className="rounded-lg bg-slate-950 p-3 space-y-2 border border-slate-800">
                            <h4 className="font-semibold text-slate-300 border-b border-slate-800 pb-1">Usage Breakdown</h4>
                            <div className="flex justify-between">
                                <span className="text-slate-400">Utilised Margin:</span>
                                <span className="font-bold text-amber-300">₹{margin.utilisedMargin.toFixed(2)}</span>
                            </div>
                            <div className="flex justify-between">
                                <span className="text-slate-400">Day P&L Status:</span>
                                <span className={`font-bold ${dayPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                                    {dayPnl >= 0 ? 'Profit' : 'Loss'} (₹{Math.abs(dayPnl).toFixed(2)})
                                </span>
                            </div>
                        </div>
                    </div>
                )}
            </div>
        </section>
    );
}
