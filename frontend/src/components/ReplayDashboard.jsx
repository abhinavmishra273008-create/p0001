import { useEffect, useMemo, useRef, useState } from 'react';
import { apiDelete, apiDownload, apiGet, apiPost, apiUpload } from '../lib/api';
import { CandleChart } from './CandleChart';
import { sanitizeCandles } from '../lib/indicators';
import { simulateRuleOnBars } from '../lib/replaySimulator';
import { evaluateHaHoldFromOriginal, inMarketHours } from '../lib/haHoldChartState';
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

/** "NIFTY CE + PE" for a strike rule, else its symbol. */
function ruleName({ id, tradingsymbol, strikeSelection: strike }) {
    if (!strike?.enabled) return tradingsymbol || id;
    return `${strike.underlying} ${strike.optionType === 'BOTH' ? 'CE + PE' : strike.optionType}`;
}

/** CE / PE for the tables, from the contract name. */
const sideOf = (symbol) => /(CE|PE)$/.exec(String(symbol || ''))?.[1] || '';

/** Results of both contracts together, and of each one below. */
function LegStats({ trades }) {
    const sides = [...new Set(trades.map((t) => t.symbol))].sort();
    return (
        <>
            <StatGrid stats={trades.length ? tradeStats(trades) : EMPTY_STATS} />
            {sides.length > 1 && (
                <p className="font-mono text-[11px] text-slate-300">
                    {sides.map((symbol) => {
                        const stats = tradeStats(trades.filter((t) => t.symbol === symbol));
                        return `${sideOf(symbol) || symbol}: ${money(stats.netPnl)} (${stats.totalTrades} trades)`;
                    }).join(' · ')}
                </p>
            )}
        </>
    );
}

function TradesTable({ trades }) {
    if (!trades.length) return null;
    return (
        <div className="max-h-52 overflow-y-auto">
            <table className="w-full text-[11px]">
                <thead>
                    <tr className="text-left text-slate-500 border-b border-slate-800">
                        <th className="py-1 pr-2">Side</th>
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
                            <td className="py-1 pr-2 font-bold" title={t.symbol}>{sideOf(t.symbol)}</td>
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
                                <td className="py-0.5 pr-2 font-bold">{sideOf(e.symbol)}</td>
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

/** The candles of one contract up to the time of the player, with the algo trades made until then. */
function legAtTime(leg, time, { algo1Trades, algo2Trades }) {
    const bars = time == null ? [] : leg.candles.filter((bar) => bar.time <= time);
    const mark = bars.length > 0 ? { time, close: bars[bars.length - 1].close } : null;
    const own = (trades) => tradesAtCursor((trades || []).filter((t) => t.symbol === leg.symbol), mark);
    return { ...leg, bars, close: mark?.close ?? null, algo1Trades: own(algo1Trades), algo2Trades: own(algo2Trades) };
}

const SIDE_TITLE = { CE: 'CALL (CE)', PE: 'PUT (PE)' };

/** One contract: its original chart (with the Algo 1 trades) and its Algo 2 chart. */
function LegCharts({ leg, alone, originalChartType, originalMarkers, showAlgo2, showAlgo2Markers }) {
    // Algo 2 chart: green while the price is above the Initial, red at it or below it. The Initial of a test is only
    // known from its trades: before the first one the candles have their normal Heikin-Ashi colours.
    const algo2Bars = useMemo(() => leg.bars.filter(inMarketHours), [leg]);
    const haHoldEval = useMemo(() => {
        const trades = showAlgo2 ? haHoldChartTrades(leg.algo2Trades) : [];
        return evaluateHaHoldFromOriginal(algo2Bars, { trades, initial: trades[0] && { price: trades[0].buyPrice, at: trades[0].buyTime * 1000 } });
    }, [algo2Bars, leg, showAlgo2]);
    const priceLines = useMemo(() => {
        const level = haHoldEval.entryLevel;
        return level ? [{ price: level, color: '#10b981', lineWidth: 2, lineStyle: 'dashed', title: `Initial ₹${level.toFixed(2)}` }] : [];
    }, [haHoldEval.entryLevel]);
    const [stateText, stateClass] = {
        GREEN: [`GREEN (Initial ₹${Number(haHoldEval.entryLevel).toFixed(2)})`, 'border-emerald-500/40 bg-emerald-500/20 text-emerald-300'],
        RED: [`RED (Initial ₹${Number(haHoldEval.entryLevel).toFixed(2)})`, 'border-rose-500/40 bg-rose-500/20 text-rose-300'],
        AT_COST: ['AT COST', 'border-slate-600 bg-slate-800 text-slate-200']
    }[haHoldEval.state] || ['NO TRADE', 'border-slate-700 bg-slate-900 text-slate-400'];

    return (
        <div data-leg={leg.symbol} className={alone ? 'grid gap-3 xl:col-span-2 xl:grid-cols-2' : 'min-w-0 space-y-3'}>
            <div className={`flex flex-wrap items-center gap-2 text-[11px] ${alone ? 'xl:col-span-2' : ''}`}>
                <strong className={leg.opt === 'PE' ? 'text-rose-300' : 'text-emerald-300'}>{SIDE_TITLE[leg.opt] || 'Chart'}</strong>
                <span className="font-mono text-slate-200">{leg.symbol}</span>
                <span className="font-mono text-slate-100">{leg.close != null ? `Close ₹${Number(leg.close).toFixed(2)}` : 'no price yet'}</span>
                {showAlgo2 && <span className={`rounded-full border px-2 py-0.5 text-[10px] font-bold ${stateClass}`}>Algo 2: {stateText}</span>}
            </div>
            <div className="space-y-1.5 rounded-lg border border-slate-700/80 bg-slate-950/70 p-2">
                <div className="px-1 text-[11px] font-bold text-slate-200">Original Chart</div>
                <CandleChart
                    candles={leg.bars}
                    liveCandle={null}
                    interval="ONE_MINUTE"
                    symbol={leg.symbol}
                    markers={originalMarkers}
                    chartTypeOverride={originalChartType}
                />
            </div>
            <div className="space-y-1.5 rounded-lg border border-cyan-500/30 bg-slate-950/70 p-2">
                <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-[11px]">
                    <span className="font-bold text-cyan-300">Algo 2 Chart <span className="font-normal text-slate-400">(1m Heikin-Ashi)</span></span>
                    <span className="text-[10px] text-emerald-300">Green = above the Initial, red = at it or below it</span>
                </div>
                <CandleChart
                    candles={algo2Bars}
                    liveCandle={null}
                    interval="ONE_MINUTE"
                    symbol={`${leg.symbol} (REPLAY)`}
                    markers={showAlgo2 && showAlgo2Markers ? tradeMarkers(leg.algo2Trades, { label: 'A2' }) : null}
                    priceLines={priceLines}
                    chartTypeOverride="heikin"
                    indicatorOverride={NO_INDICATORS_OVERRIDE}
                    barColorOverrides={haHoldEval.colorByTime}
                />
            </div>
        </div>
    );
}

/** Results of the quick custom test on one contract. */
function CustomResult({ leg, sim }) {
    return (
        <div data-custom={leg.symbol} className="space-y-2">
            <div className="text-[11px] font-bold text-slate-200">{leg.symbol}</div>
            <div className="grid gap-2 sm:grid-cols-4 rounded border border-slate-800 bg-slate-900/60 p-2 text-[11px]">
                <div>
                    <span className="text-slate-400">Net P&amp;L</span>
                    <div className={`font-mono font-bold ${pnlClass(sim.stats.netPnl)}`}>
                        ₹{sim.stats.netPnl.toFixed(2)}
                    </div>
                </div>
                <div>
                    <span className="text-slate-400">Trades / Win Rate</span>
                    <div className="font-mono font-bold text-slate-100">
                        {sim.stats.totalTrades} ({sim.stats.winRate}%)
                    </div>
                </div>
                <div>
                    <span className="text-slate-400">Max Drawdown</span>
                    <div className="font-mono font-bold text-amber-300">₹{sim.stats.maxDrawdown.toFixed(2)}</div>
                </div>
                <div>
                    <span className="text-slate-400">Open Position</span>
                    <div className="font-mono font-bold text-cyan-300">
                        {sim.openPosition
                            ? `IN ₹${sim.openPosition.entryPrice.toFixed(2)} (${sim.openPosition.unrealizedPnl >= 0 ? '+' : ''}₹${sim.openPosition.unrealizedPnl.toFixed(2)})`
                            : 'FLAT'}
                    </div>
                </div>
            </div>

            {sim.trades.length > 0 && (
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
                            {sim.trades.slice().reverse().map((t, idx) => (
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
    );
}

export function ReplayDashboard({ recorderState = null, chosenChart = null }) {
    const [recStatus, setRecStatus] = useState({ displayStatus: 'Stopped', files: [], availableDates: [], availableContracts: [] });
    const [dateFilter, setDateFilter] = useState('');
    const [contractFilter, setContractFilter] = useState('');
    const [busy, setBusy] = useState(false);
    const [msg, setMsg] = useState('');
    const [err, setErr] = useState('');

    // Loaded recording for replay
    const [loaded, setLoaded] = useState(null); // { name, legs: [{ symbol, opt, candles, gaps }] }
    const [shownSymbols, setShownSymbols] = useState([]); // the CE and the PE on the screen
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

    const refreshStatus = async () => {
        try {
            const [recRes, a1Res, a2Res] = await Promise.all([
                apiGet(`/api/recorder/status${chosenChart ? `?chosen=${encodeURIComponent(JSON.stringify(chosenChart))}` : ''}`).catch(() => null),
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
        if (recorderState && typeof recorderState === 'object') setRecStatus((prev) => ({ ...prev, ...recorderState }));
    }, [recorderState]);

    useEffect(() => {
        void refreshStatus();
        const timer = setInterval(() => void refreshStatus(), 5000);
        return () => clearInterval(timer);
    }, []);

    /** Run the real Algo 1 / Algo 2 engines over a recording (paper, on the recorded times). */
    const runBacktest = async () => {
        if (!loaded) return;
        const symbols = shownSymbols;
        if (!applyAlgo1 && !applyAlgo2) {
            setBt({ running: false, result: null, error: 'Tick Algo 1 and/or Algo 2 to test them on this recording.', key: '' });
            return;
        }
        const key = `${loaded.name}|${symbols}|${applyAlgo1 ? selectedAlgo1Id : '-'}|${applyAlgo2 ? selectedAlgo2Id : '-'}`;
        const seq = btSeqRef.current + 1;
        btSeqRef.current = seq;
        setBt((prev) => ({ ...prev, running: true, error: '' }));
        try {
            const res = await apiPost('/api/recorder/backtest', {
                name: loaded.name,
                symbols,
                algo1RuleId: applyAlgo1 ? selectedAlgo1Id : null,
                haHoldRuleId: applyAlgo2 ? selectedAlgo2Id : null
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

    const loadRecording = async (name) => {
        setBusy(true);
        setPlaying(false);
        setErr('');
        setMsg('');
        try {
            const res = await apiGet(`/api/recorder/file/ticks/${encodeURIComponent(name)}`);
            const all = (res?.legs || [])
                .map((leg) => ({ ...leg, candles: sanitizeCandles(leg.candles || []) }))
                .filter((leg) => leg.candles.length > 0);
            if (all.length === 0) {
                throw new Error('Recording contains no valid candles.');
            }
            // The strike with the most prices; the others can be picked when the strike changed that day.
            const pair = ['CE', 'PE'].map((side) => {
                const choices = all.filter((leg) => leg.opt === side);
                return choices.find((leg) => leg.strike === all[0].strike) || choices[0];
            }).filter(Boolean);
            const symbols = (pair.length > 0 ? pair : all.slice(0, 1)).map((leg) => leg.symbol);
            const file = { name, legs: all };
            btSeqRef.current += 1; // a run on the recording before this one no longer counts
            setLoaded(file);
            setShownSymbols(symbols);
            setBt({ running: false, result: null, error: '', key: '' });
            setCursor(20);
            setMsg(`Loaded ${symbols.join(' + ')}.`);
        } catch (e) {
            setErr(e instanceof Error ? e.message : 'Failed to load recording');
        } finally {
            setBusy(false);
        }
    };

    const deleteRecording = async (name) => {
        if (!window.confirm(`Delete the recording ${name}? This cannot be undone.`)) return;
        setBusy(true);
        setErr('');
        try {
            await apiDelete(`/api/recorder/file/ticks/${encodeURIComponent(name)}`);
            if (loaded?.name === name) {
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

    const shareRecording = async (name) => {
        setBusy(true);
        setErr('');
        setMsg('');
        try {
            await apiDownload(`/api/recorder/share/${encodeURIComponent(name)}`, `${name}.gz`);
            setMsg(`${name}.gz is in your downloads. Send this file; the other person adds it with "Add a recording" in the Replay Lab.`);
        } catch (e) {
            setErr(e instanceof Error ? e.message : 'The recording could not be downloaded');
        } finally {
            setBusy(false);
        }
    };

    const addRecording = async (file) => {
        if (!file) return;
        setBusy(true);
        setErr('');
        setMsg('');
        try {
            await apiUpload('/api/recorder/import', file);
            setMsg('Recording added. Press "Load & Replay" here, or choose Recording at the top to run Algo 1 and Algo 2 on it.');
            await refreshStatus();
        } catch (e) {
            setErr(e instanceof Error ? e.message : 'The recording could not be added');
        } finally {
            setBusy(false);
        }
    };

    const toggleRecording = async () => {
        const stopping = recStatus.recording;
        setBusy(true);
        setErr('');
        setMsg('');
        try {
            const res = await (stopping ? apiPost('/api/recorder/stop', {}) : apiPost('/api/recorder/start', { chosen: chosenChart }));
            setRecStatus((prev) => ({ ...prev, ...res }));
            if (!stopping) setMsg('Recording started. It runs until you press Stop, at the latest until 15:40 IST.');
            else if (res.lastStop?.ticks > 0) setMsg(`Recording saved: ${res.lastStop.ticks.toLocaleString('en-IN')} prices. Press "Load & Replay" to play it.`);
            else setErr('No price came during this recording, so nothing was saved.');
            await refreshStatus();
        } catch (e) {
            setErr(e instanceof Error ? e.message : 'The recording could not be started or stopped');
        } finally {
            setBusy(false);
        }
    };

    const legsShown = useMemo(
        () => shownSymbols.map((symbol) => loaded?.legs.find((leg) => leg.symbol === symbol)).filter(Boolean),
        [loaded, shownSymbols]
    );
    // One timeline for both contracts: every minute in which one of them had a price.
    const times = useMemo(
        () => [...new Set(legsShown.flatMap((leg) => leg.candles.map((bar) => bar.time)))].sort((a, b) => a - b),
        [legsShown]
    );
    const barCount = times.length;
    const position = Math.min(cursor, barCount);

    // Playback timer
    useEffect(() => {
        if (!playing || !barCount) return undefined;
        const delay = SPEEDS[speedIdx]?.ms || 200;
        playTimerRef.current = setInterval(() => {
            setCursor((curr) => {
                if (curr >= barCount) {
                    setPlaying(false);
                    return barCount;
                }
                return curr + 1;
            });
        }, delay);
        return () => clearInterval(playTimerRef.current);
    }, [playing, speedIdx, barCount]);

    const currentTime = position > 0 ? times[position - 1] : null;
    const result = bt.result;
    const currentKey = loaded ? `${loaded.name}|${shownSymbols}|${applyAlgo1 ? selectedAlgo1Id : '-'}|${applyAlgo2 ? selectedAlgo2Id : '-'}` : '';
    const resultStale = Boolean(result) && bt.key !== currentKey;

    // Both contracts and the real engine results up to the playback cursor
    const legs = useMemo(() => legsShown.map((leg) => legAtTime(leg, currentTime, {
        algo1Trades: applyAlgo1 ? result?.algo1?.trades : [],
        algo2Trades: applyAlgo2 ? result?.haHold?.trades : []
    })), [legsShown, currentTime, applyAlgo1, applyAlgo2, result]);
    const [algo1Trades, algo2Trades] = useMemo(() => ['algo1Trades', 'algo2Trades'].map(
        (key) => legs.flatMap((leg) => leg[key]).sort((a, b) => a.entryAt - b.entryAt)
    ), [legs]);
    const [algo1Events, algo2Events] = useMemo(() => {
        const bar = currentTime == null ? null : { time: currentTime };
        return [eventsAtCursor(result?.algo1?.events || [], bar), eventsAtCursor(result?.haHold?.events || [], bar)];
    }, [result, currentTime]);

    const filteredFiles = useMemo(() => {
        const list = Array.isArray(recStatus.files) ? recStatus.files : [];
        return list.filter((f) => {
            if (dateFilter && f.date !== dateFilter) return false;
            if (contractFilter && !f.contracts.includes(contractFilter)) return false;
            return true;
        });
    }, [recStatus.files, dateFilter, contractFilter]);

    const { keepAwake } = recStatus;
    const displayStatus = recStatus.displayStatus || (recStatus.recording ? 'Recording' : 'Stopped');

    // Quick custom tester (simplified, not the real algo)
    const customSims = useMemo(
        () => (ruleTab === 'custom' ? legs.map((leg) => simulateRuleOnBars(leg.bars, ruleCfg)) : null),
        [ruleTab, legs, ruleCfg]
    );

    const originalMarkers = (leg, idx) => {
        if (customSims) return ruleCfg.showMarkersOnOriginal ? customSims[idx]?.markers || null : null;
        return applyAlgo1 ? tradeMarkers(leg.algo1Trades, { label: 'A1', buyColor: '#f59e0b' }) : null;
    };

    const pickContract = (side, symbol) => {
        const symbols = shownSymbols.map((shown) => (loaded.legs.find((leg) => leg.symbol === shown)?.opt === side ? symbol : shown));
        setShownSymbols(symbols);
    };

    return (
        <section className="panel space-y-4">
            {/* Header & Recorder Controls */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
                <div>
                    <h2 className="text-sm font-bold text-slate-100">Chart Recorder &amp; Replay Lab</h2>
                    <p className="text-[11px] text-slate-400">
                        Press Start to record the live prices of the chart chosen on the Algo 2 screen (no need to save the rule), and Stop to end (at the latest 15:40 IST). Play the recording any time and test your real Algo 1 and Algo 2 rules on it in paper mode.
                    </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        disabled={busy}
                        onClick={() => void toggleRecording()}
                        className={`rounded px-3 py-1.5 text-xs font-bold disabled:opacity-50 ${recStatus.recording ? 'bg-rose-500 text-white hover:bg-rose-400' : 'bg-emerald-500 text-slate-950 hover:bg-emerald-400'}`}
                    >
                        {recStatus.recording ? '■ Stop recording' : '● Start recording'}
                    </button>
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
                </div>
            </div>

            {recStatus.recording ? (
                <div className="rounded-lg border border-rose-500/30 bg-rose-950/20 px-3 py-2 text-[11px] text-rose-100">
                    Status: <strong>{displayStatus}</strong> since {formatIstMs(recStatus.startedAt)} IST · {recStatus.contracts?.length ? [...recStatus.contracts.map((c) => c.symbol), ...(recStatus.indexes || [])].join(' + ') : 'waiting for the strike of Algo 2 (no index price yet)'} · {Number(recStatus.recordedTicks || 0).toLocaleString('en-IN')} prices saved
                    {Number(recStatus.gapsLogged) > 0 ? ` · ${recStatus.gapsLogged} gap(s) logged (no fake data)` : ''}
                </div>
            ) : recStatus.toRecord && (
                <p className="text-[11px] text-slate-400">
                    {recStatus.toRecord.problem
                        || `Start will record: ${(recStatus.toRecord.contracts.length > 0 ? [...recStatus.toRecord.contracts.map((c) => c.symbol), ...(recStatus.toRecord.indexes || [])].join(' + ') : '') || 'the strike chosen on the Algo 2 screen, as soon as the index price is known'}`}
                </p>
            )}

            {keepAwake?.wanted && keepAwake.onBattery && (
                <p className="rounded-lg border border-amber-500/40 bg-amber-950/40 px-3 py-2 text-xs text-amber-200">
                    The computer runs on battery{keepAwake.percent != null ? ` (${keepAwake.percent} %)` : ''}. Windows may put it to sleep, and then nothing is recorded and no stop loss is watched. Plug it in and keep the lid open.
                </p>
            )}
            {keepAwake?.wanted && keepAwake.error && (
                <p className="rounded-lg border border-amber-500/40 bg-amber-950/40 px-3 py-2 text-xs text-amber-200">
                    The app cannot keep the computer awake ({keepAwake.error}). Switch off sleep in the Windows settings.
                </p>
            )}
            {keepAwake?.awake && !keepAwake.onBattery && (
                <p className="text-[11px] text-slate-500">The computer is kept awake. Closing the lid can still put it to sleep.</p>
            )}

            {recStatus.lastError && (
                <p className="rounded-lg border border-amber-500/40 bg-amber-950/40 px-3 py-2 text-xs text-amber-200">
                    Recorder write warning ({recStatus.errors} error{recStatus.errors === 1 ? '' : 's'}): {recStatus.lastError}
                </p>
            )}
            {err && <p className="rounded-lg border border-rose-500/30 bg-rose-950/30 px-3 py-2 text-xs text-rose-300">{err}</p>}
            {msg && <p className="rounded-lg border border-emerald-500/30 bg-emerald-950/30 px-3 py-2 text-xs text-emerald-300">{msg}</p>}

            {/* Saved Recordings List */}
            <div className="text-xs">
                <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/60 p-3">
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
                            <label className={`cursor-pointer rounded bg-cyan-500/20 px-2 py-0.5 text-[11px] font-bold text-cyan-300 hover:bg-cyan-500/30 ${busy ? 'pointer-events-none opacity-50' : ''}`}>
                                + Add a recording
                                <input
                                    type="file"
                                    accept=".gz,.jsonl"
                                    disabled={busy}
                                    className="sr-only"
                                    onChange={(e) => {
                                        const [file] = e.target.files;
                                        e.target.value = ''; // the same file can be chosen again
                                        void addRecording(file);
                                    }}
                                />
                            </label>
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
                            No recordings here yet. Press "Start recording" while the market is open.
                        </p>
                    ) : (
                        <div className="max-h-40 overflow-y-auto divide-y divide-slate-800/70 rounded border border-slate-800/80">
                            {filteredFiles.map((f) => {
                                const active = loaded?.name === f.name;
                                return (
                                    <div key={f.name} className={`flex items-center justify-between gap-2 px-2.5 py-1.5 ${active ? 'bg-cyan-950/30' : ''}`}>
                                        <div className="min-w-0 flex-1">
                                            <div className="truncate font-mono text-[11px] font-semibold text-slate-100">{f.contracts.join(' + ')}</div>
                                            <div className="text-[10px] text-slate-400">
                                                {f.date || '—'}{f.time ? ` · started ${f.time} IST` : ''} · {formatSize(f.sizeBytes)}{f.name === recStatus.file ? ' · recording now' : ''}
                                            </div>
                                        </div>
                                        <div className="flex items-center gap-1.5">
                                            <button
                                                type="button"
                                                disabled={busy}
                                                onClick={() => void loadRecording(f.name)}
                                                className={`rounded px-2.5 py-1 text-[10px] font-bold ${active ? 'bg-emerald-500 text-slate-950' : 'bg-cyan-500/20 text-cyan-300 hover:bg-cyan-500/30'}`}
                                            >
                                                {active ? 'Loaded' : 'Load & Replay'}
                                            </button>
                                            <button
                                                type="button"
                                                disabled={busy || f.name === recStatus.file}
                                                onClick={() => void shareRecording(f.name)}
                                                title="Download this recording to send it to somebody"
                                                className="rounded bg-slate-800 px-2 py-1 text-[10px] font-bold text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                                            >
                                                Download
                                            </button>
                                            <button
                                                type="button"
                                                disabled={busy}
                                                onClick={() => void deleteRecording(f.name)}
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
                            <span className="font-mono text-[11px] text-slate-300">
                                Bar {position} / {barCount}
                            </span>
                            {currentTime != null && <span className="font-mono text-[11px] text-amber-300">{formatIst(currentTime)} IST</span>}
                            {['CE', 'PE'].map((side) => {
                                const choices = loaded.legs.filter((leg) => leg.opt === side);
                                if (choices.length < 2) return null;
                                return (
                                    <select
                                        key={side}
                                        title={`${side} contract`}
                                        value={shownSymbols.find((symbol) => choices.some((leg) => leg.symbol === symbol))}
                                        onChange={(e) => pickContract(side, e.target.value)}
                                        disabled={bt.running}
                                        className="rounded border border-slate-700 bg-slate-950 px-2 py-0.5 text-[11px] text-slate-100"
                                    >
                                        {choices.map((leg) => (
                                            <option key={leg.symbol} value={leg.symbol}>
                                                {leg.symbol} ({formatIst(leg.candles[0].time).slice(0, 5)}–{formatIst(leg.candles[leg.candles.length - 1].time).slice(0, 5)})
                                            </option>
                                        ))}
                                    </select>
                                );
                            })}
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
                                onClick={() => { setPlaying(false); setCursor(Math.max(1, position - 1)); }}
                                className="rounded bg-slate-800 hover:bg-slate-700 px-2 py-1 font-semibold text-slate-200"
                            >
                                ◀ -1
                            </button>
                            <button
                                type="button"
                                onClick={() => {
                                    if (position >= barCount) setCursor(1);
                                    setPlaying((p) => !p);
                                }}
                                className={`rounded px-3 py-1 font-bold ${playing ? 'bg-amber-500 text-slate-950' : 'bg-emerald-500 text-slate-950'}`}
                            >
                                {playing ? '⏸ Pause' : '▶ Play'}
                            </button>
                            <button
                                type="button"
                                onClick={() => { setPlaying(false); setCursor(Math.min(barCount, position + 1)); }}
                                className="rounded bg-slate-800 hover:bg-slate-700 px-2 py-1 font-semibold text-slate-200"
                            >
                                +1 ▶
                            </button>
                            <button
                                type="button"
                                onClick={() => { setPlaying(false); setCursor(barCount); }}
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
                        max={barCount}
                        value={position}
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
                                <span className="text-cyan-300">Running your algos on this recording… (a full day takes a few seconds)</span>
                            ) : result ? (
                                <span>
                                    Tested with the <strong>real Algo 1 / Algo 2 engines</strong> on {result.day} ({istHm(result.from)}–{istHm(result.until)} IST, {Number(result.ticks).toLocaleString('en-IN')} ticks, lot size {result.legs[0].lotSize})
                                    {result.legs.some((leg) => leg.seededBars) ? `, ${result.legs.map((leg) => leg.seededBars).join(' + ')} earlier candles as history` : ''}. Each algo runs alone, paper mode, with your current risk settings.
                                    {result.rules?.algo1?.signalSource === 'SPOT' && result.algo1 ? ' Your Algo 1 rule reads the index; the recording has only the options, so here it is tested on their own candles.' : ''}
                                    {resultStale && <span className="ml-1 text-amber-300">Selection changed: run again.</span>}
                                </span>
                            ) : (
                                <span className="text-slate-400">Pick the rules below and run them on this recording.</span>
                            )}
                            {bt.error && <div className="mt-1 text-rose-300">{bt.error}</div>}
                        </div>
                        <button
                            type="button"
                            disabled={bt.running}
                            onClick={() => void runBacktest()}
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
                                    Algo 1 (markers on the Original Charts)
                                </label>
                                <select
                                    value={selectedAlgo1Id}
                                    onChange={(e) => setSelectedAlgo1Id(e.target.value)}
                                    disabled={!applyAlgo1 || bt.running}
                                    className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-[11px] text-slate-100 disabled:opacity-50"
                                >
                                    <option value="default">Default rule (green candle in, red candle out)</option>
                                    {algo1Rules.map((r) => (
                                        <option key={r.id} value={r.id}>
                                            Saved: {ruleName(r)} ({r.chartType || 'candle'}, {r.entryTrigger?.mode})
                                        </option>
                                    ))}
                                </select>
                            </div>
                            {applyAlgo1 && result?.algo1 ? <LegStats trades={algo1Trades} /> : (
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
                                    Algo 2 – HA Hold (on the Algo 2 Charts)
                                </label>
                                <select
                                    value={selectedAlgo2Id}
                                    onChange={(e) => setSelectedAlgo2Id(e.target.value)}
                                    disabled={!applyAlgo2 || bt.running}
                                    className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-[11px] text-slate-100 disabled:opacity-50"
                                >
                                    <option value="default">Default HA Hold rule</option>
                                    {algo2Rules.map((r) => (
                                        <option key={r.id} value={r.id}>
                                            Saved: {ruleName(r)} ({r.lots || 1} lot)
                                        </option>
                                    ))}
                                </select>
                            </div>
                            {applyAlgo2 && result?.haHold ? <LegStats trades={algo2Trades} /> : (
                                <p className="text-[11px] text-slate-500">{applyAlgo2 ? 'Not tested yet.' : 'Off.'}</p>
                            )}
                        </div>
                    </div>

                    {legsShown.some((leg) => leg.gaps?.length > 0) && (
                        <div className="rounded-lg border border-amber-500/40 bg-amber-950/30 px-3 py-1.5 text-[11px] text-amber-200">
                            Times without prices in this recording (nothing is made up): {legsShown.map((leg) => `${leg.opt || leg.symbol} ${leg.gaps?.length || 0}`).join(', ')}
                        </div>
                    )}

                    <div className="flex flex-wrap items-center justify-end gap-3 text-[10px]">
                        <div className="flex items-center gap-1">
                            <span className="text-slate-400">Original Chart:</span>
                            {[['candle', 'Candles'], ['heikin', 'Raw HA']].map(([type, label]) => (
                                <button
                                    key={type}
                                    type="button"
                                    onClick={() => setOriginalChartType(type)}
                                    className={`rounded px-2 py-0.5 font-semibold ${originalChartType === type ? 'bg-slate-200 text-slate-950' : 'bg-slate-800 text-slate-300'}`}
                                >
                                    {label}
                                </button>
                            ))}
                        </div>
                        <label className="flex items-center gap-1 text-slate-300">
                            <input
                                type="checkbox"
                                checked={showAlgo2Markers}
                                onChange={(e) => setShowAlgo2Markers(e.target.checked)}
                                className="accent-cyan-400"
                            />
                            A2 Markers
                        </label>
                    </div>

                    {/* CE and PE side by side, at the same time */}
                    <div className="grid gap-3 xl:grid-cols-2">
                        {legs.map((leg, idx) => (
                            <LegCharts
                                key={leg.symbol}
                                leg={leg}
                                alone={legs.length === 1}
                                originalChartType={originalChartType}
                                originalMarkers={originalMarkers(leg, idx)}
                                showAlgo2={applyAlgo2}
                                showAlgo2Markers={showAlgo2Markers}
                            />
                        ))}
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
                                            No Algo 1 trade up to bar {position}.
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
                                            No Algo 2 trade up to bar {position}.
                                            {result.haHold.trades.length === 0 ? ` ${noTradeHint(result, result.rules?.haHold)}` : ' Press Play or scrub forward.'}
                                        </p>
                                    ) : <TradesTable trades={algo2Trades} />}
                                    <EventsTable events={algo2Events} />
                                </div>
                            )
                        )}

                        {ruleTab === 'custom' && customSims && (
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

                                {legs.map((leg, idx) => <CustomResult key={leg.symbol} leg={leg} sim={customSims[idx]} />)}
                            </div>
                        )}
                    </div>
                </div>
            )}
        </section>
    );
}
