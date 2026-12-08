import { useMemo, useState, useEffect, useRef } from 'react';
import { apiGet } from '../lib/api';
import { TONE_TEXT, dayChange, formatPct, formatSigned, tickDirection } from '../lib/priceTone';
import { LivePrice } from './LivePrice';

export function Watchlist({ watchlist, ticks, onAdd, onRemove, onSelect, selectedSymbol }) {
    const [input, setInput] = useState('');
    const [suggestions, setSuggestions] = useState([]);
    const [searching, setSearching] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const dropdownRef = useRef(null);

    // Debounced search on input change
    useEffect(() => {
        const query = input.trim();
        if (query.length < 2) {
            setSuggestions([]);
            return;
        }

        const timer = setTimeout(async () => {
            try {
                setSearching(true);
                const res = await apiGet(`/api/instruments/search?q=${encodeURIComponent(query)}`);
                if (res.data && Array.isArray(res.data)) {
                    setSuggestions(res.data.slice(0, 8));
                }
            } catch {
                setSuggestions([]);
            } finally {
                setSearching(false);
            }
        }, 300);

        return () => clearTimeout(timer);
    }, [input]);

    // Close dropdown on outside click
    useEffect(() => {
        const handleClickOutside = (e) => {
            if (dropdownRef.current && !dropdownRef.current.contains(e.target)) {
                setSuggestions([]);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    const handleSelectSuggestion = async (sym) => {
        setBusy(true);
        setError('');
        setSuggestions([]);
        setInput('');
        try {
            await onAdd(sym);
            if (onSelect) onSelect(sym);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to add symbol');
        } finally {
            setBusy(false);
        }
    };

    const rows = useMemo(() => {
        return watchlist.map((item) => {
            const record = ticks[item.symbol];
            const data = record?.tick;
            const ltp = Number(data?.ltp) || 0;
            // Colour follows the day change vs previous close. With no close
            // (LTP-only packet) or no tick yet the row stays neutral.
            const { change, changePct, tone } = dayChange(ltp, data?.close);
            return {
                symbol: item.symbol,
                ltp,
                change,
                changePct,
                tone,
                lastMove: tickDirection(ltp, record?.prevLtp),
                stale: record?.stale ?? true
            };
        });
    }, [ticks, watchlist]);

    return (
        <section className="panel relative">
            <div className="mb-3 flex items-center justify-between">
                <h2 className="text-base font-bold text-slate-100 flex items-center gap-2">
                    <span className="inline-block w-2 h-2 rounded-full bg-cyan-400" />
                    Market Watchlist
                </h2>
                <span className="text-[11px] text-slate-400 font-medium">({watchlist.length})</span>
            </div>

            {/* Search Input with Autocomplete */}
            <div className="relative mb-3" ref={dropdownRef}>
                <form
                    onSubmit={async (e) => {
                        e.preventDefault();
                        if (!input.trim()) return;
                        await handleSelectSuggestion(input.trim().toUpperCase());
                    }}
                    className="flex gap-1.5"
                >
                    <input
                        className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder-slate-500 uppercase focus:border-cyan-500 focus:outline-none"
                        placeholder="Search e.g. TATA, INFY, SBIN..."
                        value={input}
                        onChange={(e) => {
                            setInput(e.target.value);
                            if (error) setError('');
                        }}
                    />
                    <button
                        type="submit"
                        disabled={busy || !input.trim()}
                        className="rounded-lg bg-emerald-500 hover:bg-emerald-400 px-3 py-2 text-xs font-bold text-slate-950 disabled:opacity-50"
                    >
                        {busy ? '...' : 'Add'}
                    </button>
                </form>

                {error && <p className="mt-1.5 text-[11px] text-rose-400">{error}</p>}

                {/* Suggestions Dropdown */}
                {suggestions.length > 0 && (
                    <div className="absolute left-0 right-0 top-full mt-1 z-30 max-h-56 overflow-y-auto rounded-lg border border-slate-700 bg-slate-900 shadow-xl">
                        {suggestions.map((item, idx) => (
                            <button
                                key={idx}
                                type="button"
                                onClick={() => handleSelectSuggestion(item.symbol)}
                                className="w-full flex items-center justify-between px-3 py-2 text-xs hover:bg-slate-800 text-left border-b border-slate-800/60 last:border-0"
                            >
                                <span className="font-semibold text-slate-200">{item.symbol}</span>
                                <span className="text-[10px] text-cyan-400 bg-cyan-950/60 border border-cyan-800/40 px-1.5 py-0.5 rounded">
                                    {item.exchange}
                                </span>
                            </button>
                        ))}
                    </div>
                )}
                {searching && suggestions.length === 0 && (
                    <div className="absolute left-0 right-0 top-full mt-1 z-30 rounded-lg border border-slate-700 bg-slate-900 p-2 text-center text-xs text-slate-400">
                        Searching instruments...
                    </div>
                )}
            </div>

            {/* Watchlist Rows */}
            <div className="space-y-2 max-h-[500px] overflow-y-auto pr-0.5">
                {rows.length === 0 ? (
                    <div className="text-center py-8 text-xs text-slate-500">
                        Watchlist is empty. Search a symbol above to monitor live quotes.
                    </div>
                ) : (
                    rows.map((row) => (
                        <div
                            key={row.symbol}
                            className={`rounded-xl border p-2.5 transition-all cursor-pointer ${
                                selectedSymbol === row.symbol
                                    ? 'border-cyan-400/80 bg-cyan-950/30 shadow-md shadow-cyan-950/30'
                                    : 'border-slate-800/80 bg-slate-950/60 hover:border-slate-700'
                            }`}
                            onClick={() => onSelect(row.symbol)}
                        >
                            <div className="flex items-center justify-between">
                                <span className="text-xs font-bold text-slate-200">{row.symbol}</span>
                                <button
                                    className="text-[11px] text-slate-500 hover:text-rose-400 px-1"
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        onRemove(row.symbol);
                                    }}
                                >
                                    ✕
                                </button>
                            </div>
                            <div className="mt-1 flex items-center justify-between text-xs">
                                <span className={`flex items-center gap-1 font-semibold ${row.stale ? 'text-slate-400' : TONE_TEXT[row.tone]}`}>
                                    {row.ltp > 0 && !row.stale && row.lastMove !== 'flat' && (
                                        <span aria-hidden="true" className={`text-[9px] ${TONE_TEXT[row.lastMove]}`}>
                                            {row.lastMove === 'up' ? '▲' : '▼'}
                                        </span>
                                    )}
                                    <LivePrice value={row.ltp} placeholder="Waiting tick..." className={row.ltp > 0 ? '' : 'text-slate-500'} />
                                </span>
                                <span className={`font-medium tabular-nums ${row.stale ? 'text-slate-400' : TONE_TEXT[row.tone]}`}>
                                    {row.change === null ? '—' : `${formatSigned(row.change)} ${formatPct(row.changePct)}`}
                                </span>
                            </div>
                            {row.stale && row.ltp > 0 && (
                                <div className="mt-1 text-[10px] font-semibold text-amber-400">
                                    STALE (&gt;10s)
                                </div>
                            )}
                        </div>
                    ))
                )}
            </div>
        </section>
    );
}
