import { useEffect, useMemo, useRef, useState } from 'react';
import { apiDelete, apiGet, apiPost, setAuthToken } from './lib/api';
import { INTERVAL_SECONDS, applyTickToBar, bucketTime, mergeLiveCandle } from './lib/indicators';
import { useBackendSocket } from './hooks/useBackendSocket';
import { TONE_PANEL, TONE_TEXT, formatSignedInr, liveTickOf, toneOf } from './lib/priceTone';
import { Watchlist } from './components/Watchlist';
import { SymbolDetail } from './components/SymbolDetail';
import { AccountPanel } from './components/AccountPanel';
import { CandleChart } from './components/CandleChart';
import { TradingPanel } from './components/TradingPanel';
import { OptionChain } from './components/OptionChain';
import { MultiAccountPanel } from './components/MultiAccountPanel';
import { ProfileSettings } from './components/ProfileSettings';
import { AlgoAutomationPanel } from './components/AlgoAutomationPanel';

const NAV_IDS = ['terminal', 'options', 'positions', 'accounts', 'automation', 'orders', 'profile'];

function navFromHash() {
    const id = String(window.location.hash || '').replace(/^#\/?/, '').toLowerCase();
    return NAV_IDS.includes(id) ? id : null;
}

function readSavedNav() {
    try {
        const saved = localStorage.getItem('activeNav');
        return NAV_IDS.includes(saved) ? saved : null;
    } catch {
        return null;
    }
}

export default function App() {
    const [password, setPassword] = useState('');
    const [authenticated, setAuthenticated] = useState(false);
    const [authResolved, setAuthResolved] = useState(false);
    const [error, setError] = useState(null);
    // The open page lives in the URL hash (#automation, #orders, ...) so a browser refresh
    // reopens the same page; localStorage is the fallback for a bare URL.
    const [activeNav, setActiveNav] = useState(() => navFromHash() || readSavedNav() || 'terminal');
    const [selectedSymbol, setSelectedSymbol] = useState(null);
    const [accountSnapshot, setAccountSnapshot] = useState(null);
    const [candles, setCandles] = useState([]);
    const [candleNotice, setCandleNotice] = useState('');
    const [liveCandle, setLiveCandle] = useState(null);
    const [candleInterval, setCandleInterval] = useState('ONE_MINUTE');
    const prevChartSymbolRef = useRef(null);
    const switchingTimeframeRef = useRef(false);
    const [marketHours, setMarketHours] = useState(null);
    const [brokerMode, setBrokerMode] = useState('PAPER');
    const [showLiveConfirmModal, setShowLiveConfirmModal] = useState(false);
    const [modeError, setModeError] = useState(null);
    const [navHistory, setNavHistory] = useState([]);
    const [automationPreset, setAutomationPreset] = useState(null);

    const {
        connectionState,
        feedState,
        watchlist,
        ticks,
        accountSnapshot: socketSnapshot,
        send,
        subscribeChart,
        unsubscribeChart,
        addCandleListener
    } = useBackendSocket(authenticated);

    // Sync account snapshot from real-time WebSocket broadcast (eliminates polling broker REST APIs)
    useEffect(() => {
        if (socketSnapshot) {
            setAccountSnapshot(socketSnapshot);
        }
    }, [socketSnapshot]);

    // The session cookie / token survives a browser refresh; restore it before rendering login.
    useEffect(() => {
        let active = true;
        void apiGet('/api/dashboard/session')
            .then((session) => {
                if (active) {
                    if (session.authenticated) {
                        setAuthenticated(true);
                    } else {
                        setAuthToken(null);
                        setAuthenticated(false);
                    }
                }
            })
            .catch(() => {
                if (active) {
                    setAuthToken(null);
                    setAuthenticated(false);
                }
            })
            .finally(() => {
                if (active) setAuthResolved(true);
            });
        return () => {
            active = false;
        };
    }, []);

    useEffect(() => {
        try {
            localStorage.setItem('activeNav', activeNav);
        } catch {
            // storage unavailable (private mode); the URL hash still keeps the page
        }
        if (navFromHash() !== activeNav) {
            const url = `${window.location.pathname}${window.location.search}#${activeNav}`;
            // First load: replace so there is no extra history entry; later: push so Back works.
            if (!window.location.hash) window.history.replaceState(null, '', url);
            else window.history.pushState(null, '', url);
        }
    }, [activeNav]);

    // Browser Back / Forward buttons move between pages.
    useEffect(() => {
        const onHashChange = () => {
            const nav = navFromHash();
            if (nav) setActiveNav(nav);
        };
        window.addEventListener('popstate', onHashChange);
        window.addEventListener('hashchange', onHashChange);
        return () => {
            window.removeEventListener('popstate', onHashChange);
            window.removeEventListener('hashchange', onHashChange);
        };
    }, []);

    // Initial account snapshot fetch on login (subsequent updates stream in real-time over WebSocket)
    const fetchAccount = async () => {
        try {
            const data = await apiGet('/api/account/snapshot');
            setAccountSnapshot(data);
        } catch {
            // ignore periodic fetch error
        }
    };

    // Fetch initial Broker Mode
    const fetchBrokerMode = async () => {
        try {
            const res = await apiGet('/api/broker/mode');
            if (res.ok && res.mode) {
                setBrokerMode(res.mode);
            }
        } catch {
            // silent fail
        }
    };

    useEffect(() => {
        if (!authenticated) return;
        void fetchAccount();
        void fetchBrokerMode();
    }, [authenticated]);

    const handleToggleMode = async (targetMode) => {
        setModeError(null);
        if (targetMode === 'LIVE') {
            setShowLiveConfirmModal(true);
            return;
        }
        try {
            const res = await apiPost('/api/broker/mode', { mode: 'PAPER' });
            if (res.ok) {
                setBrokerMode('PAPER');
                void fetchAccount();
            }
        } catch (err) {
            setModeError(err instanceof Error ? err.message : 'Failed to switch to Paper mode');
        }
    };

    const confirmSwitchToLive = async () => {
        setModeError(null);
        try {
            const res = await apiPost('/api/broker/mode', { mode: 'LIVE', confirmLive: true });
            if (res.ok) {
                setBrokerMode('LIVE');
                setShowLiveConfirmModal(false);
                void fetchAccount();
            }
        } catch (err) {
            setModeError(err instanceof Error ? err.message : 'Failed to switch to Real Trading');
        }
    };

    // Market status polling
    useEffect(() => {
        if (!authenticated) return;
        void apiGet('/api/health')
            .then((health) => {
                setMarketHours(health.marketHoursIst);
            })
            .catch(() => {});
        const timer = setInterval(() => {
            void apiGet('/api/health')
                .then((health) => {
                    setMarketHours(health.marketHoursIst);
                })
                .catch(() => {});
        }, 30_000);
        return () => clearInterval(timer);
    }, [authenticated]);

    const selected = useMemo(
        () => watchlist.find((item) => item.symbol === selectedSymbol) || null,
        [watchlist, selectedSymbol]
    );

    // Auto-select first symbol from watchlist if none is selected
    useEffect(() => {
        if (!selectedSymbol && watchlist.length > 0) {
            setSelectedSymbol(watchlist[0].symbol);
        }
    }, [watchlist, selectedSymbol]);

    // Subscribe to chart room and receive live updates
    const selectedExchange = selected?.exchange;
    const selectedToken = selected?.token;

    useEffect(() => {
        if (!selectedSymbol) {
            prevChartSymbolRef.current = null;
            switchingTimeframeRef.current = false;
            setCandles([]);
            setCandleNotice('');
            setLiveCandle(null);
            return undefined;
        }

        const isSameSymbol = sameSymbol(prevChartSymbolRef.current, selectedSymbol);
        prevChartSymbolRef.current = selectedSymbol;
        switchingTimeframeRef.current = isSameSymbol;

        subscribeChart(selectedSymbol, candleInterval, {
            exchange: selectedExchange,
            symboltoken: selectedToken
        });
        if (!isSameSymbol) {
            setCandles([]);
            setLiveCandle(null);
            setCandleNotice('Purani candles load ho rahi hain. Live update WebSocket se chalega.');
        } else {
            setCandleNotice('Timeframe update ho raha hai...');
        }

        let active = true;

        // Register live candle update listener
        const pendingCandle = { current: null };
        let paintFrame = 0;
        const removeListener = addCandleListener((event) => {
            if (!sameSymbol(event.symbol, selectedSymbol) || event.interval !== candleInterval) return;

            if (event.type === 'candle:update' || event.type === 'candle:final' || event.type === 'chart:update') {
                switchingTimeframeRef.current = false;
                setCandleNotice('');
                if (event.type === 'candle:final') {
                    setCandles((prev) => mergeLiveCandle(prev, event.candle, INTERVAL_SECONDS[candleInterval] || 60));
                }
                pendingCandle.current = event.candle;
                if (paintFrame) return;
                paintFrame = requestAnimationFrame(() => {
                    paintFrame = 0;
                    const next = pendingCandle.current;
                    pendingCandle.current = null;
                    if (!next) return;
                    setLiveCandle((prev) => (sameBar(prev, next) ? prev : next));
                });
            } else if (event.type === 'chart:init' || event.type === 'chart:reconciled') {
                if (!active) return;
                switchingTimeframeRef.current = false;
                if (Array.isArray(event.candles) && event.candles.length > 0) {
                    setCandles(event.candles);
                    setLiveCandle(null);
                    setCandleNotice(event.stale ? (event.message || '') : '');
                } else if (event.message) {
                    setCandleNotice(event.message);
                }
            }
        });

        return () => {
            active = false;
            if (paintFrame) cancelAnimationFrame(paintFrame);
            unsubscribeChart(selectedSymbol, candleInterval);
            removeListener();
        };
    }, [selectedSymbol, selectedExchange, selectedToken, candleInterval, subscribeChart, unsubscribeChart, addCandleListener]);

    const selectedTick = selectedSymbol ? ticks[selectedSymbol] ?? null : null;

    useEffect(() => {
        if (!selectedSymbol || switchingTimeframeRef.current) return;
        const tick = selectedTick?.tick || selectedTick;
        const ltp = Number(tick?.ltp);
        if (!Number.isFinite(ltp) || ltp <= 0) return;
        if (selectedTick?.stale) return;
        if (selectedTick?.updatedAt && Date.now() - selectedTick.updatedAt > 12_000) return;
        const bucket = bucketTime(tick.exchangeTimestamp || Date.now(), candleInterval);
        const span = INTERVAL_SECONDS[candleInterval] || 60;
        setLiveCandle((prev) => {
            if (prev && bucket > prev.time) {
                const closed = prev;
                queueMicrotask(() => {
                    setCandles((rows) => mergeLiveCandle(rows, closed, span));
                });
            }
            const next = applyTickToBar(prev, ltp, bucket);
            return sameBar(prev, next) ? prev : next;
        });
    }, [selectedTick, selectedSymbol, candleInterval]);

    const connectionBadgeClass = useMemo(() => {
        if (connectionState === 'CONNECTED') return 'badge bg-emerald-500/20 text-emerald-400 border border-emerald-500/30';
        if (connectionState === 'RECONNECTING') return 'badge bg-amber-500/20 text-amber-300 border border-amber-500/30';
        return 'badge bg-rose-500/20 text-rose-300 border border-rose-500/30';
    }, [connectionState]);

    // Handle Square Off or Quick Trade from Account/Positions table
    const handleTradeFromPosition = async (symbol, side = 'SELL', quantity = 1) => {
        setSelectedSymbol(symbol);
        try {
            await apiPost('/api/trade/order', {
                confirm: true,
                symbol,
                side,
                orderType: 'MARKET',
                productType: 'INTRADAY',
                quantity: Math.abs(quantity)
            });
            await fetchAccount();
        } catch (err) {
            setModeError(err instanceof Error ? err.message : 'Failed to square off position');
        }
        setActiveNav('terminal');
    };

    // Handle Quick Trade from Option Chain
    const handleTradeOption = (symbol) => {
        setSelectedSymbol(symbol);
        setActiveNav('terminal');
    };

    // Navigation helpers
    const navigateTo = (nextNav) => {
        if (nextNav === activeNav) return;
        setNavHistory((history) => [...history, activeNav]);
        setActiveNav(nextNav);
    };

    const navigateBack = () => {
        setNavHistory((history) => {
            const previousNav = history.at(-1);
            if (previousNav) {
                setActiveNav(previousNav);
                return history.slice(0, -1);
            }
            setActiveNav('terminal');
            return [];
        });
    };

    // Navigation history back handler
    const handleBack = () => {
        setNavHistory((prev) => {
            const newHistory = [...prev];
            newHistory.pop();
            const lastNav = newHistory[newHistory.length - 1] || 'terminal';
            setActiveNav(lastNav);
            return newHistory;
        });
    };

    if (!authResolved) {
        return null;
    }

    if (!authenticated) {
        return (
            <main className="mx-auto flex min-h-screen max-w-md items-center px-6">
                <section className="panel w-full border border-cyan-500/20 shadow-2xl">
                    <div className="flex items-center gap-2 mb-2">
                        <span className="w-3 h-3 rounded-full bg-cyan-400 animate-pulse" />
                        <h1 className="text-xl font-bold text-slate-100">Angel One Live Workstation</h1>
                    </div>
                    <p className="text-xs text-slate-400">
                        Enter your dashboard password to access live trading and real-time P&L.
                    </p>
                    <form
                        className="mt-5 space-y-3"
                        onSubmit={async (event) => {
                            event.preventDefault();
                            setError(null);
                            try {
                                const res = await apiPost('/api/dashboard/login', { password });
                                if (res?.token) {
                                    setAuthToken(res.token);
                                }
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

    const dayPnl = computeLiveDayPnl(accountSnapshot, ticks);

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

                {/* Right quick badges: Mode Toggle, P&L, Market & Stream Status */}
                <div className="flex flex-wrap items-center gap-2 sm:gap-3 text-xs">
                    {/* Mode Toggle Switch: Paper vs Real */}
                    <div className="flex items-center rounded-lg bg-slate-900 border border-slate-800 p-0.5">
                        <button
                            type="button"
                            onClick={() => handleToggleMode('PAPER')}
                            className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold rounded-md transition-all ${
                                brokerMode === 'PAPER'
                                    ? 'bg-amber-500 text-slate-950 shadow-md shadow-amber-500/20'
                                    : 'text-slate-400 hover:text-slate-200'
                            }`}
                        >
                            <span>📝 Paper</span>
                        </button>
                        <button
                            type="button"
                            onClick={() => handleToggleMode('LIVE')}
                            className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold rounded-md transition-all ${
                                brokerMode === 'LIVE'
                                    ? 'bg-emerald-500 text-slate-950 shadow-md shadow-emerald-500/20'
                                    : 'text-slate-400 hover:text-slate-200'
                            }`}
                        >
                            <span>🟢 Real</span>
                        </button>
                    </div>

                    <span
                        className={`badge border tabular-nums ${TONE_PANEL[toneOf(dayPnl)]} ${TONE_TEXT[toneOf(dayPnl)]}`}
                        title="Day P&L (live)"
                    >
                        P&amp;L {formatSignedInr(dayPnl)}
                    </span>

                    <span className={connectionBadgeClass}>{connectionState}</span>

                    <span className={`badge ${marketHours?.open ? 'bg-emerald-600/20 text-emerald-300 border border-emerald-500/30' : 'bg-slate-800 text-slate-300 border border-slate-700'}`}>
                        {marketHours?.open ? 'MARKET OPEN' : 'MARKET CLOSED'}
                    </span>
                </div>
            </header>

            {/* Mode Banner */}
            {brokerMode === 'PAPER' ? (
                <div className="rounded-xl border border-amber-500/30 bg-amber-950/40 px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-200">
                    <div className="flex items-center gap-2">
                        <span className="text-sm font-bold text-amber-400">📝 PAPER TRADING ACTIVE:</span>
                        <span className="text-amber-300/90">
                            Trading with <strong className="text-amber-300 font-mono font-bold">₹{Number(accountSnapshot?.coins ?? accountSnapshot?.startingCoins ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} virtual balance</strong>. No real money is used in this mode.
                        </span>
                    </div>
                    <div className="flex items-center gap-2">
                        <button
                            type="button"
                            onClick={() => handleToggleMode('LIVE')}
                            className="px-2.5 py-1 text-[11px] font-bold rounded bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/40 transition-colors"
                        >
                            Switch to Real Trade ⚡
                        </button>
                    </div>
                </div>
            ) : (
                <div className="rounded-xl border border-emerald-500/30 bg-emerald-950/40 px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-xs text-emerald-200">
                    <div className="flex items-center gap-2">
                        <span className="text-sm font-bold text-emerald-400">🟢 REAL TRADING MODE ACTIVE:</span>
                        <span className="text-emerald-300/90">Connected to Angel One. Live market orders executed with real money.</span>
                    </div>
                    <button
                        type="button"
                        onClick={() => handleToggleMode('PAPER')}
                        className="px-2.5 py-1 text-[11px] font-bold rounded bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/40 transition-colors"
                    >
                        Switch to Paper Trade 📝
                    </button>
                </div>
            )}

            {/* Navigation Tabs */}
            <nav className="flex flex-wrap items-center gap-2 border-b border-slate-800 pb-2">
                {activeNav !== 'terminal' && (
                    <button
                        type="button"
                        onClick={navigateBack}
                        className="px-3.5 py-1.5 text-xs font-bold rounded-lg bg-slate-800 text-slate-200 hover:bg-slate-700 border border-slate-700 transition-colors"
                        title="Go back to previous section"
                    >
                        ← Back
                    </button>
                )}
                {[
                    { id: 'terminal', label: 'Live Terminal & Trading' },
                    { id: 'options', label: 'Option Chain & Charts' },
                    { id: 'positions', label: 'Positions' },
                    { id: 'accounts', label: 'Trading Accounts' },
                    { id: 'automation', label: 'Algo Automation' },
                    { id: 'orders', label: 'Order History' },
                    { id: 'profile', label: 'Profile Settings' }
                ].map((tab) => (
                    <button
                        key={tab.id}
                        onClick={() => navigateTo(tab.id)}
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
                                brokerMode={brokerMode}
                                onOrderPlaced={() => void fetchAccount()}
                                onAutomateSymbol={(sym) => {
                                    setAutomationPreset({ key: Date.now(), mode: 'DIRECT', tradingsymbol: sym });
                                    navigateTo('automation');
                                }}
                            />
                        </div>

                        <section className="panel">
                            <CandleChart
                                candles={candles}
                                liveCandle={liveCandle}
                                interval={candleInterval}
                                onIntervalChange={setCandleInterval}
                                feedState={feedState}
                                symbol={selectedSymbol || ''}
                                notice={candleNotice}
                            />
                        </section>
                    </div>
                </div>
            )}

            {/* View 2: Option Chain & Charts */}
            {activeNav === 'options' && (
                <OptionChain
                    onTradeOption={handleTradeOption}
                    onAutomateOption={(preset) => {
                        setAutomationPreset({ key: Date.now(), mode: 'OPTION', ...preset });
                        navigateTo('automation');
                    }}
                    feedState={feedState}
                    ticks={ticks}
                    subscribeChart={subscribeChart}
                    unsubscribeChart={unsubscribeChart}
                    addCandleListener={addCandleListener}
                />
            )}

            {/* View 3: Positions */}
            {activeNav === 'positions' && (
                <AccountPanel
                    snapshot={accountSnapshot}
                    ticks={ticks}
                    brokerMode={brokerMode}
                    onTradeSymbol={handleTradeFromPosition}
                    initialSubTab="positions"
                />
            )}

            {/* View 4: Order History */}
            {activeNav === 'orders' && (
                <div className="max-w-4xl mx-auto">
                    <TradingPanel
                        selectedSymbol={selectedSymbol}
                        ticks={ticks}
                        brokerMode={brokerMode}
                        initialTab="orders"
                        onOrderPlaced={() => void fetchAccount()}
                        onAutomateSymbol={(sym) => {
                            setAutomationPreset({ key: Date.now(), mode: 'DIRECT', tradingsymbol: sym });
                            navigateTo('automation');
                        }}
                    />
                </div>
            )}

            {/* View: Trading Accounts */}
            {activeNav === 'accounts' && (
                <MultiAccountPanel selectedSymbol={selectedSymbol} />
            )}

            {/* View: Profile Settings */}
            {activeNav === 'profile' && (
                <ProfileSettings />
            )}

            {/* View: Algo Automation */}
            {activeNav === 'automation' && (
                <AlgoAutomationPanel
                    selectedSymbol={selectedSymbol || ''}
                    preset={automationPreset}
                    feedState={feedState}
                    ticks={ticks}
                    subscribeChart={subscribeChart}
                    unsubscribeChart={unsubscribeChart}
                    addCandleListener={addCandleListener}
                    onOpenRiskSettings={() => navigateTo('profile')}
                />
            )}

            {/* Confirmation Modal for Switching to Real Mode */}
            {showLiveConfirmModal && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-sm p-4">
                    <div className="panel max-w-md w-full border border-emerald-500/50 shadow-2xl p-5 space-y-4">
                        <div className="flex items-center gap-2 text-emerald-400">
                            <span className="text-xl">⚠️</span>
                            <h2 className="text-base font-bold text-slate-100">Confirm Switch to Real Trading</h2>
                        </div>
                        <p className="text-xs text-slate-300 leading-relaxed">
                            You are switching to <strong>REAL TRADING MODE</strong>. Trades placed from this point forward will be sent to <strong>Angel One SmartAPI</strong> and will execute with real money.
                        </p>
                        <div className="rounded-lg bg-slate-900 border border-slate-800 p-3 text-[11px] text-slate-400 space-y-1">
                            <div className="text-slate-300 font-semibold">Safety checks before switching:</div>
                            <div>• All open positions and pending orders in Paper mode must be cleared.</div>
                        </div>

                        {modeError && (
                            <div className="rounded-lg bg-rose-950/60 border border-rose-500/50 p-2.5 text-xs text-rose-300">
                                {modeError}
                            </div>
                        )}

                        <div className="flex justify-end gap-2 pt-2">
                            <button
                                type="button"
                                onClick={() => {
                                    setShowLiveConfirmModal(false);
                                    setModeError(null);
                                }}
                                className="px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-slate-800 text-slate-300 hover:bg-slate-700 transition-colors"
                            >
                                Cancel
                            </button>
                            <button
                                type="button"
                                onClick={confirmSwitchToLive}
                                className="px-4 py-1.5 text-xs font-bold rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 shadow-lg shadow-emerald-500/20 transition-all"
                            >
                                Yes, Switch to Real Trading
                            </button>
                        </div>
                    </div>
                </div>
            )}

            <footer className="mt-2 flex items-center justify-end border-t border-slate-800/80 pt-3 text-[11px] text-slate-500">
                <span>v7.0.0</span>
            </footer>
        </main>
    );
}

function sameSymbol(left, right) {
    return String(left || '').toUpperCase() === String(right || '').toUpperCase();
}

function sameBar(prev, next) {
    if (!prev || !next) return false;
    return prev.time === next.time
        && prev.open === next.open
        && prev.high === next.high
        && prev.low === next.low
        && prev.close === next.close
        && prev.volume === next.volume;
}

function computeLiveDayPnl(accountSnapshot, ticks) {
    const baseDayPnl = Number(accountSnapshot?.dayPnl ?? 0);
    const openPositions = Array.isArray(accountSnapshot?.positions?.data) ? accountSnapshot.positions.data : [];
    if (openPositions.length === 0) return baseDayPnl;
    let delta = 0;
    for (const pos of openPositions) {
        const sym = pos.tradingsymbol || pos.symbolname || pos.symbol;
        const packet = sym ? ticks?.[sym] : null;
        const liveLtp = Number(liveTickOf(packet)?.ltp);
        if (!Number.isFinite(liveLtp) || liveLtp <= 0) continue;
        const netQty = parseInt(pos.netqty ?? pos.quantity ?? '0', 10);
        if (!netQty) continue;
        const snapLtp = Number(pos.ltp ?? pos.lastprice ?? pos.averageprice ?? 0);
        if (!Number.isFinite(snapLtp) || snapLtp <= 0) continue;
        delta += (liveLtp - snapLtp) * netQty;
    }
    return baseDayPnl + delta;
}
