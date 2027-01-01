import { useState, useEffect, useMemo, useRef } from 'react';
import { apiGet } from '../lib/api';
import { useKeep, useKeptState, useRestored } from '../lib/keptState';
import { CandleChart } from './CandleChart';
import { useLiveCandles } from '../hooks/useLiveCandles';
import { TONE_TEXT, dayChange, formatPct, formatSigned, liveTickOf, toneOf } from '../lib/priceTone';
import { LivePrice } from './LivePrice';

export const UNDERLYING_KEY = 'optionChainUnderlying';

/** One contract of the chosen strike: its values, its buttons and its live chart. */
function OptionChartPane({
    contract, interval, onIntervalChange, selected, feedState, tick, onBuy, onAutomate, subscribeChart, unsubscribeChart, addCandleListener
}) {
    const { candles, liveCandle, notice } = useLiveCandles({
        symbol: contract.symbol,
        interval,
        exchange: contract.exchange || 'NFO',
        token: contract.token,
        tick,
        fallbackLtp: Number(contract.ltp || 0),
        subscribeChart,
        unsubscribeChart,
        addCandleListener
    });
    const isPut = contract.symbol.endsWith('PE');
    const blocked = Boolean(contract.estimated);
    return (
        <div className={`min-w-0 space-y-3 rounded-lg border p-3 ${selected ? 'border-cyan-500/50' : 'border-slate-800'}`}>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2">
                <div>
                    <div className="flex flex-wrap items-center gap-2">
                        <span className={`rounded px-1.5 py-0.5 text-[10px] font-bold text-slate-950 ${isPut ? 'bg-rose-500' : 'bg-emerald-500'}`}>
                            {isPut ? 'Put (PE)' : 'Call (CE)'}
                        </span>
                        <h3 className="font-bold text-slate-100 text-sm">{contract.symbol}</h3>
                        {blocked ? (
                            <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40">
                                ESTIMATED (NO LIVE QUOTE · TRADE BLOCKED)
                            </span>
                        ) : (
                            <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/40 animate-pulse">
                                ● LIVE
                            </span>
                        )}
                        {contract.moneyness && (
                            <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${
                                contract.moneyness === 'ATM'
                                    ? 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40'
                                    : contract.moneyness === 'ITM'
                                        ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                                        : 'bg-slate-800 text-slate-400 border-slate-700'
                            }`}>
                                {contract.moneyness}
                            </span>
                        )}
                    </div>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                        LTP: <strong className={TONE_TEXT[contract.tone || 'flat']}>
                            <LivePrice value={contract.ltp} /> {contract.change != null ? formatPct(contract.changePct) : ''}
                        </strong> |
                        OI: <strong className="text-slate-200">{contract.oi?.toLocaleString?.() ?? 0}</strong> |
                        IV: <strong className="text-slate-200">{contract.iv}%</strong> |
                        Delta: <strong className="text-slate-200">{contract.delta}</strong> |
                        Theta: <strong className="text-rose-300">{contract.theta}</strong>
                    </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    {onBuy && (
                        <button
                            type="button"
                            disabled={blocked}
                            onClick={() => onBuy(contract)}
                            title={blocked ? 'Estimated price — trading blocked until live quote arrives' : undefined}
                            className="rounded-lg bg-emerald-500 hover:bg-emerald-400 px-3 py-1.5 text-xs font-bold text-slate-950 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                            {blocked ? 'Estimated (Blocked)' : `Buy ${isPut ? 'Put' : 'Call'}`}
                        </button>
                    )}
                    {onAutomate && (
                        <button
                            type="button"
                            disabled={blocked}
                            onClick={() => onAutomate(contract)}
                            title={blocked ? 'Estimated price — automation blocked until live quote arrives' : undefined}
                            className="rounded-lg border border-cyan-500/40 bg-cyan-500/15 hover:bg-cyan-500/25 px-3 py-1.5 text-xs font-bold text-cyan-300 disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                            ⚡ Automate
                        </button>
                    )}
                </div>
            </div>
            <CandleChart
                candles={candles}
                liveCandle={liveCandle}
                interval={interval}
                onIntervalChange={onIntervalChange}
                feedState={feedState}
                symbol={contract.symbol}
                notice={notice}
            />
        </div>
    );
}

export function OptionChain({
    onTradeOption,
    onAutomateOption,
    feedState = null,
    ticks = {},
    subscribeChart,
    unsubscribeChart,
    addCandleListener
}) {
    // The expiry and the contract of before a refresh, until their lists are loaded again.
    const wantedRef = useRef(useRestored('optionChain') || null);
    const [underlying, setUnderlying] = useState('');
    const [underlyingOptions, setUnderlyingOptions] = useState([]);
    const [customInput, setCustomInput] = useState('');
    const [selectedExpiry, setSelectedExpiry] = useState('');
    const [expiries, setExpiries] = useState([]);
    const [chainData, setChainData] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);

    // Selected option contract for the Put / Call Chart view
    const [selectedContract, setSelectedContract] = useState(null);
    const [candleInterval, setCandleInterval] = useKeptState('optionInterval', 'ONE_MINUTE');
    const [refreshKey, setRefreshKey] = useState(0);

    // Active Tab in Option Chain hub
    const [viewMode, setViewMode] = useKeptState('optionView', 'table'); // 'table' | 'chart' | 'oi_bars'
    useKeep('optionChain', wantedRef.current || { underlying, expiry: selectedExpiry, contract: selectedContract?.symbol });

    // Reset selected contract when underlying changes
    useEffect(() => {
        setSelectedContract(null);
    }, [underlying, selectedExpiry]);

    useEffect(() => {
        if (!underlying) return;
        try { localStorage.setItem(UNDERLYING_KEY, underlying); } catch { /* no storage */ }
    }, [underlying]);

    // Load available option underlyings directly from the instrument master.
    useEffect(() => {
        let active = true;
        const fetchUnderlyings = async () => {
            try {
                const res = await apiGet('/api/options/underlyings');
                if (!active || !res.ok || !Array.isArray(res.data)) return;
                const available = res.data.map((item) => String(item).trim().toUpperCase()).filter(Boolean);
                setUnderlyingOptions(available);
                // Reopen the user's last underlying; NIFTY is only the first-visit fallback.
                let saved = '';
                try { saved = String(localStorage.getItem(UNDERLYING_KEY) || '').toUpperCase(); } catch { /* no storage */ }
                setUnderlying((current) => current
                    || (saved && available.includes(saved) ? saved : '')
                    || (available.includes('NIFTY') ? 'NIFTY' : available[0])
                    || '');
            } catch {
                if (active) setUnderlyingOptions([]);
            }
        };
        void fetchUnderlyings();
        return () => { active = false; };
    }, []);

    // Fetch expiries whenever underlying changes
    useEffect(() => {
        setSelectedExpiry('');
        setChainData(null);
        setError(null);
        if (!underlying) {
            setExpiries([]);
            setLoading(false);
            return undefined;
        }
        let active = true;
        const fetchExpiries = async () => {
            try {
                setLoading(true);
                setError(null);
                const res = await apiGet(`/api/options/expiries?underlying=${encodeURIComponent(underlying)}`);
                if (active && res.ok && Array.isArray(res.data)) {
                    setExpiries(res.data);
                    if (res.data.length > 0) {
                        const wanted = wantedRef.current;
                        if (wanted?.underlying === underlying && res.data.includes(wanted.expiry)) {
                            setSelectedExpiry(wanted.expiry);
                        } else {
                            wantedRef.current = null;
                            setSelectedExpiry(res.data[0]);
                        }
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

        const fetchChain = async (silent = false) => {
            try {
                if (!silent) setLoading(true);
                setError(null);
                const res = await apiGet(`/api/options/chain?underlying=${encodeURIComponent(underlying)}&expiry=${encodeURIComponent(selectedExpiry)}`);
                if (active && res.ok) {
                    setChainData(res);
                    const wanted = wantedRef.current?.contract;
                    wantedRef.current = null;
                    setSelectedContract((current) => {
                        const prev = current || (wanted ? { symbol: wanted } : null);
                        if (prev && res.strikes?.length > 0) {
                            for (const row of res.strikes) {
                                if (row.call?.symbol === prev.symbol) return row.call;
                                if (row.put?.symbol === prev.symbol) return row.put;
                            }
                        }
                        if (res.strikes?.length > 0) {
                            const atm = res.strikes.find(s => s.isAtm) || res.strikes[Math.floor(res.strikes.length / 2)];
                            return atm?.call || atm?.put || null;
                        }
                        return null;
                    });
                }
            } catch (err) {
                if (active) setError(err instanceof Error ? err.message : 'Failed to fetch option chain');
            } finally {
                if (active && !silent) setLoading(false);
            }
        };

        void fetchChain(false);
        const interval = setInterval(() => void fetchChain(true), 15000);
        return () => {
            active = false;
            clearInterval(interval);
        };
    }, [underlying, selectedExpiry, refreshKey]);

    // Merge live WebSocket ticks onto option chain rows for up-to-date LTP/OI/Volume
    const liveStrikes = useMemo(() => {
        if (!chainData?.strikes) return [];
        const atmStrike = chainData.atmStrike;
        return chainData.strikes.map((row) => {
            const mergeSide = (contract, side) => {
                if (!contract) return null;
                const packet = ticks?.[contract.symbol];
                const tick = liveTickOf(packet);
                const ltp = tick?.ltp > 0 ? Number(tick.ltp) : contract.ltp;
                const oi = tick?.openInterest > 0 ? Number(tick.openInterest) : contract.oi;
                const volume = tick?.volume > 0 ? Number(tick.volume) : contract.volume;
                // Day change must move with the live LTP; the REST snapshot's
                // change is up to 15s old. Estimated (model) prices get no colour.
                const live = dayChange(ltp, tick?.close);
                const change = live.change !== null ? live.change : (contract.estimated ? null : contract.change);
                const changePct = live.change !== null ? live.changePct : (contract.estimated ? null : contract.changePct);
                const moneyness = contract.moneyness || (
                    row.strikePrice === atmStrike
                        ? 'ATM'
                        : (side === 'CE'
                            ? (row.strikePrice < atmStrike ? 'ITM' : 'OTM')
                            : (row.strikePrice > atmStrike ? 'ITM' : 'OTM'))
                );
                return { ...contract, ltp, oi, volume, moneyness, change, changePct, tone: toneOf(change) };
            };
            return {
                ...row,
                call: mergeSide(row.call, 'CE'),
                put: mergeSide(row.put, 'PE')
            };
        });
    }, [chainData, ticks]);

    const selectedStrikeRow = useMemo(() => {
        if (!selectedContract) return null;
        return liveStrikes.find(
            (r) => r.call?.symbol === selectedContract.symbol || r.put?.symbol === selectedContract.symbol
        ) || null;
    }, [liveStrikes, selectedContract]);

    // The call and the put of the chosen strike, side by side.
    const chartContracts = selectedStrikeRow
        ? [selectedStrikeRow.call, selectedStrikeRow.put].filter(Boolean)
        : [selectedContract].filter(Boolean);
    // While the contracts of another underlying or expiry load, the charts stay on the last ones, without their buttons.
    const lastContractsRef = useRef([]);
    if (chartContracts.length > 0) lastContractsRef.current = chartContracts;
    const isChanging = chartContracts.length === 0 && !error && (loading || Boolean(selectedExpiry)) && chainData?.strikes?.length !== 0;
    const shownContracts = isChanging ? lastContractsRef.current : chartContracts;

    const lastUpdatedLabel = useMemo(() => {
        if (!chainData?.lastUpdated) return '';
        return new Date(chainData.lastUpdated).toLocaleTimeString('en-IN', { hour12: false });
    }, [chainData?.lastUpdated]);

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
                    <div className="flex flex-wrap items-center gap-2">
                        <label className="text-xs font-semibold text-slate-400">Underlying:</label>
                        <select
                            value={underlying}
                            onChange={(e) => setUnderlying(e.target.value)}
                            disabled={underlyingOptions.length === 0}
                            className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs font-bold text-cyan-300 focus:border-cyan-500 focus:outline-none max-w-44"
                        >
                            {underlyingOptions.map((item) => (
                                <option key={item} value={item}>{item}</option>
                            ))}
                        </select>

                        {/* Dynamic product/underlying search */}
                        <form
                            onSubmit={(e) => {
                                e.preventDefault();
                                const query = customInput.trim().toUpperCase();
                                if (!query) return;
                                const exact = underlyingOptions.find((item) => item === query);
                                const partial = underlyingOptions.find((item) => item.includes(query));
                                setUnderlying(exact || partial || query);
                                setCustomInput('');
                            }}
                            className="flex items-center gap-1"
                        >
                            <input
                                type="text"
                                list="option-product-list"
                                placeholder="Search F&O / IPO..."
                                value={customInput}
                                onChange={(e) => setCustomInput(e.target.value.toUpperCase())}
                                className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs text-slate-200 uppercase w-44 focus:border-cyan-500 focus:outline-none"
                            />
                            <datalist id="option-product-list">
                                {underlyingOptions.map((item) => (
                                    <option key={item} value={item} />
                                ))}
                            </datalist>
                            <button type="submit" className="rounded-lg bg-slate-800 hover:bg-slate-700 px-2.5 py-1 text-xs font-semibold text-slate-200">
                                Search
                            </button>
                        </form>
                    </div>

                    {onAutomateOption && underlying && (
                        <button
                            type="button"
                            onClick={() => onAutomateOption({
                                underlying,
                                expiry: selectedExpiry,
                                optionType: 'BOTH'
                            })}
                            className="rounded-lg border border-cyan-500/40 bg-cyan-500/15 hover:bg-cyan-500/25 px-3 py-1 text-xs font-bold text-cyan-300"
                        >
                            ⚡ Automate {underlying} (CE+PE)
                        </button>
                    )}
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

                    {/* Navigation between Table, CE + PE Charts, and OI Graph */}
                    <div className="flex flex-wrap items-center gap-1.5">
                        {lastUpdatedLabel && (
                            <span className="text-[10px] text-slate-400 mr-1">
                                Updated {lastUpdatedLabel}
                                {chainData?.spotSource && (
                                    <span className={`ml-1 px-1 py-0.2 rounded text-[9px] font-bold uppercase ${
                                        chainData.spotSource === 'live'
                                            ? 'bg-emerald-500/20 text-emerald-300'
                                            : chainData.spotSource === 'quote'
                                                ? 'bg-cyan-500/20 text-cyan-300'
                                                : 'bg-amber-500/20 text-amber-300'
                                    }`}>
                                        {chainData.spotSource}
                                    </span>
                                )}
                            </span>
                        )}
                        <button
                            onClick={() => setRefreshKey((k) => k + 1)}
                            disabled={loading}
                            className="px-2.5 py-1.5 text-xs font-semibold rounded-lg bg-slate-800 text-cyan-300 hover:bg-slate-700 disabled:opacity-50"
                            title="Refresh live option chain values"
                        >
                            ↻ Refresh
                        </button>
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
                            CE + PE Charts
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

            {/* Estimated data safety banner: never trade on estimated option chain values */}
            {(chainData?.spotSource === 'estimated' || chainData?.hasEstimatedValues) && (
                <div className="rounded-lg border border-amber-500/40 bg-amber-950/35 px-3 py-2 text-xs text-amber-200">
                    <strong>ESTIMATED OPTION CHAIN DATA</strong> — {chainData?.spotSource === 'estimated' ? 'Spot price and ' : ''}some contract premiums marked <span className="rounded bg-amber-500/25 px-1 font-bold text-amber-300">EST</span> are model estimates (no live quote yet). Display only — trading and automation on estimated rows are blocked.
                </div>
            )}

            {/* F&O Analytics Summary Cards */}
            {chainData && (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <div className="panel p-3 border-cyan-500/20">
                        <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
                            {underlying} Spot {chainData.spotSource === 'estimated' && <span className="ml-1 rounded bg-amber-500/25 px-1 py-0.2 text-[9px] font-bold text-amber-300">EST</span>}
                        </div>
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

            {/* VIEW 1: the candles of the call and the put of one strike */}
            {viewMode === 'chart' && (
                <div className="panel space-y-3 border-cyan-500/30">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-bold text-slate-200">
                            {selectedStrikeRow ? `${underlying} ${selectedStrikeRow.strikePrice} · ${selectedExpiry}` : 'Option charts'}
                        </span>
                        <button
                            type="button"
                            onClick={() => setViewMode('table')}
                            className="rounded-lg bg-slate-800 hover:bg-slate-700 px-3 py-1.5 text-xs font-semibold text-slate-300"
                        >
                            Back to Ladder
                        </button>
                    </div>
                    {shownContracts.length > 0 ? (
                        <div className={shownContracts.length > 1 ? 'grid gap-3 lg:grid-cols-2' : ''}>
                            {shownContracts.map((contract) => (
                                <OptionChartPane
                                    // The side, not the symbol: the chart of another strike takes over the same drawing.
                                    key={contract.symbol.slice(-2)}
                                    contract={contract}
                                    interval={candleInterval}
                                    onIntervalChange={setCandleInterval}
                                    selected={contract.symbol === selectedContract?.symbol}
                                    feedState={feedState}
                                    tick={ticks?.[contract.symbol] ?? null}
                                    onBuy={!isChanging && onTradeOption && ((c) => onTradeOption(c.symbol, 'BUY', c.lotSize || 1, c.ltp))}
                                    onAutomate={!isChanging && onAutomateOption && ((c) => onAutomateOption({
                                        underlying,
                                        expiry: selectedExpiry,
                                        optionType: c.symbol.endsWith('PE') ? 'PE' : 'CE',
                                        strikePrice: selectedStrikeRow?.strikePrice || 0,
                                        symbol: c.symbol,
                                        token: c.token,
                                        exchange: c.exchange || 'NFO'
                                    }))}
                                    subscribeChart={subscribeChart}
                                    unsubscribeChart={unsubscribeChart}
                                    addCandleListener={addCandleListener}
                                />
                            ))}
                        </div>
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
                        {liveStrikes.map((item) => {
                            const callOi = item.call?.oi || 0;
                            const putOi = item.put?.oi || 0;
                            const maxVal = Math.max(...liveStrikes.map(s => Math.max(s.call?.oi || 0, s.put?.oi || 0))) || 1;
                            const callWidth = `${(callOi / maxVal) * 100}%`;
                            const putWidth = `${(putOi / maxVal) * 100}%`;

                            return (
                                <div key={item.strikePrice} className={`grid grid-cols-12 items-center text-xs py-1 px-2 rounded ${item.isAtm ? 'bg-cyan-950/40 border border-cyan-500/40' : 'hover:bg-slate-950/40'}`}>
                                    {/* Call Bar (Left) */}
                                    <div className="col-span-5 flex items-center justify-end gap-2">
                                        <span className={`text-[9px] font-bold px-1 rounded ${
                                            item.call?.moneyness === 'ITM' ? 'bg-amber-500/15 text-amber-300' : item.isAtm ? 'bg-cyan-500/15 text-cyan-300' : 'text-slate-500'
                                        }`}>
                                            {item.call?.moneyness || ''}
                                        </span>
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
                                        <span className={`text-[9px] font-bold px-1 rounded ${
                                            item.put?.moneyness === 'ITM' ? 'bg-amber-500/15 text-amber-300' : item.isAtm ? 'bg-cyan-500/15 text-cyan-300' : 'text-slate-500'
                                        }`}>
                                            {item.put?.moneyness || ''}
                                        </span>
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
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400 border-b border-slate-800 pb-2">
                        <div className="flex items-center gap-2">
                            <span className="font-bold text-slate-200">CALLS (CE)</span>
                            <span className="text-[10px] text-slate-500">Bullish speculation</span>
                        </div>
                        <div className="flex items-center gap-2 text-[10px]">
                            <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30 font-bold">ITM</span>
                            <span className="px-1.5 py-0.5 rounded bg-cyan-500/20 text-cyan-300 border border-cyan-500/40 font-bold">ATM</span>
                            <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 border border-slate-700 font-bold">OTM</span>
                        </div>
                        <div className="flex items-center gap-2">
                            <span className="text-[10px] text-slate-500">Bearish & hedge</span>
                            <span className="font-bold text-slate-200">PUTS (PE)</span>
                        </div>
                    </div>

                    {loading ? (
                        <div className="text-center py-16 text-xs text-slate-400">Loading Option Chain Matrix...</div>
                    ) : !chainData || liveStrikes.length === 0 ? (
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
                                        <th className="py-2 px-1 text-slate-200 font-bold">Call LTP</th>
                                        <th className="py-2 px-1">Chart</th>

                                        {/* STRIKE */}
                                        <th className="py-2 px-2 bg-slate-950/80 text-cyan-300 font-extrabold border-x border-slate-800">
                                            Strike
                                        </th>

                                        {/* PUT HEADERS */}
                                        <th className="py-2 px-1">Chart</th>
                                        <th className="py-2 px-1 text-slate-200 font-bold">Put LTP</th>
                                        <th className="py-2 px-1 text-slate-400 font-semibold">Delta</th>
                                        <th className="py-2 px-1 text-slate-400 font-semibold">IV%</th>
                                        <th className="py-2 px-1 text-slate-400 font-semibold">Vol</th>
                                        <th className="py-2 px-1 text-slate-400 font-semibold">OI</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {liveStrikes.map((row) => {
                                        const c = row.call;
                                        const p = row.put;
                                        const isAtm = row.isAtm;
                                        const callItm = c?.moneyness === 'ITM';
                                        const putItm = p?.moneyness === 'ITM';
                                        const callBg = isAtm ? 'bg-cyan-950/35' : (callItm ? 'bg-amber-950/20' : '');
                                        const putBg = isAtm ? 'bg-cyan-950/35' : (putItm ? 'bg-amber-950/20' : '');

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
                                                <td className={`py-2 px-1 text-slate-300 text-[11px] ${callBg}`}>{c?.oi ? c.oi.toLocaleString() : '-'}</td>
                                                {/* Call Vol */}
                                                <td className={`py-2 px-1 text-slate-400 text-[11px] ${callBg}`}>{c?.volume ? (c.volume >= 1000 ? (c.volume / 1000).toFixed(1) + 'k' : c.volume) : '-'}</td>
                                                {/* Call IV */}
                                                <td className={`py-2 px-1 text-slate-400 text-[11px] ${callBg}`}>{c?.iv ?? '-'}</td>
                                                {/* Call Delta */}
                                                <td className={`py-2 px-1 text-slate-300 text-[11px] ${callBg}`}>{c?.delta ?? '-'}</td>
                                                {/* Call LTP */}
                                                <td
                                                    onClick={() => handleSelectContractForChart(c)}
                                                    className={`py-2 px-1 font-bold hover:underline cursor-pointer ${TONE_TEXT[c?.tone || 'flat']} ${callBg}`}
                                                    title={c ? `${c.symbol} day change ${formatSigned(c.change)} ${formatPct(c.changePct)}` : undefined}
                                                >
                                                    <div className="flex items-center justify-center gap-1">
                                                        {c?.moneyness && (
                                                            <span className={`text-[9px] font-bold px-1 rounded ${
                                                                c.moneyness === 'ATM'
                                                                    ? 'bg-cyan-500/20 text-cyan-300'
                                                                    : c.moneyness === 'ITM'
                                                                        ? 'bg-amber-500/20 text-amber-300'
                                                                        : 'bg-slate-800/80 text-slate-500'
                                                            }`}>
                                                                {c.moneyness}
                                                            </span>
                                                        )}
                                                        <LivePrice value={c?.ltp} />
                                                        {c?.estimated && (
                                                            <span className="text-[9px] font-bold px-1 rounded bg-amber-500/25 text-amber-300 border border-amber-500/40" title="Estimated model value (no live quote) — cannot trade">
                                                                EST
                                                            </span>
                                                        )}
                                                    </div>
                                                    {c?.change != null && (
                                                        <div className="text-[9px] font-medium tabular-nums opacity-90">{formatPct(c.changePct)}</div>
                                                    )}
                                                </td>
                                                {/* Call Chart & Automate Icons */}
                                                <td className={`py-2 px-1 ${callBg}`}>
                                                    {c && (
                                                        <div className="flex items-center justify-center gap-1">
                                                            <button
                                                                onClick={() => handleSelectContractForChart(c)}
                                                                className="text-[10px] text-cyan-400 hover:text-cyan-300 px-1 py-0.5 rounded bg-cyan-950/60 border border-cyan-800/40"
                                                                title={`Open ${c.symbol} chart`}
                                                            >
                                                                📈
                                                            </button>
                                                            {onAutomateOption && (
                                                                <button
                                                                    type="button"
                                                                    disabled={Boolean(c.estimated)}
                                                                    onClick={() => !c.estimated && onAutomateOption({
                                                                        underlying,
                                                                        expiry: selectedExpiry,
                                                                        optionType: 'CE',
                                                                        strikePrice: row.strikePrice,
                                                                        symbol: c.symbol,
                                                                        token: c.token,
                                                                        exchange: c.exchange || 'NFO'
                                                                    })}
                                                                    className="text-[10px] text-amber-300 hover:text-amber-200 px-1 py-0.5 rounded bg-amber-950/50 border border-amber-700/40 disabled:opacity-30 disabled:cursor-not-allowed"
                                                                    title={c.estimated ? 'Estimated price — trading blocked' : `Automate ${c.symbol}`}
                                                                >
                                                                    ⚡
                                                                </button>
                                                            )}
                                                        </div>
                                                    )}
                                                </td>

                                                {/* Strike Price (Center) */}
                                                <td className={`py-2 px-3 bg-slate-950/70 font-extrabold border-x border-slate-800 ${
                                                    isAtm ? 'text-cyan-300 bg-cyan-950/60' : 'text-slate-100'
                                                }`}>
                                                    {row.strikePrice}
                                                    {isAtm && <span className="text-[9px] block text-cyan-400 font-bold uppercase">ATM</span>}
                                                </td>

                                                {/* Put Chart & Automate Icons */}
                                                <td className={`py-2 px-1 ${putBg}`}>
                                                    {p && (
                                                        <div className="flex items-center justify-center gap-1">
                                                            <button
                                                                onClick={() => handleSelectContractForChart(p)}
                                                                className="text-[10px] text-rose-400 hover:text-rose-300 px-1 py-0.5 rounded bg-rose-950/60 border border-rose-800/40"
                                                                title={`Open ${p.symbol} chart`}
                                                            >
                                                                📈
                                                            </button>
                                                            {onAutomateOption && (
                                                                <button
                                                                    type="button"
                                                                    disabled={Boolean(p.estimated)}
                                                                    onClick={() => !p.estimated && onAutomateOption({
                                                                        underlying,
                                                                        expiry: selectedExpiry,
                                                                        optionType: 'PE',
                                                                        strikePrice: row.strikePrice,
                                                                        symbol: p.symbol,
                                                                        token: p.token,
                                                                        exchange: p.exchange || 'NFO'
                                                                    })}
                                                                    className="text-[10px] text-amber-300 hover:text-amber-200 px-1 py-0.5 rounded bg-amber-950/50 border border-amber-700/40 disabled:opacity-30 disabled:cursor-not-allowed"
                                                                    title={p.estimated ? 'Estimated price — trading blocked' : `Automate ${p.symbol}`}
                                                                >
                                                                    ⚡
                                                                </button>
                                                            )}
                                                        </div>
                                                    )}
                                                </td>
                                                {/* Put LTP */}
                                                <td
                                                    onClick={() => handleSelectContractForChart(p)}
                                                    className={`py-2 px-1 font-bold hover:underline cursor-pointer ${TONE_TEXT[p?.tone || 'flat']} ${putBg}`}
                                                    title={p ? `${p.symbol} day change ${formatSigned(p.change)} ${formatPct(p.changePct)}` : undefined}
                                                >
                                                    <div className="flex items-center justify-center gap-1">
                                                        {p?.estimated && (
                                                            <span className="text-[9px] font-bold px-1 rounded bg-amber-500/25 text-amber-300 border border-amber-500/40" title="Estimated model value (no live quote) — cannot trade">
                                                                EST
                                                            </span>
                                                        )}
                                                        <LivePrice value={p?.ltp} />
                                                        {p?.moneyness && (
                                                            <span className={`text-[9px] font-bold px-1 rounded ${
                                                                p.moneyness === 'ATM'
                                                                    ? 'bg-cyan-500/20 text-cyan-300'
                                                                    : p.moneyness === 'ITM'
                                                                        ? 'bg-amber-500/20 text-amber-300'
                                                                        : 'bg-slate-800/80 text-slate-500'
                                                            }`}>
                                                                {p.moneyness}
                                                            </span>
                                                        )}
                                                    </div>
                                                    {p?.change != null && (
                                                        <div className="text-[9px] font-medium tabular-nums opacity-90">{formatPct(p.changePct)}</div>
                                                    )}
                                                </td>
                                                {/* Put Delta */}
                                                <td className={`py-2 px-1 text-slate-300 text-[11px] ${putBg}`}>{p?.delta ?? '-'}</td>
                                                {/* Put IV */}
                                                <td className={`py-2 px-1 text-slate-400 text-[11px] ${putBg}`}>{p?.iv ?? '-'}</td>
                                                {/* Put Vol */}
                                                <td className={`py-2 px-1 text-slate-400 text-[11px] ${putBg}`}>{p?.volume ? (p.volume >= 1000 ? (p.volume / 1000).toFixed(1) + 'k' : p.volume) : '-'}</td>
                                                {/* Put OI */}
                                                <td className={`py-2 px-1 text-slate-300 text-[11px] ${putBg}`}>{p?.oi ? p.oi.toLocaleString() : '-'}</td>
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
