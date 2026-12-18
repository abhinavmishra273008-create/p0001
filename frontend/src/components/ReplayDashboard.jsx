import { useEffect, useMemo, useRef, useState } from 'react';
import { apiDelete, apiGet, apiPost } from '../lib/api';
import { CandleChart } from './CandleChart';
import { INTERVAL_SECONDS, applyTickToBar, bucketTime, mergeLiveCandle, sanitizeCandles } from '../lib/indicators';
import { evaluateHaHoldTimeline, simulateHaHoldOnBars, simulateRuleOnBars } from '../lib/replaySimulator';

const NO_INDICATORS_OVERRIDE = {
    enabled: {
        sma: false,
        ema: false,
        bb: false,
        vwap: false,
        supertrend: false,
        hma: false,
        tema: false,
        psar: false,
        ichimoku: false,
        volume: false,
        rsi: false,
        macd: false,
        stoch: false,
        atr: false,
        obv: false,
        stochRsi: false
    }
};

const SPEEDS = [
    { label: '1x', ms: 1000 },
    { label: '2x', ms: 500 },
    { label: '5x', ms: 200 },
    { label: '10x', ms: 100 },
    { label: '50x', ms: 20 }
];

const sameSym = (a, b) => String(a || '').toUpperCase() === String(b || '').toUpperCase();
const formatIst = (sec) => {
    if (!Number.isFinite(Number(sec))) return '—';
    return new Date(Number(sec) * 1000).toLocaleTimeString('en-IN', { hour12: false, timeZone: 'Asia/Kolkata' });
};
const formatSize = (bytes) => {
    const n = Number(bytes || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
};

export function ReplayDashboard({
    selectedSymbol = '',
    ticks = {},
    subscribeChart,
    unsubscribeChart,
    addCandleListener
}) {
    const [recStatus, setRecStatus] = useState({ recording: false, buffered: 0, errors: 0, files: [] });
    const [busy, setBusy] = useState(false);
    const [msg, setMsg] = useState('');
    const [err, setErr] = useState('');

    // Live capture buffer for 1-click snapshot recording of any live symbol
    const [captureSymbol, setCaptureSymbol] = useState(selectedSymbol || 'NIFTY');
    const [liveCaptured, setLiveCaptured] = useState([]);
    const [liveBar, setLiveBar] = useState(null);

    // Loaded recording for replay
    const [loaded, setLoaded] = useState(null); // { type, name, symbol, candles: [] }
    const [cursor, setCursor] = useState(0);
    const [playing, setPlaying] = useState(false);
    const [speedIdx, setSpeedIdx] = useState(2); // 5x default
    const [originalChartType, setOriginalChartType] = useState('candle');

    // Saved Algo 1 & Algo 2 rules fetched from backend
    const [algo1Rules, setAlgo1Rules] = useState([]);
    const [algo2Rules, setAlgo2Rules] = useState([]);
    const [applyAlgo1, setApplyAlgo1] = useState(true);
    const [applyAlgo2, setApplyAlgo2] = useState(true);
    const [selectedAlgo1Id, setSelectedAlgo1Id] = useState('custom');
    const [selectedAlgo2Id, setSelectedAlgo2Id] = useState('default');
    const [algo2Qty, setAlgo2Qty] = useState(75);
    const [algo2TargetPts, setAlgo2TargetPts] = useState(10);
    const [algo2UniversalProfit, setAlgo2UniversalProfit] = useState(2000);
    const [showAlgo2Markers, setShowAlgo2Markers] = useState(true);

    // Rule tester tab & settings
    const [ruleTab, setRuleTab] = useState('haHold'); // 'haHold' | 'algo1'
    const [ruleCfg, setRuleCfg] = useState({
        chartType: 'candle',
        quantity: 75,
        stopLossPts: 10,
        targetPts: 0,
        exitOnRed: true,
        showMarkersOnOriginal: true
    });

    const playTimerRef = useRef(null);

    useEffect(() => {
        if (selectedSymbol) setCaptureSymbol(selectedSymbol);
    }, [selectedSymbol]);

    const refreshStatus = async () => {
        try {
            const [recRes, a1Res, a2Res] = await Promise.all([
                apiGet('/api/recorder/status').catch(() => null),
                apiGet('/api/algo/status').catch(() => null),
                apiGet('/api/ha-hold/status').catch(() => null)
            ]);
            if (recRes?.ok) setRecStatus(recRes);
            if (Array.isArray(a1Res?.rules)) setAlgo1Rules(a1Res.rules);
            if (Array.isArray(a2Res?.rules)) setAlgo2Rules(a2Res.rules);
        } catch {
            // keep last status
        }
    };

    const pickAlgo1Rule = (id) => {
        setSelectedAlgo1Id(id);
        const found = algo1Rules.find((r) => r.id === id);
        if (!found) return;
        setRuleCfg((prev) => ({
            ...prev,
            chartType: found.chartType === 'heikin' ? 'heikin' : 'candle',
            quantity: Math.max(1, (Number(found.lots) || 1) * 75),
            exitOnRed: true
        }));
    };

    const pickAlgo2Rule = (id) => {
        setSelectedAlgo2Id(id);
        const found = algo2Rules.find((r) => r.id === id);
        if (!found) return;
        setAlgo2Qty(Math.max(1, (Number(found.lots) || 1) * 75));
        if (found.haHold?.targetPts != null) setAlgo2TargetPts(Math.max(0, Number(found.haHold.targetPts) || 0));
        if (found.haHold?.universalProfit != null) setAlgo2UniversalProfit(Math.max(0, Number(found.haHold.universalProfit) || 0));
    };

    useEffect(() => {
        void refreshStatus();
        const timer = setInterval(() => void refreshStatus(), 5000);
        return () => clearInterval(timer);
    }, []);

    // Keep live candles of captureSymbol ready so "Snapshot Live Chart" works in 1 click
    useEffect(() => {
        const sym = String(captureSymbol || '').trim().toUpperCase();
        if (!sym || !subscribeChart || !addCandleListener) return undefined;
        subscribeChart(sym, 'ONE_MINUTE');
        setLiveCaptured([]);
        setLiveBar(null);
        const off = addCandleListener((event) => {
            if (!sameSym(event.symbol, sym) || event.interval !== 'ONE_MINUTE') return;
            if (event.type === 'chart:init' || event.type === 'chart:reconciled') {
                if (Array.isArray(event.candles)) {
                    setLiveCaptured(sanitizeCandles(event.candles));
                    setLiveBar(null);
                }
            } else if (event.type === 'candle:final' && event.candle) {
                setLiveCaptured((prev) => mergeLiveCandle(prev, event.candle, INTERVAL_SECONDS.ONE_MINUTE));
                setLiveBar(event.candle);
            } else if ((event.type === 'candle:update' || event.type === 'chart:update') && event.candle) {
                setLiveBar(event.candle);
            }
        });
        return () => {
            unsubscribeChart?.(sym, 'ONE_MINUTE');
            off();
        };
    }, [captureSymbol, subscribeChart, unsubscribeChart, addCandleListener]);

    const liveTick = captureSymbol ? ticks?.[captureSymbol] ?? null : null;
    useEffect(() => {
        if (!captureSymbol) return;
        const raw = liveTick?.tick || liveTick;
        const ltp = Number(raw?.ltp || 0);
        if (!(ltp > 0) || liveTick?.stale) return;
        const bucket = bucketTime(raw.exchangeTimestamp || Date.now(), 'ONE_MINUTE');
        setLiveBar((prev) => {
            if (prev && bucket > prev.time) {
                const closed = prev;
                queueMicrotask(() => setLiveCaptured((rows) => mergeLiveCandle(rows, closed, INTERVAL_SECONDS.ONE_MINUTE)));
            }
            return applyTickToBar(prev, ltp, bucket);
        });
    }, [liveTick, captureSymbol]);

    const mergedLiveCapture = useMemo(
        () => mergeLiveCandle(liveCaptured, liveBar, INTERVAL_SECONDS.ONE_MINUTE),
        [liveCaptured, liveBar]
    );

    const toggleLiveRecorder = async () => {
        setBusy(true);
        setErr('');
        setMsg('');
        try {
            const res = await apiPost('/api/recorder/toggle', { enabled: !recStatus.recording });
            setRecStatus((prev) => ({ ...prev, recording: Boolean(res?.recording) }));
            setMsg(res?.recording ? 'Live tick recording STARTED (saving to .data/ticks/).' : 'Live tick recording STOPPED & flushed to disk.');
            await refreshStatus();
        } catch (e) {
            setErr(e instanceof Error ? e.message : 'Failed to toggle live recorder');
        } finally {
            setBusy(false);
        }
    };

    const snapshotLiveChart = async () => {
        const sym = String(captureSymbol || '').trim().toUpperCase();
        if (!sym) {
            setErr('Enter a symbol to snapshot.');
            return;
        }
        if (mergedLiveCapture.length === 0) {
            setErr(`No live candles loaded yet for ${sym}. Wait a second for candles to arrive.`);
            return;
        }
        setBusy(true);
        setErr('');
        setMsg('');
        try {
            const res = await apiPost('/api/recorder/snapshot', {
                symbol: sym,
                interval: 'ONE_MINUTE',
                candles: mergedLiveCapture
            });
            setMsg(`Saved ${mergedLiveCapture.length} candles for ${sym} (${res?.file?.name}).`);
            await refreshStatus();
            if (res?.file?.name) {
                await loadRecording('recordings', res.file.name);
            }
        } catch (e) {
            setErr(e instanceof Error ? e.message : 'Failed to save snapshot');
        } finally {
            setBusy(false);
        }
    };

    const loadRecording = async (type, name) => {
        setBusy(true);
        setPlaying(false);
        setErr('');
        setMsg('');
        try {
            const res = await apiGet(`/api/recorder/file/${encodeURIComponent(type)}/${encodeURIComponent(name)}`);
            const clean = sanitizeCandles(res?.candles || []);
            if (clean.length === 0) {
                throw new Error('Recording contains no valid candles.');
            }
            setLoaded({
                type,
                name,
                symbol: res.symbol || name,
                candles: clean,
                ticksCount: res.ticksCount || null
            });
            setCursor(Math.min(clean.length, Math.max(1, Math.min(20, clean.length))));
            setMsg(`Loaded ${res.symbol} (${clean.length} 1m candles) — ready to replay.`);
        } catch (e) {
            setErr(e instanceof Error ? e.message : 'Failed to load recording');
        } finally {
            setBusy(false);
        }
    };

    const deleteRecording = async (type, name) => {
        setBusy(true);
        setErr('');
        try {
            await apiDelete(`/api/recorder/file/${encodeURIComponent(type)}/${encodeURIComponent(name)}`);
            if (loaded?.name === name && loaded?.type === type) {
                setLoaded(null);
                setCursor(0);
                setPlaying(false);
            }
            await refreshStatus();
        } catch (e) {
            setErr(e instanceof Error ? e.message : 'Failed to delete recording');
        } finally {
            setBusy(false);
        }
    };

    // Playback timer
    useEffect(() => {
        if (!playing || !loaded?.candles?.length) return undefined;
        const delay = SPEEDS[speedIdx]?.ms || 200;
        playTimerRef.current = setInterval(() => {
            setCursor((curr) => {
                if (curr >= loaded.candles.length) {
                    setPlaying(false);
                    return loaded.candles.length;
                }
                return curr + 1;
            });
        }, delay);
        return () => clearInterval(playTimerRef.current);
    }, [playing, speedIdx, loaded]);

    const visibleBars = useMemo(() => {
        if (!loaded?.candles?.length || cursor <= 0) return [];
        return loaded.candles.slice(0, cursor);
    }, [loaded, cursor]);

    const currentBar = visibleBars.length > 0 ? visibleBars[visibleBars.length - 1] : null;

    const haHoldEval = useMemo(
        () => (applyAlgo2
            ? simulateHaHoldOnBars(visibleBars, {
                quantity: algo2Qty,
                targetPts: algo2TargetPts,
                universalProfit: algo2UniversalProfit
            })
            : {
                ...evaluateHaHoldTimeline([]),
                targetLevel: null,
                universalHit: false,
                trades: [],
                openPosition: null,
                markers: [],
                stats: { totalTrades: 0, wins: 0, losses: 0, winRate: 0, netPnl: 0, maxDrawdown: 0 }
            }),
        [visibleBars, applyAlgo2, algo2Qty, algo2TargetPts, algo2UniversalProfit]
    );

    const haHoldPriceLines = useMemo(() => {
        if (!applyAlgo2) return [];
        const lines = [];
        if (haHoldEval.state === 'GREEN' && Number(haHoldEval.entryLevel) > 0) {
            lines.push({
                price: Number(haHoldEval.entryLevel),
                color: '#f59e0b',
                lineWidth: 2,
                lineStyle: 'dashed',
                title: `Initial Stop ₹${Number(haHoldEval.entryLevel).toFixed(2)}`
            });
        }
        if (haHoldEval.state === 'GREEN' && Number(haHoldEval.targetLevel) > 0) {
            lines.push({
                price: Number(haHoldEval.targetLevel),
                color: '#10b981',
                lineWidth: 2,
                lineStyle: 'dashed',
                title: `Profit Target ₹${Number(haHoldEval.targetLevel).toFixed(2)}`
            });
        }
        return lines;
    }, [applyAlgo2, haHoldEval.state, haHoldEval.entryLevel, haHoldEval.targetLevel]);

    const algo1Sim = useMemo(
        () => (applyAlgo1 ? simulateRuleOnBars(visibleBars, ruleCfg) : { trades: [], openPosition: null, markers: [], stats: { totalTrades: 0, wins: 0, losses: 0, winRate: 0, netPnl: 0, maxDrawdown: 0 } }),
        [visibleBars, applyAlgo1, ruleCfg]
    );

    return (
        <section className="panel space-y-4">
            {/* Header & Recorder Controls */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
                <div>
                    <h2 className="text-sm font-bold text-slate-100">Chart Recorder &amp; Replay Lab</h2>
                    <p className="text-[11px] text-slate-400">
                        Record live market charts and replay them bar-by-bar to test Algo 2 (HA Hold) and Algo 1 rules safely in paper mode.
                    </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        disabled={busy}
                        onClick={() => void toggleLiveRecorder()}
                        className={`rounded-lg px-3 py-2 text-xs font-bold disabled:opacity-50 ${
                            recStatus.recording
                                ? 'bg-rose-500 text-slate-950 animate-pulse'
                                : 'border border-rose-500/40 bg-rose-500/15 text-rose-300 hover:bg-rose-500/25'
                        }`}
                    >
                        {recStatus.recording ? '● Recording Live Ticks (Click to Stop)' : '⏺ Start Live Tick Recording'}
                    </button>
                </div>
            </div>

            {err && <p className="rounded-lg border border-rose-500/30 bg-rose-950/30 px-3 py-2 text-xs text-rose-300">{err}</p>}
            {msg && <p className="rounded-lg border border-emerald-500/30 bg-emerald-950/30 px-3 py-2 text-xs text-emerald-300">{msg}</p>}

            {/* Live Chart Snapshot + Saved Recordings List */}
            <div className="grid gap-3 lg:grid-cols-3 text-xs">
                <div className="space-y-2 rounded-lg border border-cyan-500/25 bg-slate-950/60 p-3">
                    <div className="font-bold text-cyan-300">1-Click Snapshot Live Chart</div>
                    <p className="text-[11px] text-slate-400">
                        Captures all loaded 1-min candles for any live symbol so you can immediately replay and test rules.
                    </p>
                    <div className="flex gap-2">
                        <input
                            value={captureSymbol}
                            onChange={(e) => setCaptureSymbol(e.target.value.toUpperCase())}
                            placeholder="e.g. NIFTY26DEC24500CE"
                            className="flex-1 rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs text-slate-100"
                        />
                        <button
                            type="button"
                            disabled={busy || mergedLiveCapture.length === 0}
                            onClick={() => void snapshotLiveChart()}
                            className="rounded bg-cyan-500 hover:bg-cyan-400 px-3 py-1.5 text-xs font-bold text-slate-950 disabled:opacity-50"
                        >
                            Save Snapshot
                        </button>
                    </div>
                    <div className="text-[10px] text-slate-400">
                        Live buffer for <strong className="text-slate-200">{captureSymbol || '—'}</strong>: {mergedLiveCapture.length} candles ready
                    </div>
                </div>

                <div className="lg:col-span-2 space-y-2 rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                    <div className="flex items-center justify-between">
                        <span className="font-bold text-slate-200">Saved Recordings ({recStatus.files?.length || 0})</span>
                        <button
                            type="button"
                            onClick={() => void refreshStatus()}
                            className="rounded bg-slate-800 hover:bg-slate-700 px-2 py-0.5 text-[10px] text-slate-300"
                        >
                            Refresh
                        </button>
                    </div>
                    {!recStatus.files?.length ? (
                        <p className="py-4 text-center text-[11px] text-slate-500">
                            No recordings yet. Click <strong>Start Live Tick Recording</strong> or <strong>Save Snapshot</strong> above to record a chart.
                        </p>
                    ) : (
                        <div className="max-h-40 overflow-y-auto divide-y divide-slate-800/70 rounded border border-slate-800/80">
                            {recStatus.files.map((f) => {
                                const active = loaded?.name === f.name && loaded?.type === f.type;
                                return (
                                    <div key={`${f.type}-${f.name}`} className={`flex items-center justify-between gap-2 px-2.5 py-1.5 ${active ? 'bg-cyan-950/30' : ''}`}>
                                        <div className="min-w-0 flex-1">
                                            <div className="truncate font-mono text-[11px] font-semibold text-slate-100">{f.name}</div>
                                            <div className="text-[10px] text-slate-400">
                                                {f.type === 'ticks' ? 'Live Ticks (.jsonl)' : 'Chart Snapshot (.json)'} · {formatSize(f.sizeBytes)}
                                            </div>
                                        </div>
                                        <div className="flex items-center gap-1.5">
                                            <button
                                                type="button"
                                                disabled={busy}
                                                onClick={() => void loadRecording(f.type, f.name)}
                                                className={`rounded px-2.5 py-1 text-[10px] font-bold ${active ? 'bg-emerald-500 text-slate-950' : 'bg-cyan-500/20 text-cyan-300 hover:bg-cyan-500/30'}`}
                                            >
                                                {active ? 'Loaded' : 'Load & Replay'}
                                            </button>
                                            <button
                                                type="button"
                                                disabled={busy}
                                                onClick={() => void deleteRecording(f.type, f.name)}
                                                className="rounded bg-slate-800 hover:bg-rose-950 px-1.5 py-1 text-[10px] text-rose-300"
                                            >
                                                ✕
                                            </button>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>
            </div>

            {/* Playback Bar & Replaying Dual Charts */}
            {loaded && (
                <div className="space-y-3 rounded-lg border border-cyan-500/25 bg-slate-950/60 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                            <span className="font-bold text-cyan-300">REPLAY</span>
                            <strong className="text-slate-100">{loaded.symbol}</strong>
                            <span className="font-mono text-[11px] text-slate-300">
                                Bar {cursor} / {loaded.candles.length}
                            </span>
                            {currentBar && (
                                <>
                                    <span className="font-mono text-[11px] text-amber-300">{formatIst(currentBar.time)} IST</span>
                                    <span className="font-mono text-[11px] text-slate-100">Close ₹{Number(currentBar.close).toFixed(2)}</span>
                                </>
                            )}
                            {haHoldEval.state === 'GREEN' ? (
                                <span className="rounded-full border border-emerald-500/40 bg-emerald-500/20 px-2 py-0.5 text-[10px] font-bold text-emerald-300">
                                    HA HOLD: GREEN (Entry ₹{Number(haHoldEval.entryLevel).toFixed(2)})
                                </span>
                            ) : haHoldEval.state === 'RED' ? (
                                <span className="rounded-full border border-rose-500/40 bg-rose-500/20 px-2 py-0.5 text-[10px] font-bold text-rose-300">
                                    HA HOLD: RED (Entry Touched)
                                </span>
                            ) : (
                                <span className="rounded-full border border-slate-700 bg-slate-900 px-2 py-0.5 text-[10px] text-slate-400">
                                    HA HOLD: WAITING
                                </span>
                            )}
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                            <button
                                type="button"
                                onClick={() => { setPlaying(false); setCursor(1); }}
                                className="rounded bg-slate-800 hover:bg-slate-700 px-2 py-1 font-semibold text-slate-200"
                            >
                                ⏮ Reset
                            </button>
                            <button
                                type="button"
                                onClick={() => { setPlaying(false); setCursor((c) => Math.max(1, c - 1)); }}
                                className="rounded bg-slate-800 hover:bg-slate-700 px-2 py-1 font-semibold text-slate-200"
                            >
                                ◀ -1
                            </button>
                            <button
                                type="button"
                                onClick={() => {
                                    if (cursor >= loaded.candles.length) setCursor(1);
                                    setPlaying((p) => !p);
                                }}
                                className={`rounded px-3 py-1 font-bold ${playing ? 'bg-amber-500 text-slate-950' : 'bg-emerald-500 text-slate-950'}`}
                            >
                                {playing ? '⏸ Pause' : '▶ Play'}
                            </button>
                            <button
                                type="button"
                                onClick={() => { setPlaying(false); setCursor((c) => Math.min(loaded.candles.length, c + 1)); }}
                                className="rounded bg-slate-800 hover:bg-slate-700 px-2 py-1 font-semibold text-slate-200"
                            >
                                +1 ▶
                            </button>
                            <button
                                type="button"
                                onClick={() => { setPlaying(false); setCursor(loaded.candles.length); }}
                                className="rounded bg-slate-800 hover:bg-slate-700 px-2 py-1 font-semibold text-slate-200"
                            >
                                End ⏭
                            </button>
                            <div className="ml-1 flex items-center gap-0.5 rounded border border-slate-700 bg-slate-900 p-0.5">
                                {SPEEDS.map((sp, idx) => (
                                    <button
                                        key={sp.label}
                                        type="button"
                                        onClick={() => setSpeedIdx(idx)}
                                        className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${speedIdx === idx ? 'bg-cyan-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'}`}
                                    >
                                        {sp.label}
                                    </button>
                                ))}
                            </div>
                        </div>
                    </div>

                    {/* Timeline Scrubber */}
                    <input
                        type="range"
                        min={1}
                        max={loaded.candles.length}
                        value={cursor}
                        onChange={(e) => {
                            setPlaying(false);
                            setCursor(Number(e.target.value));
                        }}
                        className="w-full accent-cyan-500"
                    />

                    {/* Apply Algo 1 & Algo 2 Controls + Live Comparison */}
                    <div className="grid gap-2.5 lg:grid-cols-2 text-xs">
                        {/* Algo 1 Selector & Live Stats */}
                        <div className={`space-y-2 rounded-lg border p-2.5 ${applyAlgo1 ? 'border-amber-500/40 bg-amber-950/15' : 'border-slate-800 bg-slate-900/40 opacity-70'}`}>
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <label className="flex items-center gap-2 font-bold text-amber-300 cursor-pointer">
                                    <input
                                        type="checkbox"
                                        checked={applyAlgo1}
                                        onChange={(e) => setApplyAlgo1(e.target.checked)}
                                        className="accent-amber-400"
                                    />
                                    Apply Algo 1 (on Original Chart)
                                </label>
                                <select
                                    value={selectedAlgo1Id}
                                    onChange={(e) => pickAlgo1Rule(e.target.value)}
                                    disabled={!applyAlgo1}
                                    className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-[11px] text-slate-100 disabled:opacity-50"
                                >
                                    <option value="custom">Custom Algo 1 Settings</option>
                                    {algo1Rules.map((r) => (
                                        <option key={r.id} value={r.id}>
                                            Saved: {r.tradingsymbol || r.strikeSelection?.underlying || r.id} ({r.chartType || 'candle'})
                                        </option>
                                    ))}
                                </select>
                            </div>
                            <div className="grid grid-cols-3 gap-2 text-[11px]">
                                <div>
                                    <span className="text-slate-400">Net P&amp;L</span>
                                    <div className={`font-mono font-bold ${algo1Sim.stats.netPnl >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                                        ₹{algo1Sim.stats.netPnl.toFixed(2)}
                                    </div>
                                </div>
                                <div>
                                    <span className="text-slate-400">Trades / Win%</span>
                                    <div className="font-mono font-bold text-slate-100">
                                        {algo1Sim.stats.totalTrades} ({algo1Sim.stats.winRate}%)
                                    </div>
                                </div>
                                <div>
                                    <span className="text-slate-400">Position</span>
                                    <div className="font-mono font-bold text-amber-200 truncate">
                                        {algo1Sim.openPosition ? `IN ₹${algo1Sim.openPosition.entryPrice.toFixed(2)}` : 'FLAT'}
                                    </div>
                                </div>
                            </div>
                        </div>

                        {/* Algo 2 (HA Hold) Selector & Live Stats */}
                        <div className={`space-y-2 rounded-lg border p-2.5 ${applyAlgo2 ? 'border-cyan-500/40 bg-cyan-950/15' : 'border-slate-800 bg-slate-900/40 opacity-70'}`}>
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <label className="flex items-center gap-2 font-bold text-cyan-300 cursor-pointer">
                                    <input
                                        type="checkbox"
                                        checked={applyAlgo2}
                                        onChange={(e) => setApplyAlgo2(e.target.checked)}
                                        className="accent-cyan-400"
                                    />
                                    Apply Algo 2 – HA Hold
                                </label>
                                <div className="flex items-center gap-1.5">
                                    <select
                                        value={selectedAlgo2Id}
                                        onChange={(e) => pickAlgo2Rule(e.target.value)}
                                        disabled={!applyAlgo2}
                                        className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-[11px] text-slate-100 disabled:opacity-50"
                                    >
                                        <option value="default">Default HA Hold</option>
                                        {algo2Rules.map((r) => (
                                            <option key={r.id} value={r.id}>
                                                Saved: {r.tradingsymbol || r.strikeSelection?.underlying || r.id} ({r.lots || 1} lot)
                                            </option>
                                        ))}
                                    </select>
                                    <input
                                        type="number"
                                        min="1"
                                        value={algo2Qty}
                                        disabled={!applyAlgo2}
                                        onChange={(e) => setAlgo2Qty(Math.max(1, parseInt(e.target.value, 10) || 1))}
                                        title="Algo 2 Quantity"
                                        className="w-16 rounded border border-slate-700 bg-slate-950 px-1.5 py-1 text-[11px] text-slate-100"
                                    />
                                </div>
                            </div>
                            <div className="grid grid-cols-3 gap-2 text-[11px]">
                                <label className="block text-[10px] text-slate-400">Qty
                                    <input
                                        type="number"
                                        min="1"
                                        value={algo2Qty}
                                        disabled={!applyAlgo2}
                                        onChange={(e) => setAlgo2Qty(Math.max(1, parseInt(e.target.value, 10) || 1))}
                                        className="mt-0.5 w-full rounded border border-slate-700 bg-slate-950 px-1.5 py-1 text-[11px] text-slate-100"
                                    />
                                </label>
                                <label className="block text-[10px] text-slate-400">Profit Target (pts)
                                    <input
                                        type="number"
                                        min="0"
                                        step="0.5"
                                        value={algo2TargetPts}
                                        disabled={!applyAlgo2}
                                        onChange={(e) => setAlgo2TargetPts(Math.max(0, Number(e.target.value) || 0))}
                                        className="mt-0.5 w-full rounded border border-slate-700 bg-slate-950 px-1.5 py-1 text-[11px] text-slate-100"
                                    />
                                </label>
                                <label className="block text-[10px] text-slate-400">Universal Profit (₹)
                                    <input
                                        type="number"
                                        min="0"
                                        step="100"
                                        value={algo2UniversalProfit}
                                        disabled={!applyAlgo2}
                                        onChange={(e) => setAlgo2UniversalProfit(Math.max(0, Number(e.target.value) || 0))}
                                        className="mt-0.5 w-full rounded border border-slate-700 bg-slate-950 px-1.5 py-1 text-[11px] text-slate-100"
                                    />
                                </label>
                            </div>
                            <div className="grid grid-cols-3 gap-2 text-[11px]">
                                <div>
                                    <span className="text-slate-400">Net P&amp;L</span>
                                    <div className={`font-mono font-bold ${haHoldEval.stats.netPnl >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                                        ₹{haHoldEval.stats.netPnl.toFixed(2)}
                                    </div>
                                </div>
                                <div>
                                    <span className="text-slate-400">Trades / Win%</span>
                                    <div className="font-mono font-bold text-slate-100">
                                        {haHoldEval.stats.totalTrades} ({haHoldEval.stats.winRate}%)
                                    </div>
                                </div>
                                <div>
                                    <span className="text-slate-400">Status</span>
                                    <div className={`font-mono font-bold ${haHoldEval.universalHit ? 'text-amber-300' : haHoldEval.state === 'GREEN' ? 'text-emerald-300' : haHoldEval.state === 'RED' ? 'text-rose-300' : 'text-slate-400'}`}>
                                        {haHoldEval.universalHit
                                            ? 'UNIVERSAL HIT · STOPPED'
                                            : `${haHoldEval.state}${haHoldEval.entryLevel ? ` (Stop ₹${Number(haHoldEval.entryLevel).toFixed(1)})` : ''}`}
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>

                    {/* Dual Replaying Charts */}
                    <div className="grid gap-3 xl:grid-cols-2">
                        <div className="space-y-1.5 rounded-lg border border-cyan-500/30 bg-slate-950/70 p-2">
                            <div className="flex items-center justify-between px-1 text-[11px]">
                                <span className="font-bold text-cyan-300">
                                    1. HA Hold Chart <span className="font-normal text-slate-400">({applyAlgo2 ? 'Algo 2 Applied' : 'Algo 2 OFF'})</span>
                                </span>
                                <label className="flex items-center gap-1 text-[10px] text-slate-300">
                                    <input
                                        type="checkbox"
                                        checked={showAlgo2Markers}
                                        onChange={(e) => setShowAlgo2Markers(e.target.checked)}
                                        className="accent-cyan-400"
                                    />
                                    A2 Markers
                                </label>
                            </div>
                            <CandleChart
                                candles={visibleBars}
                                liveCandle={null}
                                interval="ONE_MINUTE"
                                symbol={`${loaded.symbol} (REPLAY)`}
                                markers={applyAlgo2 && showAlgo2Markers ? haHoldEval.markers : null}
                                priceLines={haHoldPriceLines}
                                chartTypeOverride="heikin"
                                indicatorOverride={NO_INDICATORS_OVERRIDE}
                                barColorOverrides={applyAlgo2 ? haHoldEval.colorByTime : null}
                            />
                        </div>

                        <div className="space-y-1.5 rounded-lg border border-slate-700/80 bg-slate-950/70 p-2">
                            <div className="flex items-center justify-between px-1 text-[11px]">
                                <span className="font-bold text-slate-200">
                                    2. Original Chart <span className="font-normal text-slate-400">(Unmodified)</span>
                                </span>
                                <div className="flex items-center gap-1 text-[10px]">
                                    <button
                                        type="button"
                                        onClick={() => setOriginalChartType('candle')}
                                        className={`rounded px-2 py-0.5 font-semibold ${originalChartType === 'candle' ? 'bg-slate-200 text-slate-950' : 'bg-slate-800 text-slate-300'}`}
                                    >
                                        Candles
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => setOriginalChartType('heikin')}
                                        className={`rounded px-2 py-0.5 font-semibold ${originalChartType === 'heikin' ? 'bg-slate-200 text-slate-950' : 'bg-slate-800 text-slate-300'}`}
                                    >
                                        Raw HA
                                    </button>
                                </div>
                            </div>
                            <CandleChart
                                candles={visibleBars}
                                liveCandle={null}
                                interval="ONE_MINUTE"
                                symbol={loaded.symbol}
                                markers={applyAlgo1 && ruleCfg.showMarkersOnOriginal ? algo1Sim.markers : null}
                                chartTypeOverride={originalChartType}
                            />
                        </div>
                    </div>

                    {/* Rule Testing Results */}
                    <div className="space-y-3 rounded-lg border border-slate-800 bg-slate-950/70 p-3 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5">
                                <button
                                    type="button"
                                    onClick={() => setRuleTab('haHold')}
                                    className={`rounded px-3 py-1.5 text-xs font-bold ${ruleTab === 'haHold' ? 'bg-cyan-500 text-slate-950' : 'bg-slate-800 text-slate-300'}`}
                                >
                                    Algo 2 – HA Hold Events ({haHoldEval.events.length})
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setRuleTab('algo1')}
                                    className={`rounded px-3 py-1.5 text-xs font-bold ${ruleTab === 'algo1' ? 'bg-cyan-500 text-slate-950' : 'bg-slate-800 text-slate-300'}`}
                                >
                                    Algo 1 / Custom Rule Tester ({algo1Sim.stats.totalTrades} trades)
                                </button>
                            </div>
                        </div>

                        {ruleTab === 'haHold' ? (
                            haHoldEval.events.length === 0 ? (
                                <p className="py-3 text-center text-[11px] text-slate-500">
                                    No HA Hold transitions yet up to bar {cursor}. Press Play or scrub forward.
                                </p>
                            ) : (
                                <div className="max-h-52 overflow-y-auto">
                                    <table className="w-full text-[11px]">
                                        <thead>
                                            <tr className="text-left text-slate-500 border-b border-slate-800">
                                                <th className="py-1 pr-2">Time (IST)</th>
                                                <th className="py-1 pr-2">Event</th>
                                                <th className="py-1 pr-2">Entry Level</th>
                                                <th className="py-1">Detail</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {haHoldEval.events.slice().reverse().map((ev, idx) => (
                                                <tr key={`${ev.time}-${idx}`} className="border-b border-slate-800/60 text-slate-200">
                                                    <td className="py-1 pr-2 font-mono">{formatIst(ev.time)}</td>
                                                    <td className={`py-1 pr-2 font-bold ${ev.type === 'ENTRY_TOUCHED_RED' ? 'text-rose-400' : 'text-emerald-400'}`}>
                                                        {ev.type}
                                                    </td>
                                                    <td className="py-1 pr-2 font-mono">₹{Number(ev.entryLevel).toFixed(2)}</td>
                                                    <td className="py-1 text-slate-300">{ev.detail}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            )
                        ) : (
                            <div className="space-y-3">
                                <div className="grid gap-2 sm:grid-cols-5">
                                    <label className="block text-[11px] text-slate-400">Signal Chart
                                        <select
                                            value={ruleCfg.chartType}
                                            onChange={(e) => setRuleCfg((c) => ({ ...c, chartType: e.target.value }))}
                                            className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                                        >
                                            <option value="candle">Original Candles</option>
                                            <option value="heikin">Heikin-Ashi</option>
                                        </select>
                                    </label>
                                    <label className="block text-[11px] text-slate-400">Quantity
                                        <input
                                            type="number" min="1"
                                            value={ruleCfg.quantity}
                                            onChange={(e) => setRuleCfg((c) => ({ ...c, quantity: Math.max(1, parseInt(e.target.value, 10) || 1) }))}
                                            className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                                        />
                                    </label>
                                    <label className="block text-[11px] text-slate-400">Stop Loss (pts, 0=off)
                                        <input
                                            type="number" min="0" step="0.5"
                                            value={ruleCfg.stopLossPts}
                                            onChange={(e) => setRuleCfg((c) => ({ ...c, stopLossPts: Math.max(0, Number(e.target.value) || 0) }))}
                                            className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                                        />
                                    </label>
                                    <label className="block text-[11px] text-slate-400">Target (pts, 0=off)
                                        <input
                                            type="number" min="0" step="0.5"
                                            value={ruleCfg.targetPts}
                                            onChange={(e) => setRuleCfg((c) => ({ ...c, targetPts: Math.max(0, Number(e.target.value) || 0) }))}
                                            className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                                        />
                                    </label>
                                    <div className="flex flex-col justify-end gap-1 pb-1 text-[11px] text-slate-300">
                                        <label className="flex items-center gap-1.5">
                                            <input
                                                type="checkbox"
                                                checked={ruleCfg.exitOnRed}
                                                onChange={(e) => setRuleCfg((c) => ({ ...c, exitOnRed: e.target.checked }))}
                                                className="accent-cyan-500"
                                            />
                                            Exit on Red Candle
                                        </label>
                                        <label className="flex items-center gap-1.5">
                                            <input
                                                type="checkbox"
                                                checked={ruleCfg.showMarkersOnOriginal}
                                                onChange={(e) => setRuleCfg((c) => ({ ...c, showMarkersOnOriginal: e.target.checked }))}
                                                className="accent-cyan-500"
                                            />
                                            Show Markers
                                        </label>
                                    </div>
                                </div>

                                <div className="grid gap-2 sm:grid-cols-4 rounded border border-slate-800 bg-slate-900/60 p-2 text-[11px]">
                                    <div>
                                        <span className="text-slate-400">Net P&amp;L</span>
                                        <div className={`font-mono font-bold ${algo1Sim.stats.netPnl >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                                            ₹{algo1Sim.stats.netPnl.toFixed(2)}
                                        </div>
                                    </div>
                                    <div>
                                        <span className="text-slate-400">Trades / Win Rate</span>
                                        <div className="font-mono font-bold text-slate-100">
                                            {algo1Sim.stats.totalTrades} ({algo1Sim.stats.winRate}%)
                                        </div>
                                    </div>
                                    <div>
                                        <span className="text-slate-400">Max Drawdown</span>
                                        <div className="font-mono font-bold text-amber-300">₹{algo1Sim.stats.maxDrawdown.toFixed(2)}</div>
                                    </div>
                                    <div>
                                        <span className="text-slate-400">Open Position</span>
                                        <div className="font-mono font-bold text-cyan-300">
                                            {algo1Sim.openPosition
                                                ? `IN ₹${algo1Sim.openPosition.entryPrice.toFixed(2)} (${algo1Sim.openPosition.unrealizedPnl >= 0 ? '+' : ''}₹${algo1Sim.openPosition.unrealizedPnl.toFixed(2)})`
                                                : 'FLAT'}
                                        </div>
                                    </div>
                                </div>

                                {algo1Sim.trades.length > 0 && (
                                    <div className="max-h-52 overflow-y-auto">
                                        <table className="w-full text-[11px]">
                                            <thead>
                                                <tr className="text-left text-slate-500 border-b border-slate-800">
                                                    <th className="py-1 pr-2">Entry (IST)</th>
                                                    <th className="py-1 pr-2">Exit (IST)</th>
                                                    <th className="py-1 pr-2">Buy</th>
                                                    <th className="py-1 pr-2">Sell</th>
                                                    <th className="py-1 pr-2">P&amp;L</th>
                                                    <th className="py-1">Reason</th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {algo1Sim.trades.slice().reverse().map((t, idx) => (
                                                    <tr key={`${t.entryTime}-${idx}`} className="border-b border-slate-800/60 text-slate-200">
                                                        <td className="py-1 pr-2 font-mono">{formatIst(t.entryTime)}</td>
                                                        <td className="py-1 pr-2 font-mono">{formatIst(t.exitTime)}</td>
                                                        <td className="py-1 pr-2 font-mono">₹{t.entryPrice.toFixed(2)}</td>
                                                        <td className="py-1 pr-2 font-mono">₹{t.exitPrice.toFixed(2)}</td>
                                                        <td className={`py-1 pr-2 font-mono font-bold ${t.pnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                                                            {t.pnl >= 0 ? '+' : ''}₹{t.pnl.toFixed(2)}
                                                        </td>
                                                        <td className="py-1 text-slate-400">{t.reason}</td>
                                                    </tr>
                                                ))}
                                            </tbody>
                                        </table>
                                    </div>
                                )}
                            </div>
                        )}
                    </div>
                </div>
            )}
        </section>
    );
}
