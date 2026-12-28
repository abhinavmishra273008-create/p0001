import { useKeptState } from '../lib/keptState';
import { TONE_PANEL, TONE_TEXT, formatPct, formatSignedInr, liveTickOf, toneOf } from '../lib/priceTone';

function parseOptionDetails(position) {
    const symbol = String(position.tradingsymbol || position.symbolname || position.symbol || '').toUpperCase();
    const optionType = position.optionType || position.optiontype || (symbol.endsWith('CE') ? 'CE' : symbol.endsWith('PE') ? 'PE' : '-');
    // From the symbol list (the backend adds them), else from a name like NIFTY12JAN2726000CE.
    const [, nameExpiry, nameStrike] = /^.+?(\d{2}[A-Z]{3}\d{2})(\d+(?:\.\d+)?)(?:CE|PE)$/.exec(symbol) || [];
    const strikePrice = Number(position.strikePrice ?? position.strikeprice ?? position.strike ?? 0) || Number(nameStrike) || null;
    const expiryDate = position.expiryDate || position.expirydate || position.expiry || nameExpiry || null;

    return {
        stockName: position.stockName || position.symbolname || position.name || symbol,
        optionType,
        strikePrice,
        expiryDate
    };
}

function safeNumber(value, fallback = 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
}

function formatCurrency(value) {
    return safeNumber(value).toLocaleString('en-IN', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
    });
}

export function AccountPanel({ snapshot, ticks = {}, brokerMode = 'PAPER', onTradeSymbol, initialSubTab = 'positions' }) {
    const [subTab, setSubTab] = useKeptState('accountTab', initialSubTab);

    const positions = Array.isArray(snapshot?.positions?.data) ? snapshot.positions.data : [];
    const holdings = Array.isArray(snapshot?.holdings?.data) ? snapshot.holdings.data : [];
    const margin = {
        availableCash: safeNumber(snapshot?.margin?.availableCash),
        netMargin: safeNumber(snapshot?.margin?.netMargin),
        collateral: safeNumber(snapshot?.margin?.collateral),
        utilisedMargin: safeNumber(snapshot?.margin?.utilisedMargin)
    };
    const positionHistory = Array.isArray(snapshot?.positionHistory)
        ? snapshot.positionHistory
        : positions.map((position) => ({ ...position, status: 'Open' }));

    let unrealizedDelta = 0;
    let latestTickAt = 0;
    for (const pos of positions) {
        const sym = pos.tradingsymbol || pos.symbolname || pos.symbol;
        const packet = sym ? ticks?.[sym] : null;
        const liveTick = liveTickOf(packet);
        const liveLtp = safeNumber(liveTick?.ltp, 0);
        if (liveLtp > 0) {
            const netQty = parseInt(pos.netqty ?? pos.quantity ?? '0', 10);
            const snapLtp = safeNumber(pos.ltp ?? pos.lastprice ?? pos.averageprice, 0);
            if (netQty !== 0 && snapLtp > 0) {
                unrealizedDelta += (liveLtp - snapLtp) * netQty;
            }
            if (packet?.updatedAt && packet.updatedAt > latestTickAt) {
                latestTickAt = packet.updatedAt;
            }
        }
    }
    const chargesPaid = safeNumber(snapshot?.chargesPaid, 0);
    const grossDayPnl = safeNumber(snapshot?.grossDayPnl ?? (safeNumber(snapshot?.dayPnl) + chargesPaid)) + unrealizedDelta;
    const netDayPnl = grossDayPnl - chargesPaid;
    const dayPnl = netDayPnl;
    const dayTone = toneOf(dayPnl);
    const lastUpdated = latestTickAt || snapshot?.updatedAt;

    return (
        <section className="space-y-4">
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                <div className="panel p-3 border-emerald-500/20">
                    <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">{brokerMode === 'PAPER' ? 'Virtual Balance' : 'Available Cash'}</div>
                    <div className="text-xl font-bold text-emerald-400 mt-1">₹{formatCurrency(brokerMode === 'PAPER' ? safeNumber(snapshot?.coins, 10000) : margin.availableCash)}</div>
                    <div className="text-[10px] text-slate-500 mt-0.5">{brokerMode === 'PAPER' ? 'Paper trading balance (net)' : 'Trading account balance'}</div>
                </div>
                <div className="panel p-3 border-cyan-500/20">
                    <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">Collateral Margin</div>
                    <div className="text-xl font-bold text-cyan-400 mt-1">₹{formatCurrency(margin.collateral)}</div>
                    <div className="text-[10px] text-slate-500 mt-0.5">Pledge benefit</div>
                </div>
                <div className="panel p-3 border-amber-500/20">
                    <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">Margin Utilized</div>
                    <div className="text-xl font-bold text-amber-300 mt-1">₹{formatCurrency(margin.utilisedMargin)}</div>
                    <div className="text-[10px] text-slate-500 mt-0.5">Open position debits</div>
                </div>
                <div className={`panel p-3 border ${TONE_PANEL[dayTone]}`}>
                    <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">Day Net P&amp;L (After Charges)</div>
                    <div className={`text-xl font-bold mt-1 tabular-nums ${TONE_TEXT[dayTone]}`}>
                        {formatSignedInr(netDayPnl)}
                    </div>
                    <div className="text-[10px] text-slate-400 mt-0.5 tabular-nums">
                        Gross: <span className={TONE_TEXT[toneOf(grossDayPnl)]}>{formatSignedInr(grossDayPnl)}</span> · Charges: <span className="text-amber-300">₹{formatCurrency(chargesPaid)}</span>
                    </div>
                    <div className="text-[10px] text-slate-500 mt-0.5">Updated {lastUpdated ? new Date(lastUpdated).toLocaleTimeString() : 'connecting...'}</div>
                </div>
            </div>

            <div className="panel space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
                    <div className="flex flex-wrap gap-2">
                        {/* Account sub-tab navigation */}
                        <button onClick={() => setSubTab('positions')} className={`px-3 py-1.5 text-xs font-semibold rounded-lg ${subTab === 'positions' ? 'bg-cyan-500 text-slate-950' : 'bg-slate-800 text-slate-300'}`}>Positions ({positionHistory.length})</button>
                        <button onClick={() => setSubTab('holdings')} className={`px-3 py-1.5 text-xs font-semibold rounded-lg ${subTab === 'holdings' ? 'bg-cyan-500 text-slate-950' : 'bg-slate-800 text-slate-300'}`}>Demat Holdings ({holdings.length})</button>
                        <button onClick={() => setSubTab('margin')} className={`px-3 py-1.5 text-xs font-semibold rounded-lg ${subTab === 'margin' ? 'bg-cyan-500 text-slate-950' : 'bg-slate-800 text-slate-300'}`}>Margin Limits</button>
                    </div>
                </div>

                {subTab === 'positions' && (
                    <div className="overflow-x-auto">
                        {positionHistory.length === 0 ? (
                            <div className="text-center py-10 text-xs text-slate-400">No positions available. Execute a trade to see it here.</div>
                        ) : (
                            <table className="w-full text-left text-xs min-w-[980px]">
                                <thead>
                                    <tr className="border-b border-slate-800 text-slate-400">
                                        <th className="py-2 px-3">Stock / Index</th>
                                        <th className="py-2 px-3 text-right">Strike</th>
                                        <th className="py-2 px-3 text-center">Type</th>
                                        <th className="py-2 px-3">Expiry</th>
                                        <th className="py-2 px-3 text-right">Entry Price</th>
                                        <th className="py-2 px-3 text-right">Quantity</th>
                                        <th className="py-2 px-3 text-right">LTP</th>
                                        <th className="py-2 px-3 text-right">P&amp;L (₹)</th>
                                        <th className="py-2 px-3 text-center">Status</th>
                                        <th className="py-2 px-3 text-center">Action</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {positionHistory.map((pos, idx) => {
                                        const details = parseOptionDetails(pos);
                                        const sym = pos.tradingsymbol || pos.symbolname || pos.symbol;
                                        const status = pos.status || 'Open';
                                        const isClosed = status.toLowerCase() === 'closed';
                                        const netQty = parseInt(pos.netqty || pos.quantity || '0', 10);
                                        const isShort = !isClosed && netQty < 0;
                                        const buyPrice = parseFloat(pos.buyavgprice ?? pos.avgnetprice ?? pos.averageprice ?? '0');
                                        const sellPrice = parseFloat(pos.sellavgprice ?? pos.avgnetprice ?? pos.averageprice ?? '0');
                                        const snapLtp = parseFloat(pos.ltp ?? pos.lastprice ?? pos.averageprice ?? '0');
                                        const packet = !isClosed && sym ? ticks?.[sym] : null;
                                        const liveTick = liveTickOf(packet);
                                        const liveLtp = safeNumber(liveTick?.ltp, 0);
                                        const ltp = liveLtp > 0 ? liveLtp : snapLtp;
                                        const pnl = isClosed
                                            ? parseFloat(pos.pnl ?? pos.realizedPnl ?? '0')
                                            : liveLtp > 0 && netQty !== 0
                                                ? (netQty > 0 ? (ltp - buyPrice) * netQty : (sellPrice - ltp) * Math.abs(netQty)) + safeNumber(pos.realizedPnl, 0)
                                                : parseFloat(pos.pnl ?? (netQty > 0 ? (ltp - buyPrice) * netQty : netQty < 0 ? (sellPrice - ltp) * Math.abs(netQty) : '0'));
                                        return (
                                            <tr key={`${sym}-${idx}`} className="border-b border-slate-900/60 hover:bg-slate-950/40">
                                                <td className="py-2.5 px-3">
                                                    <div className="font-semibold text-slate-100">{details.stockName}</div>
                                                    <div className="text-[10px] text-slate-500">{sym}</div>
                                                </td>
                                                <td className="py-2.5 px-3 text-right text-slate-300">{details.strikePrice ? details.strikePrice.toLocaleString('en-IN') : '-'}</td>
                                                <td className="py-2.5 px-3 text-center"><span className="rounded bg-slate-800 px-2 py-0.5 text-[10px] font-bold text-slate-300">{details.optionType}</span></td>
                                                <td className="py-2.5 px-3 text-slate-300">{details.expiryDate || '-'}</td>
                                                <td className="py-2.5 px-3 text-right text-slate-300">
                                                    ₹{(isShort ? sellPrice : buyPrice).toFixed(2)}
                                                    {isShort && <div className="text-[10px] text-rose-300">sold</div>}
                                                </td>
                                                <td className={`py-2.5 px-3 text-right font-medium ${isShort ? 'text-rose-300' : 'text-slate-200'}`}>{isShort ? netQty : Math.abs(netQty || parseInt(pos.quantity || '0', 10))}</td>
                                                <td className="py-2.5 px-3 text-right text-cyan-300">₹{ltp.toFixed(2)}</td>
                                                <td className={`py-2.5 px-3 text-right font-bold tabular-nums ${TONE_TEXT[toneOf(pnl)]}`}>{formatSignedInr(pnl)}</td>
                                                <td className="py-2.5 px-3 text-center"><span className={`rounded px-2 py-0.5 text-[10px] font-bold ${isClosed ? 'bg-slate-700 text-slate-300' : isShort ? 'bg-rose-500/20 text-rose-300' : 'bg-emerald-500/15 text-emerald-300'}`}>{isShort ? 'Open · SHORT' : status}</span></td>
                                                <td className="py-2.5 px-3 text-center">
                                                    {!isClosed && netQty !== 0 && onTradeSymbol && (
                                                        <button
                                                            onClick={() => {
                                                                const side = netQty > 0 ? 'SELL' : 'BUY';
                                                                if (window.confirm(`${side === 'SELL' ? 'Sell' : 'Buy back'} ${Math.abs(netQty)} ${sym} at the market price now?`)) onTradeSymbol(sym, side, Math.abs(netQty), pos.producttype);
                                                            }}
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

                {subTab === 'holdings' && (
                    <div className="overflow-x-auto">
                        {holdings.length === 0 ? (
                            <div className="text-center py-10 text-xs text-slate-400">No equity delivery holdings found.</div>
                        ) : (
                            <table className="w-full text-left text-xs min-w-[760px]">
                                <thead><tr className="border-b border-slate-800 text-slate-400"><th className="py-2 px-3">Stock</th><th className="py-2 px-3 text-right">Quantity</th><th className="py-2 px-3 text-right">Avg Cost</th><th className="py-2 px-3 text-right">LTP</th><th className="py-2 px-3 text-right">Current Value</th><th className="py-2 px-3 text-right">Overall P&amp;L</th></tr></thead>
                                <tbody>{holdings.map((h, idx) => {
                                    const qty = parseInt(h.quantity || '0', 10);
                                    const avgCost = parseFloat(h.averageprice || '0');
                                    const ltp = parseFloat(h.ltp || '0');
                                    const currentValue = qty * ltp;
                                    const pnl = parseFloat(h.profitandloss || '0');
                                    const pnlPct = parseFloat(h.pnlpercentage || '0');
                                    return <tr key={idx} className="border-b border-slate-900/60"><td className="py-2.5 px-3 font-semibold text-slate-100">{h.tradingsymbol || h.symbolname}</td><td className="py-2.5 px-3 text-right">{qty}</td><td className="py-2.5 px-3 text-right">₹{avgCost.toFixed(2)}</td><td className="py-2.5 px-3 text-right text-cyan-300">₹{ltp.toFixed(2)}</td><td className="py-2.5 px-3 text-right">₹{currentValue.toFixed(2)}</td><td className={`py-2.5 px-3 text-right font-bold tabular-nums ${TONE_TEXT[toneOf(pnl)]}`}>{formatSignedInr(pnl)} {formatPct(pnlPct)}</td></tr>;
                                })}</tbody>
                            </table>
                        )}
                    </div>
                )}

                {subTab === 'margin' && (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                        <div className="rounded-lg bg-slate-950 p-3 space-y-2 border border-slate-800">
                            <h4 className="font-semibold text-slate-300 border-b border-slate-800 pb-1">Fund Summary</h4>
                            <div className="flex justify-between"><span className="text-slate-400">Net Balance</span><span className="font-bold text-slate-200">₹{formatCurrency(margin.netMargin)}</span></div>
                            <div className="flex justify-between"><span className="text-slate-400">Available Cash</span><span className="font-bold text-emerald-400">₹{formatCurrency(margin.availableCash)}</span></div>
                            <div className="flex justify-between"><span className="text-slate-400">Total Collateral</span><span className="font-bold text-cyan-400">₹{formatCurrency(margin.collateral)}</span></div>
                        </div>
                        <div className="rounded-lg bg-slate-950 p-3 space-y-2 border border-slate-800">
                            <h4 className="font-semibold text-slate-300 border-b border-slate-800 pb-1">Usage Breakdown</h4>
                            <div className="flex justify-between"><span className="text-slate-400">Utilised Margin</span><span className="font-bold text-amber-300">₹{formatCurrency(margin.utilisedMargin)}</span></div>
                            <div className="flex justify-between"><span className="text-slate-400">Day P&amp;L Status</span><span className={`font-bold ${TONE_TEXT[dayTone]}`}>{dayTone === 'up' ? 'Profit' : dayTone === 'down' ? 'Loss' : 'Flat'} (₹{formatCurrency(Math.abs(dayPnl))})</span></div>
                        </div>
                    </div>
                )}
            </div>
        </section>
    );
}
