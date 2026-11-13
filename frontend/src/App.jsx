import { useEffect, useMemo, useState } from 'react';
import { apiDelete, apiGet, apiPost } from './lib/api';
import { useBackendSocket } from './hooks/useBackendSocket';
import { Watchlist } from './components/Watchlist';
import { SymbolDetail } from './components/SymbolDetail';
import { AccountPanel } from './components/AccountPanel';
import { CandleChart } from './components/CandleChart';
import { TradingPanel } from './components/TradingPanel';
import { IpoPanel } from './components/IpoPanel';

function App() {
    const [password, setPassword] = useState('');
    const [authenticated, setAuthenticated] = useState(false);
    const [error, setError] = useState(null);
    const [activeNav, setActiveNav] = useState('terminal'); // 'terminal' | 'portfolio' | 'orders' | 'ipos'
    const [selectedSymbol, setSelectedSymbol] = useState(null);
    const [accountSnapshot, setAccountSnapshot] = useState(null);
    const [candles, setCandles] = useState([]);
    const [candleInterval, setCandleInterval] = useState('ONE_MINUTE');
    const [marketHours, setMarketHours] = useState(null);

    const { connectionState, watchlist, ticks, send } = useBackendSocket(authenticated);

    // Account snapshot polling every 10 seconds
    const fetchAccount = async () => {
        try {
            const data = await apiGet('/api/account/snapshot');
            setAccountSnapshot(data);
        } catch {
            // ignore periodic fetch error
        }
    };

    useEffect(() => {
        if (!authenticated) return;
        void fetchAccount();
        const timer = setInterval(fetchAccount, 10_000);
        return () => clearInterval(timer);
    }, [authenticated]);

    // Market status polling
    useEffect(() => {
        if (!authenticated) return;
        void apiGet('/api/health').then((health) => {
            setMarketHours(health.marketHoursIst);
        });
        const timer = setInterval(() => {
            void apiGet('/api/health').then((health) => {
                setMarketHours(health.marketHoursIst);
            });
        }, 30_000);
        return () => clearInterval(timer);
    }, [authenticated]);

    // Candlestick historical data fetch
    useEffect(() => {
        if (!selectedSymbol) return;
        const selected = watchlist.find((s) => s.symbol === selectedSymbol);
        if (!selected) return;

        const now = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        const todate = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
        
        // Multi-hour lookback based on interval
        const hoursBack = candleInterval === 'ONE_DAY' ? 24 * 30 : candleInterval === 'FIFTEEN_MINUTE' ? 24 : candleInterval === 'FIVE_MINUTE' ? 8 : 2;
        const from = new Date(now.getTime() - hoursBack * 60 * 60 * 1000);
        const fromdate = `${from.getFullYear()}-${pad(from.getMonth() + 1)}-${pad(from.getDate())} ${pad(from.getHours())}:${pad(from.getMinutes())}`;

        void apiPost('/api/candles', {
            exchange: selected.exchange,
            symboltoken: selected.token,
            interval: candleInterval,
            fromdate,
            todate
        })
            .then((res) => {
                const rows = res.data?.data ?? [];
                const mapped = rows.map((item) => ({
                    time: Math.floor(new Date(item[0]).getTime() / 1000),
                    open: item[1],
                    high: item[2],
                    low: item[3],
                    close: item[4]
                }));
                setCandles(mapped);
            })
            .catch(() => {
                setCandles([]);
            });
    }, [selectedSymbol, watchlist, candleInterval]);

    const selectedTick = selectedSymbol ? ticks[selectedSymbol] ?? null : null;

    const connectionBadgeClass = useMemo(() => {
        if (connectionState === 'CONNECTED') return 'badge bg-emerald-500/20 text-emerald-400 border border-emerald-500/30';
        if (connectionState === 'RECONNECTING') return 'badge bg-amber-500/20 text-amber-300 border border-amber-500/30';
        return 'badge bg-rose-500/20 text-rose-300 border border-rose-500/30';
    }, [connectionState]);

    // Handle Square Off or Quick Trade from Account/Positions table
    const handleTradeFromPosition = (symbol) => {
        setSelectedSymbol(symbol);
        setActiveNav('terminal');
    };

    if (!authenticated) {
        return (
            <main className="mx-auto flex min-h-screen max-w-md items-center px-6">
                <section className="panel w-full border border-cyan-500/20 shadow-2xl">
                    <div className="flex items-center gap-2 mb-2">
                        <span className="w-3 h-3 rounded-full bg-cyan-400 animate-pulse" />
                        <h1 className="text-xl font-bold text-slate-100">Angel One Live Workstation</h1>
                    </div>
                    <p className="text-xs text-slate-400">
                        Enter your dashboard password to access live trading, real-time wallet & P&L, and IPOs.
                    </p>
                    <form
                        className="mt-5 space-y-3"
                        onSubmit={async (event) => {
                            event.preventDefault();
                            setError(null);
                            try {
                                await apiPost('/api/dashboard/login', { password });
                                setAuthenticated(true);
                            } catch (e) {
                                setError(e instanceof Error ? e.message : 'Login failed');
                            }
                        }}
                    >
                        <input
                            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-slate-100 placeholder-slate-500 focus:border-cyan-500 focus:outline-none"
                            type="password"
                            value={password}
                            onChange={(e) => setPassword(e.target.value)}
                            placeholder="Dashboard password"
                        />
                        {error && <p className="text-xs font-semibold text-rose-400">{error}</p>}
                        <button className="w-full rounded-lg bg-cyan-400 hover:bg-cyan-300 px-3 py-2.5 text-xs font-bold text-slate-950 transition-colors shadow-lg shadow-cyan-400/20">
                            Unlock Terminal
                        </button>
                    </form>
                </section>
            </main>
        );
    }

    const availableCash = accountSnapshot?.margin?.availableCash ?? 0;
    const dayPnl = accountSnapshot?.dayPnl ?? 0;

    return (
        <main className="mx-auto max-w-7xl px-4 py-4 sm:px-6 space-y-4">
            {/* Top Bar Header */}
            <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 pb-3">
                <div className="flex items-center gap-3">
                    <div className="w-8 h-8 rounded-lg bg-cyan-500/20 border border-cyan-500/40 flex items-center justify-center font-black text-cyan-400">
                        AO
                    </div>
                    <div>
                        <h1 className="text-lg font-bold text-slate-100 flex items-center gap-2">
                            Angel One Trading Station
                        </h1>
                        <p className="text-[11px] text-slate-400">
                            SmartAPI WS 2.0 Live Feed | Real Market Order Routing
                        </p>
                    </div>
                </div>

                {/* Right quick badges: Wallet, P&L, Market & Stream Status */}
                <div className="flex flex-wrap items-center gap-2 sm:gap-3 text-xs">
                    <div className="rounded-lg bg-slate-900 border border-slate-800 px-2.5 py-1">
                        <span className="text-[10px] text-slate-400 block leading-tight">Cash Balance</span>
                        <strong className="text-emerald-400 text-xs">
                            ₹{availableCash.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </strong>
                    </div>

                    <div className="rounded-lg bg-slate-900 border border-slate-800 px-2.5 py-1">
                        <span className="text-[10px] text-slate-400 block leading-tight">Day P&L</span>
                        <strong className={`text-xs ${dayPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                            {dayPnl >= 0 ? '+' : ''}₹{dayPnl.toFixed(2)}
                        </strong>
                    </div>

                    <span className={connectionBadgeClass}>{connectionState}</span>

                    <span className={`badge ${marketHours?.open ? 'bg-emerald-600/20 text-emerald-300 border border-emerald-500/30' : 'bg-slate-800 text-slate-300 border border-slate-700'}`}>
                        {marketHours?.open ? 'MARKET OPEN' : 'MARKET CLOSED'}
                    </span>
                </div>
            </header>

            {/* Navigation Tabs */}
            <nav className="flex items-center gap-2 border-b border-slate-800 pb-2">
                {[
                    { id: 'terminal', label: 'Live Terminal & Trading' },
                    { id: 'portfolio', label: 'Wallet & Portfolio' },
                    { id: 'ipos', label: 'IPO Hub' },
                    { id: 'orders', label: 'Order History' }
                ].map((tab) => (
                    <button
                        key={tab.id}
                        onClick={() => setActiveNav(tab.id)}
                        className={`px-3.5 py-1.5 text-xs font-bold rounded-lg transition-colors ${
                            activeNav === tab.id
                                ? 'bg-cyan-500 text-slate-950 shadow-md shadow-cyan-500/20'
                                : 'bg-slate-900 text-slate-300 hover:bg-slate-800 border border-slate-800'
                        }`}
                    >
                        {tab.label}
                    </button>
                ))}
            </nav>

            {/* View 1: Live Terminal */}
            {activeNav === 'terminal' && (
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
                    {/* Left Column: Watchlist (4 cols) */}
                    <div className="lg:col-span-4">
                        <Watchlist
                            watchlist={watchlist}
                            ticks={ticks}
                            selectedSymbol={selectedSymbol}
                            onSelect={setSelectedSymbol}
                            onAdd={async (symbol) => {
                                await apiPost('/api/watchlist', { symbol, mode: 3 });
                                send({ type: 'watchlist:add', symbol, mode: 3 });
                            }}
                            onRemove={async (symbol) => {
                                await apiDelete(`/api/watchlist/${encodeURIComponent(symbol)}`);
                                send({ type: 'watchlist:remove', symbol });
                                if (selectedSymbol === symbol) {
                                    setSelectedSymbol(null);
                                }
                            }}
                        />
                    </div>

                    {/* Right Columns: Chart, Depth & Quick Trade (8 cols) */}
                    <div className="space-y-4 lg:col-span-8">
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <SymbolDetail symbol={selectedSymbol} tick={selectedTick} />
                            <TradingPanel
                                selectedSymbol={selectedSymbol}
                                ticks={ticks}
                                onOrderPlaced={() => void fetchAccount()}
                            />
                        </div>

                        <section className="panel">
                            <CandleChart
                                candles={candles}
                                interval={candleInterval}
                                onIntervalChange={setCandleInterval}
                            />
                        </section>
                    </div>
                </div>
            )}

            {/* View 2: Portfolio & Wallet */}
            {activeNav === 'portfolio' && (
                <AccountPanel
                    snapshot={accountSnapshot}
                    onTradeSymbol={handleTradeFromPosition}
                />
            )}

            {/* View 3: IPO Hub */}
            {activeNav === 'ipos' && (
                <IpoPanel />
            )}

            {/* View 4: Order History */}
            {activeNav === 'orders' && (
                <div className="max-w-4xl mx-auto">
                    <TradingPanel
                        selectedSymbol={selectedSymbol}
                        ticks={ticks}
                        onOrderPlaced={() => void fetchAccount()}
                    />
                </div>
            )}
        </main>
    );
}

export default App;
