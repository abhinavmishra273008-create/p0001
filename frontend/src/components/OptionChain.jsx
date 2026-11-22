import { useState, useEffect, useMemo } from 'react';
import { apiGet, apiPost } from '../lib/api';
import { CandleChart } from './CandleChart';
import { INTERVAL_SECONDS, applyTickToBar, bucketTime, mergeLiveCandle, sanitizeCandles } from '../lib/indicators';

const POPULAR_UNDERLYINGS = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX', 'RELIANCE', 'TCS'];

export function OptionChain({
    onTradeOption,
    feedState = null,
    ticks = {},
    subscribeChart,
    unsubscribeChart,
    addCandleListener
}) {
    const [underlying, setUnderlying] = useState('NIFTY');
    const [customInput, setCustomInput] = useState('');
    const [selectedExpiry, setSelectedExpiry] = useState('');
    const [expiries, setExpiries] = useState([]);
    const [chainData, setChainData] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);

    // Selected option contract for the Put / Call Chart view
    const [selectedContract, setSelectedContract] = useState(null);
    const [optionCandles, setOptionCandles] = useState([]);
    const [optionLive, setOptionLive] = useState(null);
    const [candleInterval, setCandleInterval] = useState('ONE_MINUTE');
    const [chartLoading, setChartLoading] = useState(false);

    // Active Tab in Option Chain hub
    const [viewMode, setViewMode] = useState('table'); // 'table' | 'chart' | 'oi_bars'

    // Fetch expiries whenever underlying changes
    useEffect(() => {
        let active = true;
        const fetchExpiries = async () => {
            try {
                setLoading(true);
                setError(null);
                const res = await apiGet(`/api/options/expiries?underlying=${encodeURIComponent(underlying)}`);
                if (active && res.ok && Array.isArray(res.data)) {
                    setExpiries(res.data);
                    if (res.data.length > 0) {
                        setSelectedExpiry(res.data[0]);
                    } else {
                        setSelectedExpiry('');
                        setChainData(null);
                    }
                }
            } catch (err) {
                if (active) setError(err instanceof Error ? err.message : 'Failed to fetch expiries');
            } finally {
                if (active) setLoading(false);
            }
        };
        void fetchExpiries();
        return () => { active = false; };
    }, [underlying]);

    // Fetch chain data whenever underlying or expiry changes
    useEffect(() => {
        if (!selectedExpiry) return;
        let active = true;

        const fetchChain = async () => {
            try {
                setLoading(true);
                setError(null);
                const res = await apiGet(`/api/options/chain?underlying=${encodeURIComponent(underlying)}&expiry=${encodeURIComponent(selectedExpiry)}`);
                if (active && res.ok) {
                    setChainData(res);
                    // Default select the ATM Put for immediate chart readiness if not selected
                    if (!selectedContract && res.strikes?.length > 0) {
                        const atm = res.strikes.find(s => s.isAtm) || res.strikes[Math.floor(res.strikes.length / 2)];
                        if (atm?.put) setSelectedContract(atm.put);
                        else if (atm?.call) setSelectedContract(atm.call);
                    }
                }
            } catch (err) {
                if (active) setError(err instanceof Error ? err.message : 'Failed to fetch option chain');
            } finally {
                if (active) setLoading(false);
            }
        };

        void fetchChain();
        const interval = setInterval(fetchChain, 15000); // 15s refresh
        return () => {
            active = false;
            clearInterval(interval);
        };
    }, [underlying, selectedExpiry]);

    // Fetch historical candles when an option contract is selected for Put/Call chart
    useEffect(() => {
        if (!selectedContract) return;
        let active = true;

        const fetchOptionCandles = async () => {
            try {
                setChartLoading(true);
                const now = new Date();
                const pad = (n) => String(n).padStart(2, '0');
                const todate = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;

                const hoursBack = candleInterval === 'ONE_DAY'
                    ? 24 * 120
                    : candleInterval === 'ONE_HOUR'
                        ? 24 * 20
                        : candleInterval === 'FIFTEEN_MINUTE'
                            ? 24 * 5
                            : candleInterval === 'FIVE_MINUTE'
                                ? 24 * 2
                                : 8;

                const from = new Date(now.getTime() - hoursBack * 60 * 60 * 1000);
                const fromdate = `${from.getFullYear()}-${pad(from.getMonth() + 1)}-${pad(from.getDate())} ${pad(from.getHours())}:${pad(from.getMinutes())}`;

                const res = await apiPost('/api/candles', {
                    exchange: selectedContract.exchange || 'NFO',
                    symboltoken: selectedContract.token,
                    interval: candleInterval,
                    symbol: selectedContract.symbol,
                    fromdate,
                    todate
                });

                if (active) {
                    const raw = Array.isArray(res.data) ? res.data : (res.data?.data ?? []);
                    setOptionCandles(sanitizeCandles(raw));
                }
            } catch {
                if (active) setOptionCandles([]);
            } finally {
                if (active) setChartLoading(false);
            }
        };

        void fetchOptionCandles();
        return () => { active = false; };
    }, [selectedContract, candleInterval]);

    useEffect(() => {
        if (!selectedContract?.symbol || !subscribeChart || !addCandleListener) return undefined;
        const symbol = selectedContract.symbol;
        subscribeChart(symbol, candleInterval, {
            exchange: selectedContract.exchange || 'NFO',
            symboltoken: selectedContract.token
        });
        setOptionLive(null);

        const removeListener = addCandleListener((event) => {
            if (String(event.symbol || '').toUpperCase() !== symbol.toUpperCase()) return;
            if (event.interval !== candleInterval) return;
            if (event.type === 'candle:final') {
                setOptionCandles((prev) => mergeLiveCandle(prev, event.candle, INTERVAL_SECONDS[candleInterval] || 60));
            }
            if (event.type === 'candle:update' || event.type === 'candle:final') {
                setOptionLive(event.candle);
            } else if ((event.type === 'chart:init' || event.type === 'chart:reconciled') && Array.isArray(event.candles)) {
                setOptionCandles(sanitizeCandles(event.candles));
            }
        });

        return () => {
            unsubscribeChart?.(symbol, candleInterval);
            removeListener();
        };
    }, [selectedContract, candleInterval, subscribeChart, unsubscribeChart, addCandleListener]);

    useEffect(() => {
        if (!selectedContract?.symbol) return;
        const packet = ticks?.[selectedContract.symbol];
        if (!packet || packet.stale) return;
        if (packet.updatedAt && Date.now() - packet.updatedAt > 12_000) return;
        const tick = packet.tick || packet;
        const ltp = Number(tick?.ltp);
        if (!Number.isFinite(ltp) || ltp <= 0) return;
        const bucket = bucketTime(tick.exchangeTimestamp || packet.updatedAt || Date.now(), candleInterval);
        const span = INTERVAL_SECONDS[candleInterval] || 60;
        setOptionLive((prev) => {
            if (prev && bucket > prev.time) {
                const closed = prev;
                queueMicrotask(() => {
                    setOptionCandles((rows) => mergeLiveCandle(rows, closed, span));
                });
            }
            return applyTickToBar(prev, ltp, bucket);
        });
    }, [ticks, selectedContract, candleInterval]);

    const sentimentBadge = useMemo(() => {
        const pcr = chainData?.pcr ?? 1.0;
        if (pcr > 1.2) return { text: 'Strongly Bullish', color: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30' };
        if (pcr >= 0.9) return { text: 'Neutral / Moderate', color: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/30' };
        return { text: 'Bearish Bias', color: 'bg-rose-500/20 text-rose-300 border-rose-500/30' };
    }, [chainData?.pcr]);

    // Handle selecting a Put or Call row to view its chart
    const handleSelectContractForChart = (contract) => {
        if (!contract) return;
        setSelectedContract(contract);
        setViewMode('chart');
    };

    return (
        <section className="space-y-4">
            {/* Top Control Bar: Underlyings & Expiry */}
            <div className="panel space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] font-bold text-slate-400 uppercase tracking-wider mr-1">Underlying:</span>
                        {POPULAR_UNDERLYINGS.map((item) => (
                            <button
                                key={item}
                                onClick={() => setUnderlying(item)}
                                className={`px-2.5 py-1 text-xs font-bold rounded-lg transition-colors ${
                                    underlying === item
                                        ? 'bg-cyan-500 text-slate-950 shadow-md shadow-cyan-500/20'
                                        : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                                }`}
                            >
                                {item}
                            </button>
                        ))}
                    </div>

                    {/* Custom stock input */}
                    <form
                        onSubmit={(e) => {
                            e.preventDefault();
                            if (customInput.trim()) {
                                setUnderlying(customInput.trim().toUpperCase());
                                setCustomInput('');
                            }
                        }}
                        className="flex gap-1"
                    >
                        <input
                            type="text"
                            placeholder="Stock e.g. INFY, SBIN"
                            value={customInput}
                            onChange={(e) => setCustomInput(e.target.value.toUpperCase())}
                            className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs text-slate-200 uppercase w-36 focus:border-cyan-500 focus:outline-none"
                        />
                        <button type="submit" className="rounded-lg bg-slate-800 hover:bg-slate-700 px-2.5 py-1 text-xs font-semibold text-slate-200">
                            Go
                        </button>
                    </form>
                </div>

                {/* Expiry Selector and Sub-Views Navigation */}
                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-800 pt-3">
                    <div className="flex items-center gap-2">
                        <label className="text-xs text-slate-400 font-semibold">Expiry Date:</label>
                        <select
                            value={selectedExpiry}
                            onChange={(e) => setSelectedExpiry(e.target.value)}
                            disabled={expiries.length === 0}
                            className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs font-bold text-cyan-300 focus:border-cyan-500 focus:outline-none"
                        >
                            {expiries.map((exp) => (
                                <option key={exp} value={exp}>{exp}</option>
                            ))}
                        </select>
                    </div>

                    {/* Navigation between Table, Put/Call Chart, and OI Graph */}
                    <div className="flex gap-1.5">
                        <button
                            onClick={() => setViewMode('table')}
                            className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
                                viewMode === 'table' ? 'bg-cyan-500 text-slate-950 font-bold' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                            }`}
                        >
                            Option Chain Ladder
                        </button>
                        <button
                            onClick={() => setViewMode('chart')}
                            className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
                                viewMode === 'chart' ? 'bg-cyan-500 text-slate-950 font-bold' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                            }`}
                        >
                            {selectedContract ? `${selectedContract.symbol.endsWith('PE') ? 'Put' : 'Call'} Chart` : 'Option Chart'}
                        </button>
                        <button
                            onClick={() => setViewMode('oi_bars')}
                            className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
                                viewMode === 'oi_bars' ? 'bg-cyan-500 text-slate-950 font-bold' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                            }`}
                        >
                            OI Profile
                        </button>
                    </div>
                </div>
            </div>

            {/* F&O Analytics Summary Cards */}
            {chainData && (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <div className="panel p-3 border-cyan-500/20">
                        <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">{underlying} Spot</div>
                        <div className="text-xl font-bold text-cyan-400 mt-1">₹{chainData.spotPrice?.toLocaleString('en-IN')}</div>
                        <div className="text-[10px] text-slate-500">ATM: ₹{chainData.atmStrike}</div>
                    </div>

                    <div className="panel p-3 border-indigo-500/20">
                        <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">Put-Call Ratio (PCR)</div>
                        <div className="text-xl font-bold text-slate-100 mt-1">{chainData.pcr}</div>
                        <span className={`inline-block mt-0.5 text-[10px] font-bold px-1.5 py-0.2 rounded border ${sentimentBadge.color}`}>
                            {sentimentBadge.text}
                        </span>
                    </div>

                    <div className="panel p-3 border-amber-500/20">
                        <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">Max Pain Strike</div>
                        <div className="text-xl font-bold text-amber-300 mt-1">₹{chainData.maxPain?.toLocaleString('en-IN')}</div>
                        <div className="text-[10px] text-slate-500">Least buyer loss strike</div>
                    </div>

                    <div className="panel p-3 border-slate-700">
                        <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">Total Open Interest</div>
                        <div className="text-sm font-semibold text-slate-200 mt-1 flex justify-between">
                            <span className="text-emerald-400">P: {(chainData.totalPutOI / 1000).toFixed(0)}k</span>
                            <span className="text-rose-400">C: {(chainData.totalCallOI / 1000).toFixed(0)}k</span>
                        </div>
                        <div className="text-[10px] text-slate-500 mt-0.5">Contracts active</div>
                    </div>
                </div>
            )}

            {error && (
                <div className="panel text-xs text-rose-400 border-rose-500/30 p-3">
                    {error}
                </div>
            )}

            {/* VIEW 1: Option Candlestick Chart (Put Chart / Call Chart) */}
            {viewMode === 'chart' && (
                <div className="panel space-y-3 border-cyan-500/30">
                    {selectedContract ? (
                        <>
                            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2">
                                <div>
                                    <div className="flex items-center gap-2">
                                        <h3 className="font-bold text-slate-100 text-sm">
                                            {selectedContract.symbol}
                                        </h3>
                                        <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${
                                            selectedContract.symbol.endsWith('PE')
                                                ? 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                                                : 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                                        }`}>
                                            {selectedContract.symbol.endsWith('PE') ? 'PUT OPTION' : 'CALL OPTION'}
                                        </span>
                                    </div>
                                    <p className="text-[11px] text-slate-400 mt-0.5">
                                        LTP: <strong className="text-cyan-300">₹{selectedContract.ltp}</strong> |
                                        IV: <strong className="text-slate-200">{selectedContract.iv}%</strong> |
                                        Delta: <strong className="text-slate-200">{selectedContract.delta}</strong> |
                                        Theta: <strong className="text-rose-300">{selectedContract.theta}</strong>
                                    </p>
                                </div>

                                <div className="flex items-center gap-2">
                                    {onTradeOption && (
                                        <button
                                            onClick={() => onTradeOption(selectedContract.symbol, 'BUY', selectedContract.lotSize || 1, selectedContract.ltp)}
                                            className="rounded-lg bg-emerald-500 hover:bg-emerald-400 px-3 py-1.5 text-xs font-bold text-slate-950 transition-colors"
                                        >
                                            Buy {selectedContract.symbol.endsWith('PE') ? 'Put' : 'Call'}
                                        </button>
                                    )}
                                    <button
                                        onClick={() => setViewMode('table')}
                                        className="rounded-lg bg-slate-800 hover:bg-slate-700 px-3 py-1.5 text-xs font-semibold text-slate-300"
                                    >
                                        Back to Ladder
                                    </button>
                                </div>
                            </div>

                            {chartLoading && optionCandles.length === 0 ? (
                                <div className="text-center py-16 text-xs text-slate-400">Fetching candlestick bars...</div>
                            ) : (
                                <CandleChart
                                    candles={optionCandles}
                                    liveCandle={optionLive}
                                    interval={candleInterval}
                                    onIntervalChange={setCandleInterval}
                                    feedState={feedState}
                                    symbol={selectedContract.symbol || ''}
                                />
                            )}
                        </>
                    ) : (
                        <div className="text-center py-12 text-xs text-slate-400">
                            Select any Put (PE) or Call (CE) contract from the Option Chain ladder below to open its candlestick chart.
                        </div>
                    )}
                </div>
            )}

            {/* VIEW 2: Open Interest (OI) Bar Chart */}
            {viewMode === 'oi_bars' && chainData && (
                <div className="panel space-y-3">
                    <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                        <h3 className="text-xs font-bold text-slate-200 uppercase tracking-wider">
                            Open Interest (OI) Distribution: Calls vs Puts
                        </h3>
                        <div className="flex items-center gap-3 text-xs">
                            <span className="flex items-center gap-1.5">
                                <span className="w-2.5 h-2.5 rounded bg-rose-500" /> Call OI (Resistance)
                            </span>
                            <span className="flex items-center gap-1.5">
                                <span className="w-2.5 h-2.5 rounded bg-emerald-500" /> Put OI (Support)
                            </span>
                        </div>
                    </div>

                    <div className="space-y-1.5 max-h-96 overflow-y-auto pr-1">
                        {chainData.strikes?.map((item) => {
                            const callOi = item.call?.oi || 0;
                            const putOi = item.put?.oi || 0;
                            const maxVal = Math.max(...chainData.strikes.map(s => Math.max(s.call?.oi || 0, s.put?.oi || 0))) || 1;
                            const callWidth = `${(callOi / maxVal) * 100}%`;
                            const putWidth = `${(putOi / maxVal) * 100}%`;

                            return (
                                <div key={item.strikePrice} className={`grid grid-cols-12 items-center text-xs py-1 px-2 rounded ${item.isAtm ? 'bg-cyan-950/40 border border-cyan-500/40' : 'hover:bg-slate-950/40'}`}>
                                    {/* Call Bar (Left) */}
                                    <div className="col-span-5 flex items-center justify-end gap-2">
                                        <span className="text-[10px] text-slate-400">{callOi.toLocaleString()}</span>
                                        <div className="w-32 bg-slate-950 rounded h-3 overflow-hidden flex justify-end">
                                            <div className="bg-rose-500/80 h-full rounded-l" style={{ width: callWidth }} />
                                        </div>
                                    </div>

                                    {/* Strike (Center) */}
                                    <div className="col-span-2 text-center font-bold text-slate-100">
                                        {item.strikePrice}
                                        {item.isAtm && <span className="text-[9px] block text-cyan-400 leading-none">ATM</span>}
                                    </div>

                                    {/* Put Bar (Right) */}
                                    <div className="col-span-5 flex items-center justify-start gap-2">
                                        <div className="w-32 bg-slate-950 rounded h-3 overflow-hidden">
                                            <div className="bg-emerald-500/80 h-full rounded-r" style={{ width: putWidth }} />
                                        </div>
                                        <span className="text-[10px] text-slate-400">{putOi.toLocaleString()}</span>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}

            {/* VIEW 3: Option Chain Table (Ladder) */}
            {viewMode === 'table' && (
                <div className="panel space-y-3 overflow-hidden">
                    <div className="flex flex-wrap items-center justify-between text-xs text-slate-400 border-b border-slate-800 pb-2">
                        <div className="flex items-center gap-2">
                            <span className="font-bold text-slate-200">CALLS (CE)</span>
                            <span className="text-[10px] text-slate-500">Bullish speculation</span>
                        </div>
                        <div className="font-bold text-slate-100">STRIKE</div>
                        <div className="flex items-center gap-2">
                            <span className="text-[10px] text-slate-500">Bearish & hedge</span>
                            <span className="font-bold text-slate-200">PUTS (PE)</span>
                        </div>
                    </div>

                    {loading ? (
                        <div className="text-center py-16 text-xs text-slate-400">Loading Option Chain Matrix...</div>
                    ) : !chainData || chainData.strikes?.length === 0 ? (
                        <div className="text-center py-16 text-xs text-slate-400">No option contracts found for this expiry.</div>
                    ) : (
                        <div className="overflow-x-auto max-h-[600px] overflow-y-auto">
                            <table className="w-full text-center text-xs">
                                <thead className="sticky top-0 bg-slate-900 border-b border-slate-800 text-[11px] text-slate-400 z-10">
                                    <tr>
                                        {/* CALL HEADERS */}
                                        <th className="py-2 px-1 text-slate-400 font-semibold">OI</th>
                                        <th className="py-2 px-1 text-slate-400 font-semibold">Vol</th>
                                        <th className="py-2 px-1 text-slate-400 font-semibold">IV%</th>
                                        <th className="py-2 px-1 text-slate-400 font-semibold">Delta</th>
                                        <th className="py-2 px-1 text-emerald-400 font-bold">Call LTP</th>
                                        <th className="py-2 px-1">Chart</th>

                                        {/* STRIKE */}
                                        <th className="py-2 px-2 bg-slate-950/80 text-cyan-300 font-extrabold border-x border-slate-800">
                                            Strike
                                        </th>

                                        {/* PUT HEADERS */}
                                        <th className="py-2 px-1">Chart</th>
                                        <th className="py-2 px-1 text-rose-400 font-bold">Put LTP</th>
                                        <th className="py-2 px-1 text-slate-400 font-semibold">Delta</th>
                                        <th className="py-2 px-1 text-slate-400 font-semibold">IV%</th>
                                        <th className="py-2 px-1 text-slate-400 font-semibold">Vol</th>
                                        <th className="py-2 px-1 text-slate-400 font-semibold">OI</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {chainData.strikes?.map((row) => {
                                        const c = row.call;
                                        const p = row.put;
                                        const isAtm = row.isAtm;

                                        return (
                                            <tr
                                                key={row.strikePrice}
                                                className={`border-b border-slate-900/80 transition-colors ${
                                                    isAtm
                                                        ? 'bg-cyan-950/30 font-semibold'
                                                        : 'hover:bg-slate-950/50'
                                                }`}
                                            >
                                                {/* Call OI */}
                                                <td className="py-2 px-1 text-slate-300 text-[11px]">{c?.oi ? c.oi.toLocaleString() : '-'}</td>
                                                {/* Call Vol */}
                                                <td className="py-2 px-1 text-slate-400 text-[11px]">{c?.volume ? (c.volume / 1000).toFixed(0) + 'k' : '-'}</td>
                                                {/* Call IV */}
                                                <td className="py-2 px-1 text-slate-400 text-[11px]">{c?.iv ?? '-'}</td>
                                                {/* Call Delta */}
                                                <td className="py-2 px-1 text-slate-300 text-[11px]">{c?.delta ?? '-'}</td>
                                                {/* Call LTP */}
                                                <td
                                                    onClick={() => handleSelectContractForChart(c)}
                                                    className="py-2 px-1 font-bold text-emerald-400 hover:underline cursor-pointer"
                                                >
                                                    ₹{c?.ltp ? c.ltp.toFixed(2) : '-'}
                                                </td>
                                                {/* Call Chart Icon */}
                                                <td className="py-2 px-1">
                                                    {c && (
                                                        <button
                                                            onClick={() => handleSelectContractForChart(c)}
                                                            className="text-[10px] text-cyan-400 hover:text-cyan-300 px-1 py-0.5 rounded bg-cyan-950/60 border border-cyan-800/40"
                                                        >
                                                            📈
                                                        </button>
                                                    )}
                                                </td>

                                                {/* Strike Price (Center) */}
                                                <td className={`py-2 px-3 bg-slate-950/70 font-extrabold border-x border-slate-800 ${
                                                    isAtm ? 'text-cyan-300 bg-cyan-950/60' : 'text-slate-100'
                                                }`}>
                                                    {row.strikePrice}
                                                    {isAtm && <span className="text-[9px] block text-cyan-400 font-bold uppercase">ATM</span>}
                                                </td>

                                                {/* Put Chart Icon */}
                                                <td className="py-2 px-1">
                                                    {p && (
                                                        <button
                                                            onClick={() => handleSelectContractForChart(p)}
                                                            className="text-[10px] text-rose-400 hover:text-rose-300 px-1 py-0.5 rounded bg-rose-950/60 border border-rose-800/40"
                                                        >
                                                            📈
                                                        </button>
                                                    )}
                                                </td>
                                                {/* Put LTP */}
                                                <td
                                                    onClick={() => handleSelectContractForChart(p)}
                                                    className="py-2 px-1 font-bold text-rose-400 hover:underline cursor-pointer"
                                                >
                                                    ₹{p?.ltp ? p.ltp.toFixed(2) : '-'}
                                                </td>
                                                {/* Put Delta */}
                                                <td className="py-2 px-1 text-slate-300 text-[11px]">{p?.delta ?? '-'}</td>
                                                {/* Put IV */}
                                                <td className="py-2 px-1 text-slate-400 text-[11px]">{p?.iv ?? '-'}</td>
                                                {/* Put Vol */}
                                                <td className="py-2 px-1 text-slate-400 text-[11px]">{p?.volume ? (p.volume / 1000).toFixed(0) + 'k' : '-'}</td>
                                                {/* Put OI */}
                                                <td className="py-2 px-1 text-slate-300 text-[11px]">{p?.oi ? p.oi.toLocaleString() : '-'}</td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    )}
                </div>
            )}
        </section>
    );
}
