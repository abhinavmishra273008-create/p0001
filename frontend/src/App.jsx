import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiDelete, apiGet, apiPost, setAuthToken } from './lib/api';
import { ApiProvider, RECORDING_API } from './lib/apiContext';
import { useBackendSocket } from './hooks/useBackendSocket';
import { useLiveCandles } from './hooks/useLiveCandles';
import { useTradeOverlay } from './hooks/useTradeOverlay';
import { TONE_PANEL, TONE_TEXT, formatSignedInr, liveTickOf, toneOf } from './lib/priceTone';
import { sameSymbol } from './lib/symbols';
import { useKeptState } from './lib/keptState';
import { useKeptScroll } from './hooks/useKeptScroll';
import { Watchlist } from './components/Watchlist';
import { SymbolDetail } from './components/SymbolDetail';
import { AccountPanel } from './components/AccountPanel';
import { CandleChart } from './components/CandleChart';
import { TradingPanel } from './components/TradingPanel';
import { OptionChain } from './components/OptionChain';
import { MultiAccountPanel } from './components/MultiAccountPanel';
import { ProfileSettings } from './components/ProfileSettings';
import { AlgoAutomationPanel } from './components/AlgoAutomationPanel';
import { HaHoldPanel } from './components/HaHoldPanel';
import { RecordingBar } from './components/RecordingBar';
import { ReplayDashboard } from './components/ReplayDashboard';

const NAV_TABS = [
    { id: 'terminal', label: 'Live Terminal', icon: '◧' },
    { id: 'options', label: 'Option Chain', icon: '⛓' },
    { id: 'positions', label: 'Positions', icon: '▤' },
    { id: 'accounts', label: 'Accounts', icon: '◎' },
    { id: 'automation', label: 'Algo Automation', icon: '⚡' },
    { id: 'ha-hold', label: 'Algo 2 – HA Hold', icon: '◈' },
    { id: 'replay', label: 'Replay Lab', icon: '⏺' },
    { id: 'orders', label: 'Order History', icon: '☰' },
    { id: 'profile', label: 'Settings', icon: '⚙' }
];
const NAV_IDS = NAV_TABS.map((tab) => tab.id);
// With a recording only the two algos run on its prices. The other pages belong to the live market.
const RECORDING_NAV_IDS = ['automation', 'ha-hold', 'replay'];
const RECORDING_MODE_KEY = 'recordingMode';
const SELECTED_SYMBOL_KEY = 'selectedSymbol';
// The chart chosen on the Algo 2 screen, which the Replay Lab records.
const CHOSEN_CHART_KEY = 'algo2ChosenChart';
const HEALTH_POLL_MS = 30_000;
const SESSION_RETRY_MS = 1_500;

function navFromHash() {
    const id = String(window.location.hash || '').replace(/^#\/?/, '').toLowerCase();
    return NAV_IDS.includes(id) ? id : null;
}

function readStorage(key) {
    try {
        return localStorage.getItem(key);
    } catch {
        return null;
    }
}

function writeStorage(key, value) {
    try {
        localStorage.setItem(key, value);
    } catch {
        // storage unavailable (private mode); the value just is not remembered
    }
}

function readSavedNav() {
    const saved = readStorage('activeNav');
    return NAV_IDS.includes(saved) ? saved : null;
}

function readChosenChart() {
    try {
        return JSON.parse(readStorage(CHOSEN_CHART_KEY));
    } catch {
        return null;
    }
}

const errorText = (err, fallback) => (err instanceof Error ? err.message : fallback);

export default function App() {
    const [authenticated, setAuthenticated] = useState(false);
    const [authResolved, setAuthResolved] = useState(false);
    const [backendSilent, setBackendSilent] = useState(false);
    // The open page lives in the URL hash (#automation, #orders, ...) so a browser refresh
    // reopens the same page; localStorage is the fallback for a bare URL.
    const [chosenChart, setChosenChart] = useState(readChosenChart);
    useEffect(() => {
        if (chosenChart) writeStorage(CHOSEN_CHART_KEY, JSON.stringify(chosenChart));
    }, [chosenChart]);
    const [activeNav, setActiveNav] = useState(() => navFromHash() || readSavedNav() || 'terminal');
    const [selectedSymbol, setSelectedSymbol] = useKeptState('selectedSymbol', null);
    const [accountSnapshot, setAccountSnapshot] = useState(null);
    const [candleInterval, setCandleInterval] = useKeptState('candleInterval', 'ONE_MINUTE');
    const [ordersVersion, setOrdersVersion] = useState(0);
    const [marketHours, setMarketHours] = useState(null);
    // Kept, so that a refresh in Real does not say Paper until the backend has answered.
    const [brokerMode, setBrokerMode] = useKeptState('brokerMode', 'PAPER');
    const [showLiveConfirmModal, setShowLiveConfirmModal] = useState(false);
    const [modeError, setModeError] = useState(null);
    const [navHistory, setNavHistory] = useKeptState('navHistory', []);
    const [automationPreset, setAutomationPreset] = useState(null);
    const [recordingMode, setRecordingMode] = useState(() => readStorage(RECORDING_MODE_KEY) === 'on');

    const {
        connectionState,
        feedState,
        recorderState,
        watchlist,
        ticks,
        accountSnapshot: socketSnapshot,
        send,
        subscribeChart,
        unsubscribeChart,
        addCandleListener,
        recordingSession,
        recordingTicks,
        subscribeRecordingChart,
        unsubscribeRecordingChart,
        addRecordingListener
    } = useBackendSocket(authenticated);

    useEffect(() => {
        writeStorage(RECORDING_MODE_KEY, recordingMode ? 'on' : 'off');
        if (recordingMode && !RECORDING_NAV_IDS.includes(activeNav)) setActiveNav('automation');
    }, [recordingMode, activeNav]);

    // Sync account snapshot from real-time WebSocket broadcast (eliminates polling broker REST APIs)
    useEffect(() => {
        if (socketSnapshot) setAccountSnapshot(socketSnapshot);
    }, [socketSnapshot]);

    // The session cookie / token survives a browser refresh; restore it before rendering login.
    useEffect(() => {
        let active = true;
        let timer;
        const restore = () => {
            void apiGet('/api/dashboard/session')
                .then((session) => {
                    if (!active) return;
                    if (!session.authenticated) setAuthToken(null);
                    setAuthenticated(Boolean(session.authenticated));
                    setAuthResolved(true);
                })
                .catch(() => {
                    if (!active) return;
                    // No answer says nothing about the login: it stays, and the backend is asked again.
                    setBackendSilent(true);
                    timer = setTimeout(restore, SESSION_RETRY_MS);
                });
        };
        restore();
        return () => {
            active = false;
            clearTimeout(timer);
        };
    }, []);

    // Any API call that finds the session gone sends the user back to the login screen.
    useEffect(() => {
        const onUnauthorized = () => setAuthenticated(false);
        window.addEventListener('dash:unauthorized', onUnauthorized);
        return () => window.removeEventListener('dash:unauthorized', onUnauthorized);
    }, []);

    useEffect(() => {
        writeStorage('activeNav', activeNav);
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

    useKeptScroll(authenticated, activeNav);

    // Initial account snapshot fetch on login (subsequent updates stream in real-time over WebSocket)
    const fetchAccount = useCallback(async () => {
        try {
            setAccountSnapshot(await apiGet('/api/account/snapshot'));
        } catch {
            // the WebSocket snapshot keeps the panel current
        }
    }, []);

    useEffect(() => {
        if (!authenticated) return;
        void fetchAccount();
    }, [authenticated, fetchAccount]);

    // Market status and paper/real mode (a restart of the backend can change the mode)
    useEffect(() => {
        if (!authenticated) return undefined;
        const loadHealth = () => {
            void apiGet('/api/health')
                .then((health) => setMarketHours(health.marketHoursIst))
                .catch(() => {});
            void apiGet('/api/broker/mode')
                .then((res) => {
                    if (res.ok && res.mode) setBrokerMode(res.mode);
                })
                .catch(() => {});
        };
        loadHealth();
        const timer = setInterval(loadHealth, HEALTH_POLL_MS);
        return () => clearInterval(timer);
    }, [authenticated]);

    const handleLogout = async () => {
        try {
            await apiPost('/api/dashboard/logout', {});
        } catch {
            // Even if the server call fails, forget the session locally.
        }
        setAuthToken(null);
        setAccountSnapshot(null);
        setAuthenticated(false);
    };

    /** Paper or Real was chosen: the recording is closed, with its trades and its copy of the rules. */
    const leaveRecording = async () => {
        await apiPost('/api/recording/close', {});
        setRecordingMode(false);
    };

    const handleToggleMode = async (targetMode) => {
        setModeError(null);
        if (recordingMode) {
            try {
                await leaveRecording();
            } catch (err) {
                setModeError(errorText(err, 'The recording could not be closed'));
                return;
            }
            if (targetMode === brokerMode) return;
        }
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
            setModeError(errorText(err, 'Failed to switch to Paper mode'));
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
            setModeError(errorText(err, 'Failed to switch to Real Trading'));
        }
    };

    const closeLiveConfirm = useCallback(() => {
        setShowLiveConfirmModal(false);
        setModeError(null);
    }, []);

    const selected = useMemo(
        () => watchlist.find((item) => item.symbol === selectedSymbol) || null,
        [watchlist, selectedSymbol]
    );

    // Nothing selected yet: reopen the symbol the user last viewed if it is still
    // in the watchlist, otherwise the first row. No index is forced as the default.
    useEffect(() => {
        if (selectedSymbol || watchlist.length === 0) return;
        const saved = readStorage(SELECTED_SYMBOL_KEY);
        const match = saved && watchlist.find((item) => sameSymbol(item.symbol, saved));
        setSelectedSymbol(match ? match.symbol : watchlist[0].symbol);
    }, [watchlist, selectedSymbol]);

    useEffect(() => {
        if (selectedSymbol) writeStorage(SELECTED_SYMBOL_KEY, selectedSymbol);
    }, [selectedSymbol]);

    const selectedTick = selectedSymbol ? ticks[selectedSymbol] ?? null : null;

    const { candles, liveCandle, notice: candleNotice } = useLiveCandles({
        symbol: selectedSymbol,
        interval: candleInterval,
        exchange: selected?.exchange,
        token: selected?.token,
        tick: selectedTick,
        waitForPast: true,
        subscribeChart,
        unsubscribeChart,
        addCandleListener
    });

    // Fills and the open position's risk lines drawn on the live terminal chart; the order
    // ticket shares the same poll.
    const tradeOverlay = useTradeOverlay({
        symbol: selectedSymbol,
        interval: candleInterval,
        enabled: activeNav === 'terminal' || activeNav === 'orders',
        refreshKey: ordersVersion
    });

    // Handle Square Off or Quick Trade from Account/Positions table
    const handleTradeFromPosition = async (symbol, side = 'SELL', quantity = 1, productType = 'INTRADAY') => {
        setSelectedSymbol(symbol);
        try {
            await apiPost('/api/trade/order', {
                confirm: true,
                symbol,
                side,
                orderType: 'MARKET',
                productType, // the position's own: another type would open a new position
                quantity: Math.abs(quantity)
            });
            await fetchAccount();
            setOrdersVersion((v) => v + 1);
        } catch (err) {
            setModeError(errorText(err, 'Failed to square off position'));
        }
        setActiveNav('terminal');
    };

    // Handle Quick Trade from Option Chain
    const handleTradeOption = (symbol) => {
        setSelectedSymbol(symbol);
        setActiveNav('terminal');
    };

    const navigateTo = (nextNav) => {
        if (nextNav === activeNav) return;
        setNavHistory((history) => [...history, activeNav]);
        setActiveNav(nextNav);
    };

    const navigateBack = () => {
        setActiveNav(navHistory.at(-1) || 'terminal');
        setNavHistory((history) => history.slice(0, -1));
    };

    const automateSymbol = (symbol) => {
        setAutomationPreset({ key: Date.now(), mode: 'DIRECT', tradingsymbol: symbol });
        navigateTo('automation');
    };

    const handleOrderPlaced = () => {
        void fetchAccount();
        setOrdersVersion((v) => v + 1);
    };
    const openRiskSettings = () => navigateTo('automation');

    if (!authResolved) {
        return <SplashScreen backendSilent={backendSilent} />;
    }

    if (!authenticated) {
        return <LoginScreen onAuthenticated={() => setAuthenticated(true)} />;
    }

    // What the two algo tabs get instead of the live feed while a recording is open.
    const recordingFeed = {
        feedState: { state: recordingSession?.playing ? 'RECORDING' : 'RECORDING_PAUSED', lastTickTime: recordingSession?.now },
        ticks: recordingTicks,
        subscribeChart: subscribeRecordingChart,
        unsubscribeChart: unsubscribeRecordingChart,
        addCandleListener: addRecordingListener
    };

    const dayPnl = computeLiveDayPnl(accountSnapshot, ticks);
    const dayTone = toneOf(dayPnl);

    return (
        <div className="min-h-screen">
            {/* Sticky app bar: brand, status, mode and navigation */}
            <header className="sticky top-0 z-40 border-b border-slate-800/70 bg-slate-950/80 backdrop-blur-xl">
                <div className="mx-auto max-w-7xl px-4 sm:px-6">
                    <div className="flex flex-wrap items-center justify-between gap-3 py-3">
                        <div className="flex items-center gap-3">
                            <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-cyan-400/30 bg-gradient-to-br from-cyan-400/25 to-emerald-400/10 text-sm font-black text-cyan-300 shadow-lg shadow-cyan-500/10">
                                AO
                            </div>
                            <div className="leading-tight">
                                <h1 className="text-base font-bold tracking-tight text-slate-50">Angel One Trading Station</h1>
                                <p className="text-[11px] text-slate-500">SmartAPI WS 2.0 live feed · Real market order routing</p>
                            </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2 text-xs">
                            <div className="segmented" role="group" aria-label="Trading mode">
                                <button
                                    type="button"
                                    onClick={() => handleToggleMode('PAPER')}
                                    aria-pressed={!recordingMode && brokerMode === 'PAPER'}
                                    className={`segmented-item ${!recordingMode && brokerMode === 'PAPER' ? 'bg-amber-400 text-slate-950 shadow-md shadow-amber-500/20 hover:text-slate-950' : ''}`}
                                >
                                    📝 Paper
                                </button>
                                <button
                                    type="button"
                                    onClick={() => handleToggleMode('LIVE')}
                                    aria-pressed={!recordingMode && brokerMode === 'LIVE'}
                                    className={`segmented-item ${!recordingMode && brokerMode === 'LIVE' ? 'bg-emerald-400 text-slate-950 shadow-md shadow-emerald-500/20 hover:text-slate-950' : ''}`}
                                >
                                    🟢 Real
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setRecordingMode(true)}
                                    aria-pressed={recordingMode}
                                    className={`segmented-item ${recordingMode ? 'bg-cyan-400 text-slate-950 shadow-md shadow-cyan-500/20 hover:text-slate-950' : ''}`}
                                    title="Run Algo 1 and Algo 2 on a recording"
                                >
                                    ⏺ Recording
                                </button>
                            </div>

                            <span className={`badge border tabular-nums ${TONE_PANEL[dayTone]} ${TONE_TEXT[dayTone]}`} title="Day P&L (live)">
                                <span className="font-medium text-slate-400">{recordingMode ? `${brokerMode === 'LIVE' ? 'Real' : 'Paper'} ` : ''}P&amp;L</span>
                                {formatSignedInr(dayPnl)}
                            </span>

                            <StatusBadge
                                ok={connectionState === 'CONNECTED'}
                                warn={connectionState === 'RECONNECTING'}
                                label={connectionState}
                                title="Backend stream connection"
                            />
                            <button
                                type="button"
                                onClick={() => navigateTo('replay')}
                                className={`badge border text-[11px] font-semibold transition ${
                                    recorderState?.displayStatus === 'Recording'
                                        ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                                        : recorderState?.displayStatus === 'Reconnecting'
                                            ? 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                                            : 'border-slate-700 bg-slate-900/70 text-slate-400 hover:text-slate-200'
                                }`}
                                title={`Backend Recorder: ${recorderState?.displayStatus || 'Stopped'}${recorderState?.lastSavedAt ? ` · Last saved ${new Date(recorderState.lastSavedAt).toLocaleTimeString('en-IN', { hour12: false, timeZone: 'Asia/Kolkata' })} IST` : ''} — Click to open Replay Lab`}
                            >
                                <span className={`inline-block h-1.5 w-1.5 rounded-full ${
                                    recorderState?.displayStatus === 'Recording' ? 'bg-emerald-400 animate-pulse'
                                        : recorderState?.displayStatus === 'Reconnecting' ? 'bg-amber-400 animate-pulse'
                                            : 'bg-slate-500'
                                }`} />
                                <span>REC: {recorderState?.displayStatus || 'Stopped'}</span>
                                {recorderState?.lastSavedAt && (
                                    <span className="font-mono text-[10px] opacity-80">
                                        {new Date(recorderState.lastSavedAt).toLocaleTimeString('en-IN', { hour12: false, timeZone: 'Asia/Kolkata' })}
                                    </span>
                                )}
                            </button>
                            <StatusBadge
                                ok={Boolean(marketHours?.open)}
                                label={marketHours?.open ? 'MARKET OPEN' : 'MARKET CLOSED'}
                                muted={!marketHours?.open}
                            />

                            <button
                                type="button"
                                onClick={handleLogout}
                                className="rounded-lg border border-slate-700 px-3 py-1.5 font-semibold text-slate-300 transition hover:border-rose-400/60 hover:bg-rose-500/10 hover:text-rose-300"
                                title="Sign out of the dashboard"
                            >
                                ⎋ Logout
                            </button>
                        </div>
                    </div>

                    <nav className="scroll-x -mb-px flex items-center gap-1 pb-2" aria-label="Sections">
                        {activeNav !== 'terminal' && (
                            <button type="button" onClick={navigateBack} className="nav-tab mr-1 border border-slate-800" title="Go back to previous section">
                                ← Back
                            </button>
                        )}
                        {NAV_TABS.map((tab) => (
                            <button
                                key={tab.id}
                                type="button"
                                onClick={() => navigateTo(tab.id)}
                                disabled={recordingMode && !RECORDING_NAV_IDS.includes(tab.id)}
                                title={recordingMode && !RECORDING_NAV_IDS.includes(tab.id) ? 'Not used with a recording. Choose Paper or Real to open it.' : undefined}
                                aria-current={activeNav === tab.id ? 'page' : undefined}
                                className={`nav-tab disabled:cursor-not-allowed disabled:opacity-40 ${activeNav === tab.id ? 'nav-tab-active' : ''}`}
                            >
                                <span aria-hidden="true" className="text-sm leading-none opacity-80">{tab.icon}</span>
                                {tab.label}
                            </button>
                        ))}
                    </nav>
                </div>
            </header>

            <main className="mx-auto max-w-7xl space-y-4 px-4 py-4 sm:px-6">
                {recordingMode ? (
                    <RecordingBar session={recordingSession} brokerMode={brokerMode} />
                ) : (
                    <ModeBanner
                        brokerMode={brokerMode}
                        balance={accountSnapshot?.coins ?? accountSnapshot?.startingCoins ?? 0}
                        onSwitch={handleToggleMode}
                    />
                )}

                {modeError && !showLiveConfirmModal && (
                    <div role="alert" className="flex items-center justify-between gap-3 rounded-xl border border-rose-500/40 bg-rose-950/40 px-4 py-2 text-xs text-rose-200">
                        <span>{modeError}</span>
                        <button type="button" onClick={() => setModeError(null)} className="btn-ghost px-2 py-0.5" aria-label="Dismiss error">✕</button>
                    </div>
                )}

                <div key={activeNav} className="view-enter">
                    {activeNav === 'terminal' && (
                        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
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
                                        if (selectedSymbol === symbol) setSelectedSymbol(null);
                                    }}
                                />
                            </div>

                            <div className="space-y-4 lg:col-span-8">
                                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                                    <SymbolDetail symbol={selectedSymbol} tick={selectedTick} />
                                    <TradingPanel
                                        selectedSymbol={selectedSymbol}
                                        ticks={ticks}
                                        brokerMode={brokerMode}
                                        orders={tradeOverlay.orders}
                                        riskStatus={tradeOverlay.risk}
                                        onOrderPlaced={handleOrderPlaced}
                                        onSymbolChange={setSelectedSymbol}
                                        onOpenRiskSettings={openRiskSettings}
                                        onAutomateSymbol={automateSymbol}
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
                                        markers={tradeOverlay.markers}
                                        priceLines={tradeOverlay.priceLines}
                                    />
                                </section>
                            </div>
                        </div>
                    )}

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

                    {activeNav === 'positions' && (
                        <AccountPanel
                            snapshot={accountSnapshot}
                            ticks={ticks}
                            brokerMode={brokerMode}
                            onTradeSymbol={handleTradeFromPosition}
                            initialSubTab="positions"
                        />
                    )}

                    {activeNav === 'orders' && (
                        <div className="mx-auto max-w-4xl">
                            <TradingPanel
                                selectedSymbol={selectedSymbol}
                                ticks={ticks}
                                brokerMode={brokerMode}
                                initialTab="orders"
                                orders={tradeOverlay.orders}
                                riskStatus={tradeOverlay.risk}
                                onOrderPlaced={handleOrderPlaced}
                                onSymbolChange={setSelectedSymbol}
                                onOpenRiskSettings={openRiskSettings}
                                onAutomateSymbol={automateSymbol}
                            />
                        </div>
                    )}

                    {activeNav === 'accounts' && <MultiAccountPanel selectedSymbol={selectedSymbol} />}

                    {activeNav === 'profile' && <ProfileSettings onBalanceSaved={fetchAccount} />}

                    {recordingMode && ['automation', 'ha-hold'].includes(activeNav) && (recordingSession ? (
                        <ApiProvider key={recordingSession.id} value={RECORDING_API}>
                            {activeNav === 'automation' ? <AlgoAutomationPanel {...recordingFeed} recordedContracts={recordingSession.contracts} /> : <HaHoldPanel {...recordingFeed} />}
                        </ApiProvider>
                    ) : (
                        <p className="panel text-center text-xs text-slate-400">Choose a recording above and press Open.</p>
                    ))}

                    {!recordingMode && activeNav === 'automation' && (
                        <AlgoAutomationPanel
                            selectedSymbol={selectedSymbol || ''}
                            preset={automationPreset}
                            feedState={feedState}
                            ticks={ticks}
                            subscribeChart={subscribeChart}
                            unsubscribeChart={unsubscribeChart}
                            addCandleListener={addCandleListener}
                        />
                    )}

                    {!recordingMode && activeNav === 'ha-hold' && (
                        <HaHoldPanel
                            feedState={feedState}
                            ticks={ticks}
                            subscribeChart={subscribeChart}
                            unsubscribeChart={unsubscribeChart}
                            addCandleListener={addCandleListener}
                            chosenChart={chosenChart}
                            onChartChosen={setChosenChart}
                        />
                    )}

                    {activeNav === 'replay' && (
                        <ReplayDashboard recorderState={recorderState} chosenChart={chosenChart} />
                    )}
                </div>

                <footer className="flex items-center justify-between border-t border-slate-800/70 pt-3 text-[11px] text-slate-600">
                    <span>{recordingMode ? 'Recording · pretend orders' : brokerMode === 'PAPER' ? 'Paper trading · virtual funds' : 'Real trading · Angel One'}</span>
                    <span>v10.0.0</span>
                </footer>
            </main>

            {showLiveConfirmModal && (
                <LiveConfirmModal error={modeError} onCancel={closeLiveConfirm} onConfirm={confirmSwitchToLive} />
            )}
        </div>
    );
}

function StatusBadge({ ok, warn = false, muted = false, label, title }) {
    const tone = ok
        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
        : warn
            ? 'border-amber-500/30 bg-amber-500/10 text-amber-300'
            : muted
                ? 'border-slate-700 bg-slate-800/60 text-slate-400'
                : 'border-rose-500/30 bg-rose-500/10 text-rose-300';
    const dot = ok ? 'bg-emerald-400 animate-pulse' : warn ? 'bg-amber-400 animate-pulse' : muted ? 'bg-slate-500' : 'bg-rose-400';
    return (
        <span className={`badge border ${tone}`} title={title}>
            <span className={`status-dot ${dot}`} aria-hidden="true" />
            {label}
        </span>
    );
}

function ModeBanner({ brokerMode, balance, onSwitch }) {
    if (brokerMode === 'PAPER') {
        return (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/25 bg-gradient-to-r from-amber-500/10 to-transparent px-4 py-2.5 text-xs text-amber-200">
                <p>
                    <span className="font-bold text-amber-300">📝 Paper trading active</span>
                    <span className="mx-2 text-amber-500/50">·</span>
                    Trading with{' '}
                    <strong className="font-mono text-amber-200">
                        ₹{Number(balance).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </strong>{' '}
                    virtual balance. No real money is used.
                </p>
                <button
                    type="button"
                    onClick={() => onSwitch('LIVE')}
                    className="btn border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 text-[11px] text-amber-200 hover:bg-amber-500/25"
                >
                    Switch to Real Trade ⚡
                </button>
            </div>
        );
    }
    return (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/25 bg-gradient-to-r from-emerald-500/10 to-transparent px-4 py-2.5 text-xs text-emerald-200">
            <p>
                <span className="font-bold text-emerald-300">🟢 Real trading active</span>
                <span className="mx-2 text-emerald-500/50">·</span>
                Connected to Angel One. Market orders execute with real money.
            </p>
            <button
                type="button"
                onClick={() => onSwitch('PAPER')}
                className="btn border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11px] text-emerald-200 hover:bg-emerald-500/25"
            >
                Switch to Paper Trade 📝
            </button>
        </div>
    );
}

function LiveConfirmModal({ error, onCancel, onConfirm }) {
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        const onKey = (event) => {
            if (event.key === 'Escape') onCancel();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [onCancel]);

    const confirm = async () => {
        setBusy(true);
        try {
            await onConfirm();
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onCancel()}>
            <div className="modal-card border-emerald-500/40" role="dialog" aria-modal="true" aria-labelledby="live-confirm-title">
                <div className="flex items-center gap-2.5">
                    <span className="flex h-9 w-9 items-center justify-center rounded-full bg-amber-500/15 text-lg">⚠️</span>
                    <h2 id="live-confirm-title" className="text-base font-bold text-slate-50">Confirm switch to real trading</h2>
                </div>
                <p className="text-xs leading-relaxed text-slate-300">
                    You are switching to <strong className="text-slate-100">REAL TRADING MODE</strong>. Trades placed from this point
                    forward are sent to <strong className="text-slate-100">Angel One SmartAPI</strong> and execute with real money.
                </p>
                <div className="space-y-1 rounded-lg border border-slate-800 bg-slate-950/70 p-3 text-[11px] text-slate-400">
                    <div className="font-semibold text-slate-300">Before switching</div>
                    <div>• All open positions and pending orders in Paper mode must be cleared.</div>
                </div>

                {error && (
                    <div role="alert" className="rounded-lg border border-rose-500/50 bg-rose-950/60 p-2.5 text-xs text-rose-300">
                        {error}
                    </div>
                )}

                <div className="flex justify-end gap-2 pt-1">
                    <button type="button" onClick={onCancel} className="btn-secondary">Cancel</button>
                    <button
                        type="button"
                        onClick={confirm}
                        disabled={busy}
                        className="btn bg-emerald-400 text-slate-950 shadow-lg shadow-emerald-500/20 hover:bg-emerald-300"
                    >
                        {busy ? 'Switching…' : 'Yes, switch to real trading'}
                    </button>
                </div>
            </div>
        </div>
    );
}

function LoginScreen({ onAuthenticated }) {
    const [password, setPassword] = useState('');
    const [error, setError] = useState(null);
    const [submitting, setSubmitting] = useState(false);

    const submit = async (event) => {
        event.preventDefault();
        if (submitting) return;
        setError(null);
        setSubmitting(true);
        try {
            const res = await apiPost('/api/dashboard/login', { password });
            if (res?.token) setAuthToken(res.token);
            onAuthenticated();
        } catch (err) {
            setError(errorText(err, 'Login failed'));
            setSubmitting(false);
        }
    };

    return (
        <main className="mx-auto flex min-h-screen max-w-md items-center px-6">
            <section className="panel w-full border-cyan-500/20 p-6 shadow-2xl">
                <div className="mb-5 flex items-center gap-3">
                    <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-cyan-400/30 bg-gradient-to-br from-cyan-400/25 to-emerald-400/10 font-black text-cyan-300">
                        AO
                    </div>
                    <div>
                        <h1 className="text-lg font-bold tracking-tight text-slate-50">Angel One Live Workstation</h1>
                        <p className="text-xs text-slate-400">Live trading and real-time P&amp;L</p>
                    </div>
                </div>
                <form className="space-y-3" onSubmit={submit}>
                    <label className="block space-y-1.5">
                        <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Dashboard password</span>
                        <input
                            className="field"
                            type="password"
                            autoComplete="current-password"
                            autoFocus
                            value={password}
                            onChange={(e) => setPassword(e.target.value)}
                            placeholder="Enter password"
                            aria-invalid={Boolean(error)}
                        />
                    </label>
                    {error && <p role="alert" className="text-xs font-semibold text-rose-400">{error}</p>}
                    <button type="submit" disabled={submitting || !password} className="btn-primary w-full py-2.5">
                        {submitting ? 'Unlocking…' : 'Unlock Terminal'}
                    </button>
                </form>
            </section>
        </main>
    );
}

function SplashScreen({ backendSilent }) {
    return (
        <div className="flex min-h-screen items-center justify-center" role="status" aria-label="Loading">
            <div className="flex items-center gap-3 text-sm text-slate-400">
                <span className="h-4 w-4 animate-spin rounded-full border-2 border-cyan-400/30 border-t-cyan-400" />
                {backendSilent ? 'The backend does not answer. Trying again…' : 'Restoring session…'}
            </div>
        </div>
    );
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
