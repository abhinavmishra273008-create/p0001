import { useEffect, useMemo, useRef, useState } from 'react';
import { apiDelete, apiGet, apiPost } from '../lib/api';
import { CandleChart } from './CandleChart';
import { INTERVAL_SECONDS, applyTickToBar, bucketTime, mergeLiveCandle, sanitizeCandles } from '../lib/indicators';
import { simulateRuleOnBars } from '../lib/replaySimulator';
import { evaluateHaHoldFromOriginal } from '../lib/haHoldChartState';
import {
    eventsAtCursor,
    haHoldChartTrades,
    reasonText,
    tradeMarkers,
    tradeStats,
    tradesAtCursor
} from '../lib/replayResults';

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

const EMPTY_STATS = { totalTrades: 0, wins: 0, losses: 0, winRate: 0, realizedPnl: 0, openPnl: 0, netPnl: 0, maxDrawdown: 0, open: null };

const sameSym = (a, b) => String(a || '').toUpperCase() === String(b || '').toUpperCase();
const formatIst = (sec) => {
    if (!Number.isFinite(Number(sec))) return '—';
    return new Date(Number(sec) * 1000).toLocaleTimeString('en-IN', { hour12: false, timeZone: 'Asia/Kolkata' });
};
const formatIstMs = (ms) => (Number(ms) > 0 ? formatIst(Number(ms) / 1000) : '—');
const formatSize = (bytes) => {
    const n = Number(bytes || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
};
const money = (n) => `${Number(n) >= 0 ? '+' : ''}₹${Number(n || 0).toFixed(2)}`;
const pnlClass = (n) => (Number(n) >= 0 ? 'text-emerald-300' : 'text-rose-300');
const istHm = (ms) => new Date(Number(ms) + 19_800_000).toISOString().slice(11, 16);

/** Why a run made no trades, from the recording's time range and the rule's schedule. */
function noTradeHint(result, rule) {
    if (!result || !rule?.schedule) return '';
    const from = istHm(result.from);
    const until = istHm(result.until);
    const { startTime, noNewEntryAfter } = rule.schedule;
    if (until < startTime) return `The recording (${from}–${until} IST) ends before the rule's start time ${startTime}.`;
    if (from >= noNewEntryAfter) return `The recording (${from}–${until} IST) starts after the rule's "stop new entries" time ${noNewEntryAfter}.`;
    return `No entry signal in ${from}–${until} IST.`;
}

function StatGrid({ stats }) {
    return (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
            <div>
                <span className="text-slate-400">Gross P&amp;L</span>
                <div className={`font-mono font-bold ${pnlClass(stats.grossPnl ?? stats.netPnl)}`}>{money(stats.grossPnl ?? stats.netPnl)}</div>
            </div>
            <div>
                <span className="text-slate-400">Charges</span>
                <div className="font-mono font-bold text-amber-300">₹{Number(stats.charges || 0).toFixed(2)}</div>
            </div>
            <div>
                <span className="text-slate-400">Net P&amp;L</span>
                <div className={`font-mono font-bold ${pnlClass(stats.netPnl)}`}>{money(stats.netPnl)}</div>
            </div>
            <div>
                <span className="text-slate-400">Trades / Win%</span>
                <div className="font-mono font-bold text-slate-100">{stats.totalTrades} ({stats.winRate}%)</div>
            </div>
        </div>
    );
}

function TradesTable({ trades, showPhase = false }) {
    if (!trades.length) return null;
    return (
        <div className="max-h-52 overflow-y-auto">
            <table className="w-full text-[11px]">
                <thead>
                    <tr className="text-left text-slate-500 border-b border-slate-800">
                        <th className="py-1 pr-2">Buy (IST)</th>
                        <th className="py-1 pr-2">Sell (IST)</th>
                        <th className="py-1 pr-2">Buy ₹</th>
                        <th className="py-1 pr-2">Sell ₹</th>
                        <th className="py-1 pr-2">Qty</th>
                        <th className="py-1 pr-2">Gross</th>
                        <th className="py-1 pr-2">Charges</th>
                        <th className="py-1 pr-2">Net P&amp;L</th>
                        <th className="py-1">Exit reason</th>
                    </tr>
                </thead>
                <tbody>
                    {trades.slice().reverse().map((t, idx) => (
                        <tr key={`${t.entryAt}-${idx}`} className="border-b border-slate-800/60 text-slate-200">
                            <td className="py-1 pr-2 font-mono">{formatIstMs(t.entryAt)}</td>
                            <td className="py-1 pr-2 font-mono">{t.open ? 'open' : formatIstMs(t.exitAt)}</td>
                            <td className="py-1 pr-2 font-mono">₹{Number(t.entryPrice).toFixed(2)}</td>
                            <td className="py-1 pr-2 font-mono">{t.open ? `(₹${Number(t.lastPrice).toFixed(2)})` : `₹${Number(t.exitPrice).toFixed(2)}`}</td>
                            <td className="py-1 pr-2 font-mono">{t.quantity}</td>
                            <td className={`py-1 pr-2 font-mono ${pnlClass(t.grossPnl ?? t.pnl)}`}>{money(t.grossPnl ?? t.pnl)}</td>
                            <td className="py-1 pr-2 font-mono text-amber-300">₹{Number(t.charges || 0).toFixed(2)}</td>
                            <td className={`py-1 pr-2 font-mono font-bold ${pnlClass(t.netPnl ?? t.pnl)}`}>{money(t.netPnl ?? t.pnl)}</td>
                            <td className="py-1 text-slate-400">
                                {t.open ? 'still open' : reasonText(t.exitReason)}
                            </td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}

function EventsTable({ events }) {
    if (!events.length) return null;
    return (
        <details className="rounded border border-slate-800 bg-slate-900/40 p-2">
            <summary className="cursor-pointer text-[11px] font-semibold text-slate-300">Engine events ({events.length})</summary>
            <div className="mt-2 max-h-48 overflow-y-auto">
                <table className="w-full text-[11px]">
                    <tbody>
                        {events.slice().reverse().map((e, idx) => (
                            <tr key={`${e.at}-${idx}`} className="border-b border-slate-800/60 text-slate-300">
                                <td className="py-0.5 pr-2 font-mono">{formatIstMs(e.at)}</td>
                                <td className="py-0.5 pr-2 font-bold">{e.action}</td>
                                <td className="py-0.5 pr-2">{e.reason}</td>
                                <td className="py-0.5 pr-2 font-mono">{e.price != null && Number(e.price) > 0 ? `₹${Number(e.price).toFixed(2)}` : ''}</td>
                                <td className="py-0.5 text-slate-500">{e.phase || e.result || ''}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </details>
    );
}

export function ReplayDashboard({
    selectedSymbol = '',
    ticks = {},
    recorderState = null,
    subscribeChart,
    unsubscribeChart,
    addCandleListener
}) {
    const [recStatus, setRecStatus] = useState({
        recording: false,
        displayStatus: 'Stopped',
        lastSavedAt: null,
        gapsLogged: 0,
        buffered: 0,
        errors: 0,
        files: [],
        availableDates: [],
        availableContracts: [],
        pinned: []
    });
    const [dateFilter, setDateFilter] = useState('');
    const [contractFilter, setContractFilter] = useState('');
    const [busy, setBusy] = useState(false);
    const [msg, setMsg] = useState('');
    const [err, setErr] = useState('');

    // Live capture buffer for 1-click snapshot recording of any live symbol
    const [captureSymbol, setCaptureSymbol] = useState(selectedSymbol || '');
    const [liveCaptured, setLiveCaptured] = useState([]);
    const [liveBar, setLiveBar] = useState(null);

    // Loaded recording for replay
    const [loaded, setLoaded] = useState(null); // { type, name, symbol, candles: [] }
    const [cursor, setCursor] = useState(0);
    const [playing, setPlaying] = useState(false);
    const [speedIdx, setSpeedIdx] = useState(2); // 5x default
    const [originalChartType, setOriginalChartType] = useState('candle');

    // Saved Algo 1 & Algo 2 rules (the real engines run them on the recording)
    const [algo1Rules, setAlgo1Rules] = useState([]);
    const [algo2Rules, setAlgo2Rules] = useState([]);
    const [applyAlgo1, setApplyAlgo1] = useState(true);
    const [applyAlgo2, setApplyAlgo2] = useState(true);
    const [selectedAlgo1Id, setSelectedAlgo1Id] = useState('default');
    const [selectedAlgo2Id, setSelectedAlgo2Id] = useState('default');
    const [showAlgo2Markers, setShowAlgo2Markers] = useState(true);
    const [bt, setBt] = useState({ running: false, result: null, error: '', key: '' });

    // Results tab; 'custom' is the simplified quick tester (not the real algo)
    const [ruleTab, setRuleTab] = useState('algo1');
    const [ruleCfg, setRuleCfg] = useState({
        chartType: 'candle',
        quantity: 75,
        stopLossPts: 10,
        targetPts: 0,
        exitOnRed: true,
        showMarkersOnOriginal: true
    });

    const playTimerRef = useRef(null);
    const btSeqRef = useRef(0);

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

    useEffect(() => {
        if (!recorderState || typeof recorderState !== 'object') return;
        setRecStatus((prev) => ({
            ...prev,
            recording: recorderState.recording ?? prev.recording,
            displayStatus: recorderState.displayStatus ?? prev.displayStatus,
            feedState: recorderState.feedState ?? prev.feedState,
            lastSavedAt: recorderState.lastSavedAt ?? prev.lastSavedAt,
            recordedTicks: recorderState.recordedTicks ?? prev.recordedTicks,
            recordedTrades: recorderState.recordedTrades ?? prev.recordedTrades,
            gapsLogged: recorderState.gapsLogged ?? prev.gapsLogged,
            buffered: recorderState.buffered ?? prev.buffered,
            errors: recorderState.errors ?? prev.errors,
            lastError: recorderState.lastError !== undefined ? recorderState.lastError : prev.lastError,
            pinned: Array.isArray(recorderState.pinned) ? recorderState.pinned : prev.pinned
        }));
    }, [recorderState]);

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
            const starting = !recStatus.recording;
            const sym = String(captureSymbol || '').trim();
            const res = await apiPost('/api/recorder/toggle', {
                enabled: starting,
                ...(starting && sym ? { symbols: [sym] } : {})
            });
            setRecStatus((prev) => ({ ...prev, ...res }));
            if (res?.recording) {
                const kept = (res.pinned || []).map((p) => p.symbol).join(', ');
                const unknown = (res.unknownSymbols || []).join(', ');
                setMsg(`Recording STARTED. Every streaming symbol is saved to .data/ticks/${kept ? `; ${kept} stays subscribed even if you leave this page` : ''}. It keeps recording after a server restart until you stop it.`);
                if (unknown) setErr(`"${unknown}" was not found, so it is not kept subscribed. Use the exact contract name (e.g. NIFTY22DEC2625800CE).`);
            } else {
                setMsg('Recording STOPPED and saved to disk.');
            }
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

    /** Run the real Algo 1 / Algo 2 engines over a recording (paper, on the recorded times). */
    const runBacktest = async (file = loaded, picks = {}) => {
        if (!file) return;
        const use1 = picks.applyAlgo1 ?? applyAlgo1;
        const use2 = picks.applyAlgo2 ?? applyAlgo2;
        const id1 = picks.algo1Id ?? selectedAlgo1Id;
        const id2 = picks.algo2Id ?? selectedAlgo2Id;
        if (!use1 && !use2) {
            setBt({ running: false, result: null, error: 'Tick Algo 1 and/or Algo 2 to test them on this recording.', key: '' });
            return;
        }
        const key = `${file.type}/${file.name}|${use1 ? id1 : '-'}|${use2 ? id2 : '-'}`;
        const seq = btSeqRef.current + 1;
        btSeqRef.current = seq;
        setBt((prev) => ({ ...prev, running: true, error: '' }));
        try {
            const res = await apiPost('/api/recorder/backtest', {
                type: file.type,
                name: file.name,
                algo1RuleId: use1 ? id1 : null,
                haHoldRuleId: use2 ? id2 : null
            });
            if (btSeqRef.current !== seq) return;
            setBt({ running: false, result: res, error: '', key });
            if (res?.algo1) setRuleTab('algo1');
            else if (res?.haHold) setRuleTab('haHold');
        } catch (e) {
            if (btSeqRef.current !== seq) return;
            setBt({ running: false, result: null, error: e instanceof Error ? e.message : 'Replay test failed', key });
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
            const file = {
                type,
                name,
                symbol: res.symbol || name,
                candles: clean,
                ticksCount: res.ticksCount || null,
                gaps: Array.isArray(res?.gaps) ? res.gaps : [],
                recordedTrades: Array.isArray(res?.recordedTrades) ? res.recordedTrades : []
            };
            setLoaded(file);
            setBt({ running: false, result: null, error: '', key: '' });
            setCursor(Math.min(clean.length, Math.max(1, Math.min(20, clean.length))));
            setMsg(`Loaded ${res.symbol} (${clean.length} 1m candles). Testing your algos on it…`);
            void runBacktest(file);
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
                setBt({ running: false, result: null, error: '', key: '' });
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
    const result = bt.result;
    const currentKey = loaded ? `${loaded.type}/${loaded.name}|${applyAlgo1 ? selectedAlgo1Id : '-'}|${applyAlgo2 ? selectedAlgo2Id : '-'}` : '';
    const resultStale = Boolean(result) && bt.key !== currentKey;

    // Real engine results up to the playback cursor
    const algo1Trades = useMemo(
        () => (applyAlgo1 && result?.algo1 ? tradesAtCursor(result.algo1.trades, currentBar) : []),
        [applyAlgo1, result, currentBar]
    );
    const algo2Trades = useMemo(
        () => (applyAlgo2 && result?.haHold ? tradesAtCursor(result.haHold.trades, currentBar) : []),
        [applyAlgo2, result, currentBar]
    );
    const algo1Stats = useMemo(() => (algo1Trades.length ? tradeStats(algo1Trades) : EMPTY_STATS), [algo1Trades]);
    const algo2Stats = useMemo(() => (algo2Trades.length ? tradeStats(algo2Trades) : EMPTY_STATS), [algo2Trades]);
    const algo1Events = useMemo(() => eventsAtCursor(result?.algo1?.events || [], currentBar), [result, currentBar]);
    const algo2Events = useMemo(() => eventsAtCursor(result?.haHold?.events || [], currentBar), [result, currentBar]);

    // HA Hold chart: green from each real HA Hold buy while price stays above the buy price,
    // normal Heikin-Ashi colours everywhere else.
    const haHoldEval = useMemo(
        () => evaluateHaHoldFromOriginal(visibleBars, { trades: applyAlgo2 ? haHoldChartTrades(algo2Trades) : [] }),
        [visibleBars, applyAlgo2, algo2Trades]
    );

    const haHoldPriceLines = useMemo(() => {
        if (!applyAlgo2) return [];
        const open = algo2Stats.open;
        const lastTrade = open || (algo2Trades.length > 0 ? algo2Trades[algo2Trades.length - 1] : null);
        if (!lastTrade || !(Number(lastTrade.entryPrice) > 0)) return [];
        const entryPx = Number(lastTrade.entryPrice);
        const hh = result?.rules?.haHold?.haHold || {};
        const lines = [{
            price: entryPx,
            color: '#10b981',
            lineWidth: 2,
            lineStyle: 'dashed',
            title: `Entry ₹${entryPx.toFixed(2)}`
        }];
        if (open && hh.initialStopEnabled !== false && hh.stopBufferPts != null && Number(hh.stopBufferPts) >= 0) {
            lines.push({ price: entryPx - Number(hh.stopBufferPts), color: '#f43f5e', lineWidth: 1, lineStyle: 'dashed', title: `Stop −${hh.stopBufferPts}` });
        }
        if (open && Number(hh.targetPts) > 0) {
            lines.push({ price: entryPx + Number(hh.targetPts), color: '#22d3ee', lineWidth: 1, lineStyle: 'dashed', title: `Target +${hh.targetPts}` });
        }
        return lines;
    }, [applyAlgo2, algo2Stats.open, algo2Trades, result]);

    const filteredFiles = useMemo(() => {
        const list = Array.isArray(recStatus.files) ? recStatus.files : [];
        return list.filter((f) => {
            if (dateFilter && f.date !== dateFilter) return false;
            if (contractFilter && !String(f.contract || f.name || '').toUpperCase().includes(contractFilter.toUpperCase())) return false;
            return true;
        });
    }, [recStatus.files, dateFilter, contractFilter]);

    const displayStatus = recStatus.displayStatus || (recStatus.recording ? 'Recording' : 'Stopped');

    // Quick custom tester (simplified, not the real algo)
    const customSim = useMemo(
        () => (ruleTab === 'custom' ? simulateRuleOnBars(visibleBars, ruleCfg) : null),
        [ruleTab, visibleBars, ruleCfg]
    );

    const originalMarkers = ruleTab === 'custom'
        ? (ruleCfg.showMarkersOnOriginal ? customSim?.markers || null : null)
        : (applyAlgo1 ? tradeMarkers(algo1Trades, { label: 'A1', buyColor: '#f59e0b' }) : null);
    const haHoldMarkers = applyAlgo2 && showAlgo2Markers ? tradeMarkers(algo2Trades, { label: 'A2' }) : null;

    const pickAlgo1 = (id) => {
        setSelectedAlgo1Id(id);
        if (loaded) void runBacktest(loaded, { algo1Id: id });
    };
    const pickAlgo2 = (id) => {
        setSelectedAlgo2Id(id);
        if (loaded) void runBacktest(loaded, { algo2Id: id });
    };

    return (
        <section className="panel space-y-4">
            {/* Header & Recorder Controls */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
                <div>
                    <h2 className="text-sm font-bold text-slate-100">Chart Recorder &amp; Replay Lab</h2>
                    <p className="text-[11px] text-slate-400">
                        Record live ticks during market hours, then replay them any time (also after market close) and test your real Algo 1 and Algo 2 rules on them in paper mode.
                    </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-bold ${
                        displayStatus === 'Recording'
                            ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                            : displayStatus === 'Reconnecting'
                                ? 'border-amber-500/40 bg-amber-500/15 text-amber-300 animate-pulse'
                                : 'border-slate-700 bg-slate-900 text-slate-400'
                    }`}>
                        <span className={`inline-block h-2 w-2 rounded-full ${
                            displayStatus === 'Recording' ? 'bg-emerald-400 animate-pulse'
                                : displayStatus === 'Reconnecting' ? 'bg-amber-400'
                                    : 'bg-slate-500'
                        }`} />
                        {displayStatus}
                    </span>
                    <span className="text-[11px] font-mono text-slate-400">
                        Last saved: {recStatus.lastSavedAt ? `${formatIstMs(recStatus.lastSavedAt)} IST` : '—'}
                    </span>
                    <button
                        type="button"
                        disabled={busy}
                        onClick={() => void toggleLiveRecorder()}
                        className={`rounded-lg px-3 py-2 text-xs font-bold disabled:opacity-50 ${
                            recStatus.recording
                                ? 'bg-rose-500 text-slate-950'
                                : 'border border-rose-500/40 bg-rose-500/15 text-rose-300 hover:bg-rose-500/25'
                        }`}
                    >
                        {recStatus.recording ? '⏹ Stop Manual Recording' : '⏺ Start Live Tick Recording'}
                    </button>
                </div>
            </div>

            {recStatus.recording && (
                <div className="rounded-lg border border-rose-500/30 bg-rose-950/20 px-3 py-2 text-[11px] text-rose-100">
                    Status: <strong>{displayStatus}</strong> · Auto 09:15–15:30 IST · {Number(recStatus.recordedTicks || 0).toLocaleString('en-IN')} ticks saved
                    {recStatus.lastSavedAt ? ` · last saved ${formatIstMs(recStatus.lastSavedAt)} IST` : ''}
                    {Number(recStatus.gapsLogged) > 0 ? ` · ${recStatus.gapsLogged} gap(s) logged (no fake data)` : ''}
                    {recStatus.pinned?.length ? ` · pinned (${recStatus.pinned.length}): ${recStatus.pinned.slice(0, 6).map((p) => p.symbol).join(', ')}${recStatus.pinned.length > 6 ? '…' : ''}` : ''}
                </div>
            )}

            {recStatus.lastError && (
                <p className="rounded-lg border border-amber-500/40 bg-amber-950/40 px-3 py-2 text-xs text-amber-200">
                    Recorder write warning ({recStatus.errors} error{recStatus.errors === 1 ? '' : 's'}): {recStatus.lastError}
                </p>
            )}
            {err && <p className="rounded-lg border border-rose-500/30 bg-rose-950/30 px-3 py-2 text-xs text-rose-300">{err}</p>}
            {msg && <p className="rounded-lg border border-emerald-500/30 bg-emerald-950/30 px-3 py-2 text-xs text-emerald-300">{msg}</p>}

            {/* Live Chart Snapshot + Saved Recordings List */}
            <div className="grid gap-3 lg:grid-cols-3 text-xs">
                <div className="space-y-2 rounded-lg border border-cyan-500/25 bg-slate-950/60 p-3">
                    <div className="font-bold text-cyan-300">Symbol to record</div>
                    <p className="text-[11px] text-slate-400">
                        This symbol stays subscribed while recording (with everything else that is streaming). <strong>Save Snapshot</strong> stores its loaded 1-min candles instead (no ticks, so replay results are approximate).
                    </p>
                    <div className="flex gap-2">
                        <input
                            value={captureSymbol}
                            onChange={(e) => setCaptureSymbol(e.target.value.toUpperCase())}
                            placeholder="e.g. NIFTY22DEC2625800CE"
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
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-bold text-slate-200">Saved Recordings ({filteredFiles.length} / {recStatus.files?.length || 0})</span>
                        <div className="flex flex-wrap items-center gap-1.5">
                            <select
                                value={dateFilter}
                                onChange={(e) => setDateFilter(e.target.value)}
                                className="rounded border border-slate-700 bg-slate-950 px-2 py-0.5 text-[11px] text-slate-200"
                                title="Filter recordings by date"
                            >
                                <option value="">All dates</option>
                                {(recStatus.availableDates || []).map((d) => <option key={d} value={d}>{d}</option>)}
                            </select>
                            <select
                                value={contractFilter}
                                onChange={(e) => setContractFilter(e.target.value)}
                                className="rounded border border-slate-700 bg-slate-950 px-2 py-0.5 text-[11px] text-slate-200 max-w-[180px]"
                                title="Filter recordings by contract"
                            >
                                <option value="">All contracts</option>
                                {(recStatus.availableContracts || []).map((c) => <option key={c} value={c}>{c}</option>)}
                            </select>
                            <button
                                type="button"
                                onClick={() => void refreshStatus()}
                                className="rounded bg-slate-800 hover:bg-slate-700 px-2 py-0.5 text-[10px] text-slate-300"
                            >
                                Refresh
                            </button>
                        </div>
                    </div>
                    {!filteredFiles.length ? (
                        <p className="py-4 text-center text-[11px] text-slate-500">
                            No recordings match the selected date/contract. Click <strong>Start Live Tick Recording</strong> or clear filters.
                        </p>
                    ) : (
                        <div className="max-h-40 overflow-y-auto divide-y divide-slate-800/70 rounded border border-slate-800/80">
                            {filteredFiles.map((f) => {
                                const active = loaded?.name === f.name && loaded?.type === f.type;
                                return (
                                    <div key={`${f.type}-${f.name}`} className={`flex items-center justify-between gap-2 px-2.5 py-1.5 ${active ? 'bg-cyan-950/30' : ''}`}>
                                        <div className="min-w-0 flex-1">
                                            <div className="truncate font-mono text-[11px] font-semibold text-slate-100">{f.contract || f.name}</div>
                                            <div className="text-[10px] text-slate-400">
                                                {f.date || '—'} · {f.type === 'ticks' ? 'Live Ticks (.jsonl)' : 'Chart Snapshot (.json)'} · {formatSize(f.sizeBytes)}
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
                                    HA HOLD: GREEN (Buy ₹{Number(haHoldEval.entryLevel).toFixed(2)})
                                </span>
                            ) : haHoldEval.state === 'NORMAL' ? (
                                <span className="rounded-full border border-slate-600 bg-slate-800 px-2 py-0.5 text-[10px] font-bold text-slate-200">
                                    HA HOLD: NORMAL (below buy price)
                                </span>
                            ) : (
                                <span className="rounded-full border border-slate-700 bg-slate-900 px-2 py-0.5 text-[10px] text-slate-400">
                                    HA HOLD: WAITING FOR TRIGGER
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

                    {/* Real-engine test status */}
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900/50 px-3 py-2 text-[11px]">
                        <div className="text-slate-300">
                            {bt.running ? (
                                <span className="text-cyan-300">Running your algos on this recording… (a full day can take about 30 s)</span>
                            ) : result ? (
                                <span>
                                    Tested with the <strong>real Algo 1 / Algo 2 engines</strong> on {result.day} ({istHm(result.from)}–{istHm(result.until)} IST, {Number(result.ticks).toLocaleString('en-IN')} ticks, lot size {result.lotSize})
                                    {result.seededBars ? `, ${result.seededBars} earlier candles as history` : ''}. Each algo runs alone, paper mode, with your current risk settings.
                                    {resultStale && <span className="ml-1 text-amber-300">Selection changed: run again.</span>}
                                </span>
                            ) : (
                                <span className="text-slate-400">Pick the rules below and run them on this recording.</span>
                            )}
                            {result?.source === 'candles' && (
                                <div className="mt-1 text-amber-300">Approximate: this snapshot has 1-minute candles only, so ticks were rebuilt from them. Use a Live Tick recording for exact results.</div>
                            )}
                            {bt.error && <div className="mt-1 text-rose-300">{bt.error}</div>}
                        </div>
                        <button
                            type="button"
                            disabled={bt.running}
                            onClick={() => void runBacktest(loaded)}
                            className="rounded bg-emerald-500 hover:bg-emerald-400 px-3 py-1.5 text-xs font-bold text-slate-950 disabled:opacity-50"
                        >
                            {bt.running ? 'Running…' : '▶ Test my algos on this recording'}
                        </button>
                    </div>

                    {/* Algo 1 & Algo 2 selectors + stats at the cursor */}
                    <div className="grid gap-2.5 lg:grid-cols-2 text-xs">
                        <div className={`space-y-2 rounded-lg border p-2.5 ${applyAlgo1 ? 'border-amber-500/40 bg-amber-950/15' : 'border-slate-800 bg-slate-900/40 opacity-70'}`}>
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <label className="flex items-center gap-2 font-bold text-amber-300 cursor-pointer">
                                    <input
                                        type="checkbox"
                                        checked={applyAlgo1}
                                        onChange={(e) => setApplyAlgo1(e.target.checked)}
                                        className="accent-amber-400"
                                    />
                                    Algo 1 (markers on Original Chart)
                                </label>
                                <select
                                    value={selectedAlgo1Id}
                                    onChange={(e) => pickAlgo1(e.target.value)}
                                    disabled={!applyAlgo1 || bt.running}
                                    className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-[11px] text-slate-100 disabled:opacity-50"
                                >
                                    <option value="default">Default rule (green candle in, red candle out)</option>
                                    {algo1Rules.map((r) => (
                                        <option key={r.id} value={r.id}>
                                            Saved: {r.tradingsymbol || r.strikeSelection?.underlying || r.id} ({r.chartType || 'candle'}, {r.entryTrigger?.mode})
                                        </option>
                                    ))}
                                </select>
                            </div>
                            {applyAlgo1 && result?.algo1 ? <StatGrid stats={algo1Stats} /> : (
                                <p className="text-[11px] text-slate-500">{applyAlgo1 ? 'Not tested yet.' : 'Off.'}</p>
                            )}
                        </div>

                        <div className={`space-y-2 rounded-lg border p-2.5 ${applyAlgo2 ? 'border-cyan-500/40 bg-cyan-950/15' : 'border-slate-800 bg-slate-900/40 opacity-70'}`}>
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <label className="flex items-center gap-2 font-bold text-cyan-300 cursor-pointer">
                                    <input
                                        type="checkbox"
                                        checked={applyAlgo2}
                                        onChange={(e) => setApplyAlgo2(e.target.checked)}
                                        className="accent-cyan-400"
                                    />
                                    Algo 2 – HA Hold (on HA Hold Chart)
                                </label>
                                <select
                                    value={selectedAlgo2Id}
                                    onChange={(e) => pickAlgo2(e.target.value)}
                                    disabled={!applyAlgo2 || bt.running}
                                    className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-[11px] text-slate-100 disabled:opacity-50"
                                >
                                    <option value="default">Default HA Hold rule</option>
                                    {algo2Rules.map((r) => (
                                        <option key={r.id} value={r.id}>
                                            Saved: {r.tradingsymbol || r.strikeSelection?.underlying || r.id} ({r.lots || 1} lot)
                                        </option>
                                    ))}
                                </select>
                            </div>
                            {applyAlgo2 && result?.haHold ? <StatGrid stats={algo2Stats} /> : (
                                <p className="text-[11px] text-slate-500">{applyAlgo2 ? 'Not tested yet.' : 'Off.'}</p>
                            )}
                            {applyAlgo2 && result?.rules?.haHold?.haHold && (
                                <p className="text-[10px] text-slate-500">
                                    Initial Stop: {result.rules.haHold.haHold.initialStopEnabled !== false && result.rules.haHold.haHold.stopBufferPts != null ? `${result.rules.haHold.haHold.stopBufferPts} pts` : 'off'} · Target: {result.rules.haHold.haHold.targetPts || 'off'}
                                </p>
                            )}
                        </div>
                    </div>

                    {loaded.gaps?.length > 0 && (
                        <div className="rounded-lg border border-amber-500/40 bg-amber-950/30 px-3 py-1.5 text-[11px] text-amber-200">
                            Logged {loaded.gaps.length} feed gap(s) in this recording (no interpolated/fake data).
                        </div>
                    )}

                    {loaded.recordedTrades?.length > 0 && (
                        <details className="rounded-lg border border-emerald-500/30 bg-emerald-950/15 px-3 py-1.5 text-[11px] text-emerald-100">
                            <summary className="cursor-pointer font-semibold">
                                Recorded Live Trades &amp; Exits in File ({loaded.recordedTrades.length})
                            </summary>
                            <div className="mt-2 max-h-40 overflow-y-auto">
                                <table className="w-full text-[11px]">
                                    <thead>
                                        <tr className="border-b border-slate-800 text-left text-slate-400">
                                            <th className="py-1 pr-2">Time (IST)</th>
                                            <th className="py-1 pr-2">Event</th>
                                            <th className="py-1 pr-2">Strategy</th>
                                            <th className="py-1 pr-2">Fill ₹</th>
                                            <th className="py-1 pr-2">Qty</th>
                                            <th className="py-1 pr-2">Net P&amp;L</th>
                                            <th className="py-1">Exit Reason</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {loaded.recordedTrades.map((rt, idx) => (
                                            <tr key={`${rt.rt}-${idx}`} className="border-b border-slate-800/50 text-slate-200">
                                                <td className="py-0.5 pr-2 font-mono">{formatIstMs(rt.rt)}</td>
                                                <td className="py-0.5 pr-2 font-bold">{rt.type} ({rt.side})</td>
                                                <td className="py-0.5 pr-2 text-slate-400">{rt.strategyId || '—'}</td>
                                                <td className="py-0.5 pr-2 font-mono">{rt.fillPrice === 'UNKNOWN' ? 'UNKNOWN' : (rt.fillPrice != null ? `₹${Number(rt.fillPrice).toFixed(2)}` : '—')}</td>
                                                <td className="py-0.5 pr-2 font-mono">{rt.quantity ?? '—'}</td>
                                                <td className={`py-0.5 pr-2 font-mono font-bold ${rt.netPnl != null ? pnlClass(rt.netPnl) : 'text-slate-400'}`}>
                                                    {rt.netPnl != null ? money(rt.netPnl) : (rt.pnl != null ? money(rt.pnl) : '—')}
                                                </td>
                                                <td className="py-0.5 text-slate-300">{rt.exitReason || '—'}</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        </details>
                    )}

                    {/* Dual Replaying Charts */}
                    <div className="grid gap-3 xl:grid-cols-2">
                        <div className="space-y-1.5 rounded-lg border border-cyan-500/30 bg-slate-950/70 p-2">
                            <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-[11px]">
                                <span className="font-bold text-cyan-300">
                                    1. Algo 2 Chart <span className="font-normal text-slate-400">(1m Original Candles)</span>
                                </span>
                                <div className="flex items-center gap-3">
                                    <span className="inline-flex items-center gap-1.5 text-[10px] text-emerald-300">
                                        <span className="inline-block h-2 w-2 rounded-full bg-emerald-400" />
                                        Green = above entry price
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
                            </div>
                            <CandleChart
                                candles={visibleBars}
                                liveCandle={null}
                                interval="ONE_MINUTE"
                                symbol={`${loaded.symbol} (REPLAY)`}
                                markers={haHoldMarkers}
                                priceLines={haHoldPriceLines}
                                chartTypeOverride="candle"
                                indicatorOverride={NO_INDICATORS_OVERRIDE}
                                barColorOverrides={haHoldEval.colorByTime}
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
                                markers={originalMarkers}
                                chartTypeOverride={originalChartType}
                            />
                        </div>
                    </div>

                    {/* Results */}
                    <div className="space-y-3 rounded-lg border border-slate-800 bg-slate-950/70 p-3 text-xs">
                        <div className="flex flex-wrap items-center gap-1.5">
                            <button
                                type="button"
                                onClick={() => setRuleTab('algo1')}
                                className={`rounded px-3 py-1.5 text-xs font-bold ${ruleTab === 'algo1' ? 'bg-cyan-500 text-slate-950' : 'bg-slate-800 text-slate-300'}`}
                            >
                                Algo 1 trades ({algo1Trades.length})
                            </button>
                            <button
                                type="button"
                                onClick={() => setRuleTab('haHold')}
                                className={`rounded px-3 py-1.5 text-xs font-bold ${ruleTab === 'haHold' ? 'bg-cyan-500 text-slate-950' : 'bg-slate-800 text-slate-300'}`}
                            >
                                Algo 2 – HA Hold trades ({algo2Trades.length})
                            </button>
                            <button
                                type="button"
                                onClick={() => setRuleTab('custom')}
                                className={`rounded px-3 py-1.5 text-xs font-bold ${ruleTab === 'custom' ? 'bg-cyan-500 text-slate-950' : 'bg-slate-800 text-slate-300'}`}
                            >
                                Quick custom test
                            </button>
                        </div>

                        {ruleTab === 'algo1' && (
                            !applyAlgo1 || !result?.algo1 ? (
                                <p className="py-3 text-center text-[11px] text-slate-500">Tick Algo 1 and run the test to see its trades.</p>
                            ) : (
                                <div className="space-y-2">
                                    {algo1Trades.length === 0 ? (
                                        <p className="py-2 text-center text-[11px] text-slate-500">
                                            No Algo 1 trade up to bar {cursor}.
                                            {result.algo1.trades.length === 0 ? ` ${noTradeHint(result, result.rules?.algo1)}` : ' Press Play or scrub forward.'}
                                        </p>
                                    ) : <TradesTable trades={algo1Trades} />}
                                    <EventsTable events={algo1Events} />
                                </div>
                            )
                        )}

                        {ruleTab === 'haHold' && (
                            !applyAlgo2 || !result?.haHold ? (
                                <p className="py-3 text-center text-[11px] text-slate-500">Tick Algo 2 and run the test to see its trades.</p>
                            ) : (
                                <div className="space-y-2">
                                    {algo2Trades.length === 0 ? (
                                        <p className="py-2 text-center text-[11px] text-slate-500">
                                            No Algo 2 trade up to bar {cursor}.
                                            {result.haHold.trades.length === 0 ? ` ${noTradeHint(result, result.rules?.haHold)}` : ' Press Play or scrub forward.'}
                                        </p>
                                    ) : <TradesTable trades={algo2Trades} showPhase />}
                                    <EventsTable events={algo2Events} />
                                </div>
                            )
                        )}

                        {ruleTab === 'custom' && customSim && (
                            <div className="space-y-3">
                                <p className="text-[11px] text-amber-300">
                                    Simplified quick test on closed 1-minute candles. It is not your real algo; use the Algo 1 / Algo 2 tabs for that.
                                </p>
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
                                        <div className={`font-mono font-bold ${pnlClass(customSim.stats.netPnl)}`}>
                                            ₹{customSim.stats.netPnl.toFixed(2)}
                                        </div>
                                    </div>
                                    <div>
                                        <span className="text-slate-400">Trades / Win Rate</span>
                                        <div className="font-mono font-bold text-slate-100">
                                            {customSim.stats.totalTrades} ({customSim.stats.winRate}%)
                                        </div>
                                    </div>
                                    <div>
                                        <span className="text-slate-400">Max Drawdown</span>
                                        <div className="font-mono font-bold text-amber-300">₹{customSim.stats.maxDrawdown.toFixed(2)}</div>
                                    </div>
                                    <div>
                                        <span className="text-slate-400">Open Position</span>
                                        <div className="font-mono font-bold text-cyan-300">
                                            {customSim.openPosition
                                                ? `IN ₹${customSim.openPosition.entryPrice.toFixed(2)} (${customSim.openPosition.unrealizedPnl >= 0 ? '+' : ''}₹${customSim.openPosition.unrealizedPnl.toFixed(2)})`
                                                : 'FLAT'}
                                        </div>
                                    </div>
                                </div>

                                {customSim.trades.length > 0 && (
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
                                                {customSim.trades.slice().reverse().map((t, idx) => (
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
