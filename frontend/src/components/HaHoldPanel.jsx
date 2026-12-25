import { useEffect, useMemo, useRef, useState } from 'react';
import { apiDelete, apiGet, apiPost } from '../lib/api';
import { notesOf } from './AlgoAutomationPanel';
import { CandleChart } from './CandleChart';
import { INTERVAL_SECONDS, applyTickToBar, bucketTime, mergeLiveCandle, sanitizeCandles } from '../lib/indicators';
import { evaluateHaHoldFromOriginal, haHoldTradesForSymbol } from '../lib/haHoldChartState';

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

const DEFAULT_RULE = {
    id: 'ha-hold-default',
    enabled: false,
    lots: 1,
    signalSource: 'CONTRACT',
    chartType: 'candle',
    symboltoken: '',
    exchange: 'NSE',
    tradingsymbol: '',
    timeframe: 'ONE_MINUTE',
    maxEntriesPerDay: '',
    allowSameCandleReentry: false,
    reentryDelaySec: '',
    entryFilters: [],
    filterBar: 'auto',
    strikeSelection: {
        enabled: false,
        underlying: 'NIFTY',
        expiry: '',
        optionType: 'BOTH',
        mode: 'ATM_OFFSET',
        moneyness: 'ATM',
        targetDelta: 0.5,
        strikePrice: 0
    },
    schedule: { startTime: '09:15', noNewEntryAfter: '14:00', squareOffTime: '15:15', squareOffAtEndTime: false },
    entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0 },
    haHold: {
        // null = not chosen yet: a rule is saved with a stop, or with a clear "no stop".
        initialStopEnabled: null,
        stopBufferPts: '',
        targetPts: 0
    }
};

const DEFAULT_STRATEGY_RISK = {
    ctc_enabled: true,
    ctc_trigger_points: 0,
    ctc_lock_points: 0,
    universal_profit_mode: 'AMOUNT',
    universal_profit_value: 0
};

const FALLBACK_UNDERLYINGS = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX'];
const MONEYNESS_OPTIONS = ['ITM5', 'ITM4', 'ITM3', 'ITM2', 'ITM1', 'ATM', 'OTM1', 'OTM2', 'OTM3', 'OTM4', 'OTM5'];

const sameSym = (a, b) => String(a || '').toUpperCase() === String(b || '').toUpperCase();
const formatTime = (ms) => new Date(ms).toLocaleTimeString('en-IN', { hour12: false, timeZone: 'Asia/Kolkata' });

function makeRuleId(prefix = 'ha-hold') {
    const clean = String(prefix || 'ha-hold').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'ha-hold';
    return `${clean}-${Date.now().toString(36).slice(-4)}`;
}

function describeRule(item) {
    if (item?.strikeSelection?.enabled) {
        const s = item.strikeSelection;
        const strikePart = s.mode === 'DELTA'
            ? `Δ${s.targetDelta}`
            : (s.mode === 'EXACT_STRIKE' && s.strikePrice ? `${s.strikePrice}` : s.moneyness);
        const optLabel = s.optionType === 'BOTH' ? 'CE+PE' : s.optionType;
        return `${s.underlying} ${optLabel} (${strikePart})`;
    }
    return item?.tradingsymbol || item?.id || 'Unconfigured HA Hold Rule';
}

function Algo2ContractPane({
    title,
    accentClass = 'text-cyan-300',
    borderClass = 'border-cyan-500/30',
    symbol,
    token,
    exchange,
    feedState,
    ticks,
    subscribeChart,
    unsubscribeChart,
    addCandleListener,
    trades = [],
    showOriginal = false
}) {
    const [candles, setCandles] = useState([]);
    const [liveCandle, setLiveCandle] = useState(null);
    const [notice, setNotice] = useState('');
    const [originalChartType, setOriginalChartType] = useState('candle');
    const prevSymbolRef = useRef(null);
    const symbolTick = symbol ? ticks?.[symbol] ?? null : null;

    useEffect(() => {
        if (!symbol || !subscribeChart || !addCandleListener) {
            prevSymbolRef.current = null;
            setCandles([]);
            setLiveCandle(null);
            setNotice('');
            return undefined;
        }
        const same = sameSym(prevSymbolRef.current, symbol);
        prevSymbolRef.current = symbol;
        subscribeChart(symbol, 'ONE_MINUTE', { exchange: exchange || undefined, symboltoken: token || undefined });
        if (!same) {
            setCandles([]);
            setLiveCandle(null);
            setNotice(`Loading 1m candles for ${symbol}…`);
        }

        let alive = true;
        const removeListener = addCandleListener((event) => {
            if (!sameSym(event.symbol, symbol) || event.interval !== 'ONE_MINUTE') return;
            if (event.type === 'candle:update' || event.type === 'candle:final' || event.type === 'chart:update') {
                setNotice('');
                if (event.type === 'candle:final') {
                    setCandles((prev) => mergeLiveCandle(prev, event.candle, 60));
                }
                if (event.candle) setLiveCandle(event.candle);
            } else if (event.type === 'chart:init' || event.type === 'chart:reconciled') {
                if (!alive) return;
                if (Array.isArray(event.candles) && event.candles.length > 0) {
                    setCandles(sanitizeCandles(event.candles));
                    setLiveCandle(null);
                    setNotice('');
                } else {
                    setNotice(event.message || '');
                }
            }
        });
        return () => {
            alive = false;
            unsubscribeChart?.(symbol, 'ONE_MINUTE');
            removeListener();
        };
    }, [symbol, token, exchange, subscribeChart, unsubscribeChart, addCandleListener]);

    useEffect(() => {
        if (!symbol) return;
        const raw = symbolTick?.tick || symbolTick;
        const ltp = Number(raw?.ltp || 0);
        if (!(ltp > 0) || symbolTick?.stale) return;
        const bucket = bucketTime(raw.exchangeTimestamp || Date.now(), 'ONE_MINUTE');
        setLiveCandle((prev) => {
            if (prev && bucket > prev.time) {
                const closed = prev;
                queueMicrotask(() => setCandles((rows) => mergeLiveCandle(rows, closed, INTERVAL_SECONDS.ONE_MINUTE)));
            }
            return applyTickToBar(prev, ltp, bucket);
        });
    }, [symbolTick, symbol]);

    const originalBars = useMemo(
        () => mergeLiveCandle(candles, liveCandle, INTERVAL_SECONDS.ONE_MINUTE),
        [candles, liveCandle]
    );

    const ltp = Number(symbolTick?.tick?.ltp ?? symbolTick?.ltp ?? liveCandle?.close ?? 0);

    const haHoldEval = useMemo(
        () => evaluateHaHoldFromOriginal(originalBars, { trades, liveLtp: ltp > 0 ? ltp : null }),
        [originalBars, trades, ltp]
    );

    const priceLines = useMemo(() => {
        const level = Number(haHoldEval.entryLevel) > 0
            ? Number(haHoldEval.entryLevel)
            : (trades.length > 0 ? Number(trades[trades.length - 1]?.buyPrice || 0) : 0);
        if (level > 0) {
            return [{
                price: level,
                color: '#10b981',
                lineWidth: 2,
                lineStyle: 'dashed',
                title: `Entry ₹${level.toFixed(2)}`
            }];
        }
        return [];
    }, [haHoldEval.entryLevel, trades]);

    if (!symbol) {
        return (
            <div className="rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-8 text-center text-xs text-slate-400">
                {title}: select a strike or symbol below.
            </div>
        );
    }

    return (
        <div className={`space-y-2 rounded-lg border ${borderClass} bg-slate-950/70 p-2.5`}>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                    <span className={`font-bold ${accentClass}`}>{title}</span>
                    <strong className="text-slate-100">{symbol}</strong>
                    {haHoldEval.state === 'GREEN' ? (
                        <span className="rounded-full border border-emerald-500/40 bg-emerald-500/20 px-2 py-0.5 text-[10px] font-bold text-emerald-300">
                            GREEN · Entry ₹{Number(haHoldEval.entryLevel).toFixed(2)}
                        </span>
                    ) : haHoldEval.state === 'RED' ? (
                        <span className="rounded-full border border-rose-500/40 bg-rose-500/20 px-2 py-0.5 text-[10px] font-bold text-rose-300">
                            RED · Entry ₹{Number(haHoldEval.entryLevel).toFixed(2)}
                        </span>
                    ) : haHoldEval.state === 'AT_COST' ? (
                        <span className="rounded-full border border-slate-600 bg-slate-800 px-2 py-0.5 text-[10px] font-bold text-slate-200">
                            AT COST · Entry ₹{Number(haHoldEval.entryLevel).toFixed(2)}
                        </span>
                    ) : (
                        <span className="rounded-full border border-slate-700 bg-slate-900 px-2 py-0.5 text-[10px] text-slate-400">
                            WAITING FOR ENTRY
                        </span>
                    )}
                    {ltp > 0 && <span className="text-[11px] font-mono text-slate-300">LTP ₹{ltp.toFixed(2)}</span>}
                </div>
                <span className="inline-flex items-center gap-1.5 text-[10px] text-emerald-300">
                    <span className="inline-block h-2 w-2 rounded-full bg-emerald-400" />
                    {haHoldEval.side === 'SELL' ? 'Heikin-Ashi · green = below the cost (short in profit), red = above it' : 'Heikin-Ashi · green = above the cost, red = below it'}
                </span>
            </div>

            <div className={showOriginal ? 'grid gap-3 xl:grid-cols-2' : ''}>
                <div className="space-y-1">
                    <CandleChart
                        candles={candles}
                        liveCandle={liveCandle}
                        interval="ONE_MINUTE"
                        feedState={feedState}
                        symbol={symbol}
                        notice={notice}
                        priceLines={priceLines}
                        chartTypeOverride="heikin"
                        indicatorOverride={NO_INDICATORS_OVERRIDE}
                        barColorOverrides={haHoldEval.colorByTime}
                    />
                </div>
                {showOriginal && (
                    <div className="space-y-1.5 rounded-lg border border-slate-700/80 bg-slate-950/70 p-2">
                        <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-[11px]">
                            <span className="font-bold text-slate-200">Original Chart <span className="font-normal text-slate-400">(Unmodified)</span></span>
                            <div className="flex items-center gap-1 text-[10px]">
                                <button
                                    type="button"
                                    onClick={() => setOriginalChartType('candle')}
                                    className={`rounded px-2 py-0.5 font-semibold ${originalChartType === 'candle' ? 'bg-slate-200 text-slate-950' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'}`}
                                >
                                    Candles
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setOriginalChartType('heikin')}
                                    className={`rounded px-2 py-0.5 font-semibold ${originalChartType === 'heikin' ? 'bg-slate-200 text-slate-950' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'}`}
                                >
                                    Raw HA
                                </button>
                            </div>
                        </div>
                        <CandleChart
                            candles={candles}
                            liveCandle={liveCandle}
                            interval="ONE_MINUTE"
                            feedState={feedState}
                            symbol={symbol}
                            notice={notice}
                            chartTypeOverride={originalChartType}
                        />
                    </div>
                )}
            </div>
        </div>
    );
}

function HaHoldLiveChart({
    symbol,
    token,
    exchange,
    feedState,
    ticks,
    subscribeChart,
    unsubscribeChart,
    addCandleListener,
    trades = []
}) {
    return (
        <Algo2ContractPane
            title="Algo 2 Chart"
            symbol={symbol}
            token={token}
            exchange={exchange}
            feedState={feedState}
            ticks={ticks}
            subscribeChart={subscribeChart}
            unsubscribeChart={unsubscribeChart}
            addCandleListener={addCandleListener}
            trades={trades}
            showOriginal
        />
    );
}

export function HaHoldPanel({
    selectedSymbol = '',
    feedState = null,
    ticks = {},
    subscribeChart,
    unsubscribeChart,
    addCandleListener
}) {
    const [status, setStatus] = useState({
        strategyId: 'haHold',
        enabled: false,
        masterEnabled: false,
        activeRuleCount: 0,
        stopAll: false,
        ruleStates: {},
        legContracts: {},
        spotInstruments: {},
        entriesToday: {},
        tradeLog: [],
        holdRanges: [],
        activeEntries: {},
        settings: { allowSameContractAcrossStrategies: false, risk: DEFAULT_STRATEGY_RISK },
        rules: [],
        risk: null
    });
    const [rule, setRule] = useState({ ...DEFAULT_RULE, tradingsymbol: selectedSymbol });
    const [strategySettings, setStrategySettings] = useState({
        allowSameContractAcrossStrategies: false,
        risk: { ...DEFAULT_STRATEGY_RISK }
    });
    const [underlyings, setUnderlyings] = useState(FALLBACK_UNDERLYINGS);
    const [expiries, setExpiries] = useState([]);
    const [suggestions, setSuggestions] = useState([]);
    const [resolvedContracts, setResolvedContracts] = useState(null);
    const [resolvedStrike, setResolvedStrike] = useState(null);
    const [chainData, setChainData] = useState(null);
    const [chainLoading, setChainLoading] = useState(false);
    const [showOptionChain, setShowOptionChain] = useState(true);
    const [selectedChartLeg, setSelectedChartLeg] = useState('BOTH');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [savedMsg, setSavedMsg] = useState('');
    const dirtyRef = useRef(false);
    // Counts the edits: an answer of the backend must not replace what was typed after the question.
    const editsRef = useRef(0);
    const settingsDirtyRef = useRef(false);
    const initializedRef = useRef(false);

    const applyStoredRule = (stored) => {
        if (!stored) return;
        setRule({
            ...DEFAULT_RULE,
            ...stored,
            signalSource: 'CONTRACT',
            chartType: 'candle',
            timeframe: 'ONE_MINUTE',
            maxEntriesPerDay: stored.maxEntriesPerDay ?? '',
            reentryDelaySec: stored.reentryDelaySec ?? '',
            strikeSelection: { ...DEFAULT_RULE.strikeSelection, ...(stored.strikeSelection || {}) },
            schedule: { ...DEFAULT_RULE.schedule, ...(stored.schedule || {}) },
            entryTrigger: { ...DEFAULT_RULE.entryTrigger, ...(stored.entryTrigger || {}) },
            haHold: {
                // Saved without points and without a clear "no stop": still to be chosen.
                initialStopEnabled: stored.haHold?.initialStopEnabled === false ? false : (stored.haHold?.stopBufferPts != null ? true : null),
                stopBufferPts: stored.haHold?.stopBufferPts ?? '',
                targetPts: stored.haHold?.targetPts ?? 0
            }
        });
    };

    const refresh = async (forceSyncRuleId = null) => {
        try {
            const next = await apiGet('/api/ha-hold/status');
            setStatus(next);
            if (!settingsDirtyRef.current && next?.settings) {
                setStrategySettings({
                    allowSameContractAcrossStrategies: Boolean(next.settings.allowSameContractAcrossStrategies),
                    risk: { ...DEFAULT_STRATEGY_RISK, ...(next.settings.risk || {}) }
                });
            }
            const list = Array.isArray(next.rules) ? next.rules : [];
            if (forceSyncRuleId) {
                const match = list.find((r) => r.id === forceSyncRuleId);
                if (match) {
                    applyStoredRule(match);
                    initializedRef.current = true;
                    dirtyRef.current = false;
                }
            } else if (!initializedRef.current && !dirtyRef.current && list.length > 0) {
                applyStoredRule(list.find((r) => r.enabled) || list[0]);
                initializedRef.current = true;
            }
        } catch {
            // keep last known status
        }
    };

    useEffect(() => {
        void apiGet('/api/options/underlyings')
            .then((res) => { if (res?.ok && Array.isArray(res.data) && res.data.length) setUnderlyings(res.data); })
            .catch(() => {});
        void refresh();
        const timer = setInterval(() => void refresh(null), 3000);
        return () => clearInterval(timer);
    }, []);

    useEffect(() => {
        if (!addCandleListener) return undefined;
        return addCandleListener((event) => {
            if (event?.type !== 'haHold:status') return;
            setStatus((prev) => ({ ...prev, ...event }));
        });
    }, [addCandleListener]);

    useEffect(() => {
        const target = rule.strikeSelection?.underlying;
        if (!rule.strikeSelection?.enabled || !target) {
            setExpiries([]);
            return undefined;
        }
        let active = true;
        void apiGet(`/api/options/expiries?underlying=${encodeURIComponent(target)}`)
            .then((res) => { if (active) setExpiries(Array.isArray(res?.data) ? res.data : []); })
            .catch(() => { if (active) setExpiries([]); });
        return () => { active = false; };
    }, [rule.strikeSelection?.enabled, rule.strikeSelection?.underlying]);

    useEffect(() => {
        if (!rule.strikeSelection?.enabled) {
            setResolvedContracts(null);
            setResolvedStrike(null);
            return undefined;
        }
        const timer = setTimeout(async () => {
            try {
                const s = rule.strikeSelection;
                const res = await apiPost('/api/algo/resolve-strike', {
                    underlying: s.underlying,
                    expiry: s.expiry || undefined,
                    optionType: s.optionType,
                    mode: s.mode,
                    moneyness: s.moneyness,
                    targetDelta: Number(s.targetDelta || 0.5),
                    strikePrice: Number(s.strikePrice || 0)
                });
                setResolvedStrike(res?.contract || null);
                setResolvedContracts(res?.contracts || null);
            } catch {
                // ignore preview error
            }
        }, 250);
        return () => clearTimeout(timer);
    }, [
        rule.strikeSelection?.enabled,
        rule.strikeSelection?.underlying,
        rule.strikeSelection?.expiry,
        rule.strikeSelection?.optionType,
        rule.strikeSelection?.mode,
        rule.strikeSelection?.moneyness,
        rule.strikeSelection?.targetDelta,
        rule.strikeSelection?.strikePrice
    ]);

    const effectiveChainExpiry = rule.strikeSelection?.expiry || expiries[0] || '';
    useEffect(() => {
        const underlying = rule.strikeSelection?.underlying;
        if (!rule.strikeSelection?.enabled || !underlying || !effectiveChainExpiry) {
            setChainData(null);
            setChainLoading(false);
            return undefined;
        }
        let active = true;
        const loadChain = async (silent = false) => {
            try {
                if (!silent) setChainLoading(true);
                const res = await apiGet(`/api/options/chain?underlying=${encodeURIComponent(underlying)}&expiry=${encodeURIComponent(effectiveChainExpiry)}`);
                if (active && res?.ok) setChainData(res);
            } catch {
                // keep last chain snapshot
            } finally {
                if (active && !silent) setChainLoading(false);
            }
        };
        void loadChain(false);
        const timer = setInterval(() => void loadChain(true), 15000);
        return () => {
            active = false;
            clearInterval(timer);
        };
    }, [rule.strikeSelection?.enabled, rule.strikeSelection?.underlying, effectiveChainExpiry]);

    const liveChainRows = useMemo(() => {
        if (!Array.isArray(chainData?.strikes)) return [];
        return chainData.strikes.map((row) => {
            const mergeSide = (contract) => {
                if (!contract) return null;
                const pkt = ticks?.[contract.symbol];
                const raw = pkt?.tick || pkt;
                const liveLtp = Number(raw?.ltp || 0);
                return {
                    ...contract,
                    ltp: liveLtp > 0 && !pkt?.stale ? liveLtp : Number(contract.ltp || 0),
                    oi: Number(raw?.openInterest || contract.oi || 0)
                };
            };
            return {
                ...row,
                call: mergeSide(row.call),
                put: mergeSide(row.put)
            };
        });
    }, [chainData, ticks]);

    useEffect(() => {
        if (rule.strikeSelection?.enabled) {
            setSuggestions([]);
            return undefined;
        }
        const q = rule.tradingsymbol.trim();
        if (!dirtyRef.current || q.length < 2) {
            setSuggestions([]);
            return undefined;
        }
        const timer = setTimeout(async () => {
            try {
                const res = await apiGet(`/api/instruments/search?q=${encodeURIComponent(q)}`);
                setSuggestions(Array.isArray(res?.data) ? res.data.slice(0, 8) : []);
            } catch {
                setSuggestions([]);
            }
        }, 250);
        return () => clearTimeout(timer);
    }, [rule.tradingsymbol, rule.strikeSelection?.enabled]);

    const updateRule = (updater) => {
        dirtyRef.current = true;
        editsRef.current += 1;
        setSavedMsg('');
        setRule(updater);
    };

    const updateHaHold = (patch) => {
        updateRule((curr) => ({ ...curr, haHold: { ...DEFAULT_RULE.haHold, ...(curr.haHold || {}), ...patch } }));
    };

    const updateStrategyRisk = (patch) => {
        settingsDirtyRef.current = true;
        setSavedMsg('');
        setStrategySettings((curr) => ({ ...curr, risk: { ...DEFAULT_STRATEGY_RISK, ...(curr.risk || {}), ...patch } }));
    };

    const updateStrike = (patch) => {
        updateRule((curr) => ({ ...curr, strikeSelection: { ...DEFAULT_RULE.strikeSelection, ...(curr.strikeSelection || {}), ...patch } }));
    };

    const saveStrategySettings = async (silent = false) => {
        setBusy(true);
        if (!silent) { setError(''); setSavedMsg(''); }
        try {
            await apiPost('/api/ha-hold/settings', strategySettings);
            settingsDirtyRef.current = false;
            if (!silent) {
                setSavedMsg('HA Hold strategy settings & risk limits saved.');
                await refresh(null);
            }
        } catch (err) {
            if (silent) throw err; // the caller shows it and does not go on
            setError(err instanceof Error ? err.message : 'Failed to save HA Hold settings');
        } finally {
            setBusy(false);
        }
    };

    // The switch in the list may have changed since the rule was opened here.
    const savedRule = (status.rules || []).find((item) => item.id === rule.id);
    const buildRulePayload = (overrideEnabled = null) => {
        const shouldEnable = overrideEnabled !== null ? overrideEnabled : Boolean((savedRule || rule).enabled);
        const parseOptNum = (v) => (v === '' || v === null || v === undefined ? null : Number(v));
        const initialStopEnabled = rule.haHold?.initialStopEnabled === true;
        const stopBufferPts = initialStopEnabled ? parseOptNum(rule.haHold?.stopBufferPts) : null;
        const targetPts = parseOptNum(rule.haHold?.targetPts) ?? 0;
        const maxEntriesPerDay = parseOptNum(rule.maxEntriesPerDay);
        const reentryDelaySec = parseOptNum(rule.reentryDelaySec);
        return {
            ...rule,
            enabled: shouldEnable,
            signalSource: 'CONTRACT',
            chartType: 'candle',
            maxEntriesPerDay: maxEntriesPerDay == null ? null : Math.floor(maxEntriesPerDay),
            reentryDelaySec: reentryDelaySec == null ? null : Math.floor(reentryDelaySec),
            haHold: {
                initialStopEnabled,
                stopBufferPts,
                targetPts
            }
        };
    };

    const saveRule = async (overrideEnabled = null) => {
        setBusy(true);
        setError('');
        setSavedMsg('');
        try {
            const ctcRisk = strategySettings.risk || {};
            const ctcTrig = Number(ctcRisk.ctc_trigger_points || 0);
            const ctcLock = Number(ctcRisk.ctc_lock_points || 0);
            if ((ctcTrig > 0 || ctcLock > 0) && ctcLock >= ctcTrig) {
                throw new Error(`C2C lock (${ctcLock}) must be strictly less than C2C trigger (${ctcTrig}).`);
            }
            const payload = buildRulePayload(overrideEnabled);
            if (rule.haHold?.initialStopEnabled == null || (payload.haHold.initialStopEnabled && payload.haHold.stopBufferPts == null)) {
                throw new Error('Choose a stop: enter the points of the Initial Stop, or choose "No stop".');
            }
            if (settingsDirtyRef.current) await saveStrategySettings(true);
            const edits = editsRef.current;
            const res = await apiPost('/api/ha-hold/rules', payload);
            const formUnchanged = edits === editsRef.current;
            if (formUnchanged) dirtyRef.current = false;
            initializedRef.current = true;
            const warnText = Array.isArray(res?.warnings) && res.warnings.length ? ` · Warning: ${res.warnings.join(' ')}` : '';
            setSavedMsg(`Algo 2 rule saved (${describeRule(res?.rule || rule)})${warnText}`);
            await refresh(formUnchanged ? res?.rule?.id || rule.id : null);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to save Algo 2 rule');
        } finally {
            setBusy(false);
        }
    };

    const requireSaved = (what) => {
        if (!savedRule && (dirtyRef.current || (status.rules || []).length === 0)) throw new Error(`${what}: the rule on the screen is not saved yet. Save it first.`);
        if (dirtyRef.current || settingsDirtyRef.current) {
            throw new Error(`${what}: ${dirtyRef.current ? 'the rule on the screen has' : 'the C2C or Universal Profit settings have'} changes that are not saved. Save them first, or open the saved rule again to drop them.`);
        }
    };

    const toggleRule = async (item) => {
        setBusy(true);
        setError('');
        setSavedMsg('');
        try {
            await apiPost('/api/ha-hold/rules', { ...item, enabled: !item.enabled, chartType: 'candle' });
            setSavedMsg(`${describeRule(item)} switched ${item.enabled ? 'OFF' : 'ON'}`);
            await refresh(null);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to switch the rule');
        } finally {
            setBusy(false);
        }
    };

    const toggleMaster = async () => {
        const nextEnabled = !(status.masterEnabled ?? status.enabled);
        setBusy(true);
        setError('');
        setSavedMsg('');
        try {
            // The switch never saves anything: what is not finished must not start to trade.
            if (nextEnabled) requireSaved('Algo 2 was not switched ON');
            const res = await apiPost('/api/ha-hold/master', { enabled: nextEnabled });
            const running = Number(res?.activeRuleCount ?? (status.rules || []).filter((item) => item.enabled).length);
            setSavedMsg(!nextEnabled
                ? 'Algo 2 OFF: no new entries. Open trades keep their exits.'
                : running > 0 ? `Algo 2 ON: ${running} rule(s) running` : 'Algo 2 ON, but no rule is switched on. Switch a rule ON below.');
            await refresh(null);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to toggle Algo 2');
        } finally {
            setBusy(false);
        }
    };

    const resumeAlgo2 = async () => {
        setBusy(true);
        setError('');
        try {
            await apiPost('/api/ha-hold/resume', {});
            setSavedMsg('Algo 2 resumed — new entries enabled.');
            await refresh(null);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to resume Algo 2');
        } finally {
            setBusy(false);
        }
    };

    const manualStartTrade = async (optionType = null) => {
        setBusy(true);
        setError('');
        setSavedMsg('');
        try {
            requireSaved('Nothing was bought');
            const res = await apiPost('/api/ha-hold/manual-entry', {
                ruleId: rule.id,
                ...(optionType ? { optionType } : {})
            });
            setSavedMsg(res.status === 'WAITING'
                ? `Buy order for ${res.quantity} ${res.symbol} sent; it is not filled yet.`
                : `Bought ${res.quantity} ${res.symbol} at ₹${Number(res.price).toFixed(2)}${res.status === 'PARTIAL' ? ' (only a part of the order was filled)' : ''}. Initial point set to fill price.`);
            await refresh(rule.id);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Manual entry failed');
        } finally {
            setBusy(false);
        }
    };

    const manualExitTrade = async (legKey) => {
        const { symbol, quantity } = status.activeEntries[legKey];
        if (!window.confirm(`Sell ${quantity} ${symbol} at the market price now?`)) return;
        setBusy(true);
        setError('');
        try {
            const res = await apiPost('/api/ha-hold/manual-exit', { legKey });
            const sold = `Sold ${res.quantity} ${res.symbol}${res.price > 0 ? ` at ₹${Number(res.price).toFixed(2)}` : ''}`;
            if (res.status === 'WAITING') setSavedMsg(`Sell order for ${res.symbol} sent; it is not filled yet.`);
            else setSavedMsg(res.status === 'PARTIAL' ? `${sold}; the rest is still open.` : `${sold}. Trade moved to history.`);
            await refresh(null);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Manual exit failed');
        } finally {
            setBusy(false);
        }
    };

    const deleteRule = async (id) => {
        const item = savedRules.find((r) => r.id === id);
        setSavedMsg('');
        if (Object.keys(status.activeEntries || {}).some((key) => key === id || key.startsWith(`${id}:`))) {
            setError(`"${describeRule(item)}" has an open trade. Close the trade first, then delete the rule.`);
            return;
        }
        if (!window.confirm(`Delete "${describeRule(item)}"? This cannot be undone.`)) return;
        setBusy(true);
        setError('');
        try {
            await apiDelete(`/api/ha-hold/rules/${encodeURIComponent(id)}`);
            if (rule.id === id) {
                dirtyRef.current = false;
                setRule({ ...DEFAULT_RULE, id: makeRuleId(), tradingsymbol: selectedSymbol });
            }
            await refresh(null);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to delete HA Hold rule');
        } finally {
            setBusy(false);
        }
    };

    const ceTarget = useMemo(() => {
        const entries = status.activeEntries || {};
        const legs = status.legContracts?.[rule.id] || {};
        const entry = entries[`${rule.id}:CE`] || (rule.strikeSelection?.optionType === 'CE' ? entries[rule.id] : null);
        const contract = resolvedContracts?.CE || (resolvedStrike?.optionType === 'CE' ? resolvedStrike : null) || legs.CE || null;
        return {
            symbol: entry?.symbol || contract?.symbol || '',
            token: String(entry?.token || contract?.token || ''),
            exchange: entry?.exchange || contract?.exchange || 'NFO',
            entry
        };
    }, [rule.id, rule.strikeSelection?.optionType, status.activeEntries, status.legContracts, resolvedContracts, resolvedStrike]);

    const peTarget = useMemo(() => {
        const entries = status.activeEntries || {};
        const legs = status.legContracts?.[rule.id] || {};
        const entry = entries[`${rule.id}:PE`] || (rule.strikeSelection?.optionType === 'PE' ? entries[rule.id] : null);
        const contract = resolvedContracts?.PE || (resolvedStrike?.optionType === 'PE' ? resolvedStrike : null) || legs.PE || null;
        return {
            symbol: entry?.symbol || contract?.symbol || '',
            token: String(entry?.token || contract?.token || ''),
            exchange: entry?.exchange || contract?.exchange || 'NFO',
            entry
        };
    }, [rule.id, rule.strikeSelection?.optionType, status.activeEntries, status.legContracts, resolvedContracts, resolvedStrike]);

    // Resolve active chart instrument for single-leg mode
    const chartTarget = useMemo(() => {
        const entries = status.activeEntries || {};
        if (rule.strikeSelection?.enabled) {
            const isBoth = rule.strikeSelection.optionType === 'BOTH';
            const optType = isBoth ? (selectedChartLeg === 'PE' ? 'PE' : 'CE') : rule.strikeSelection.optionType;
            return optType === 'PE' ? peTarget : ceTarget;
        }
        const entry = entries[rule.id] || null;
        return {
            symbol: entry?.symbol || rule.tradingsymbol || '',
            token: String(entry?.token || rule.symboltoken || ''),
            exchange: entry?.exchange || rule.exchange || 'NSE',
            entry
        };
    }, [rule, status.activeEntries, ceTarget, peTarget, selectedChartLeg]);

    const ceTrades = useMemo(
        () => haHoldTradesForSymbol(status.tradeLog, status.activeEntries, ceTarget.symbol),
        [status.tradeLog, status.activeEntries, ceTarget.symbol]
    );
    const peTrades = useMemo(
        () => haHoldTradesForSymbol(status.tradeLog, status.activeEntries, peTarget.symbol),
        [status.tradeLog, status.activeEntries, peTarget.symbol]
    );
    const chartTrades = useMemo(
        () => haHoldTradesForSymbol(status.tradeLog, status.activeEntries, chartTarget.symbol),
        [status.tradeLog, status.activeEntries, chartTarget.symbol]
    );

    const universalMode = strategySettings.risk?.universal_profit_mode === 'PERCENT' ? 'PERCENT' : 'AMOUNT';
    const universalValue = Number(strategySettings.risk?.universal_profit_value || 0);
    const up = status.universalProfit || null;
    const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
    const universalNote = !(universalValue > 0)
        ? 'Off (0). Uses Net P&L (gross − charges) across all Algo 2 trades today.'
        : up?.hit
            ? `Reached at ${formatTime(up.hit.at)} (Net ${inr(up.hit.pnl)}). Algo 2 stopped for today.`
            : universalMode === 'PERCENT'
                ? (up?.targetRupees != null
                    ? `${universalValue}% of ${inr(up.capital)} = ${inr(up.targetRupees)} · Net ${inr(up.netDayPnl ?? up.dayPnl)} (Gross ${inr(up.grossDayPnl)}, Chg ${inr(up.chargesPaid)})`
                    : `${universalValue}% of capital (capital not read yet)`)
                : `Net ${inr(up?.netDayPnl ?? up?.dayPnl)} of ${inr(universalValue)} (Gross ${inr(up?.grossDayPnl)}, Chg ${inr(up?.chargesPaid)})`;
    const masterOn = Boolean(status.masterEnabled ?? status.enabled);
    const savedRules = Array.isArray(status.rules) ? status.rules : [];
    const activeEntryList = useMemo(
        () => Object.entries(status.activeEntries || {}).map(([legKey, entry]) => {
            const sym = entry?.symbol || '';
            const pkt = sym ? ticks?.[sym] : null;
            const liveLtp = Number(pkt?.tick?.ltp ?? pkt?.ltp ?? entry?.initialPoint ?? 0);
            const entryPx = Number(entry?.initialPoint ?? entry?.costPrice ?? entry?.entryPrice ?? 0);
            const qty = Number(entry?.quantity || 0);
            const dir = entry?.side === 'SELL' ? -1 : 1;
            const livePnl = liveLtp > 0 && entryPx > 0 ? dir * (liveLtp - entryPx) * qty : 0;
            return { legKey, ...entry, liveLtp, entryPx, livePnl };
        }),
        [status.activeEntries, ticks]
    );
    const closedTradeHistory = useMemo(() => {
        const log = Array.isArray(status.tradeLog) ? status.tradeLog : [];
        const entriesById = new Map();
        const rows = [];
        for (const item of log) {
            if (!item) continue;
            const key = String(item.tradeId || item.legKey || item.ruleId || '');
            const isExit = Boolean(item.exitReason) || (entriesById.has(key) && entriesById.get(key).side !== item.side);
            if (!isExit) {
                entriesById.set(key, item);
            } else {
                // The buy stays in the list: a trade can be sold in parts.
                const openRow = entriesById.get(key) || null;
                rows.push({
                    tradeId: item.tradeId || key,
                    symbol: item.symbol || openRow?.symbol || '—',
                    side: openRow?.side || 'BUY',
                    quantity: Number(item.quantity ?? openRow?.quantity ?? 0),
                    entryAt: openRow ? Number(openRow.fillAt ?? openRow.time) : null,
                    entryPrice: openRow ? Number(openRow.fillPrice ?? openRow.price ?? 0) : null,
                    exitAt: Number(item.fillAt ?? item.time),
                    exitPrice: item.fillPrice === 'UNKNOWN' ? null : Number(item.fillPrice ?? item.price ?? 0),
                    grossPnl: item.grossPnl ?? null,
                    charges: item.charges ?? null,
                    netPnl: item.netPnl ?? item.pnl ?? null,
                    exitReason: item.exitReason || item.reason || 'EXIT'
                });
            }
        }
        return rows.reverse();
    }, [status.tradeLog]);

    return (
        <section className="panel space-y-4">
            {/* Header */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
                <div>
                    <h2 className="text-sm font-bold text-slate-100">Algo 2 – Original Price Strategy</h2>
                    <p className="text-[11px] text-slate-400">
                        Enters on the contract&apos;s own original 1-min candle. The chart draws Heikin-Ashi candles: green above the cost, red below it. Cost = actual fill price. Exits: Initial Stop, Profit Target, C2C, Universal Exit, Square-Off (first hit wins).
                    </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        onClick={() => {
                            updateRule({ ...DEFAULT_RULE, id: makeRuleId(), tradingsymbol: '' });
                        }}
                        className="rounded-lg border border-cyan-500/40 bg-cyan-500/15 hover:bg-cyan-500/25 px-3 py-2 text-xs font-bold text-cyan-300"
                    >
                        + New HA Hold Rule
                    </button>
                    <button
                        type="button"
                        disabled={busy}
                        onClick={toggleMaster}
                        className={`rounded-lg px-3 py-2 text-xs font-bold disabled:opacity-50 ${masterOn ? 'bg-emerald-500 text-slate-950' : 'bg-slate-800 text-slate-300'}`}
                    >
                        {masterOn ? `HA Hold ON · ${Number(status.activeRuleCount || 0)} running` : 'HA Hold OFF'}
                    </button>
                </div>
            </div>

            {status.entriesPaused && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-950/40 px-3 py-2 text-xs text-amber-200">
                    <span>
                        <strong>Algo 2 Entries Paused</strong> ({status.pauseReason || 'MANUAL_EXIT_ALL'}) — New entries are blocked (survives restart); exits on open positions keep running.
                    </span>
                    <button
                        type="button"
                        disabled={busy}
                        onClick={() => void resumeAlgo2()}
                        className="rounded bg-amber-400 hover:bg-amber-300 px-3 py-1 text-[11px] font-bold text-slate-950 disabled:opacity-50"
                    >
                        Resume Algo 2
                    </button>
                </div>
            )}
            {status.risk?.halted && (
                <div className="rounded-lg border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
                    Global Risk Halt Active ({status.risk.haltReason}) — BOTH Algo 1 and Algo 2 (HA Hold) are halted until unlocked.
                </div>
            )}
            {error && <p className="rounded-lg border border-rose-500/30 bg-rose-950/30 px-3 py-2 text-xs text-rose-300">{error}</p>}
            {savedMsg && <p className="rounded-lg border border-emerald-500/30 bg-emerald-950/30 px-3 py-2 text-xs text-emerald-300">{savedMsg}</p>}

            {/* Saved HA Hold Rules */}
            {savedRules.length > 0 && (
                <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    {savedRules.map((item) => {
                        const isDual = Boolean(item.strikeSelection?.enabled && item.strikeSelection.optionType === 'BOTH');
                        const ceEntry = status.activeEntries?.[`${item.id}:CE`];
                        const peEntry = status.activeEntries?.[`${item.id}:PE`];
                        const singleEntry = status.activeEntries?.[item.id];
                        return (
                            <div
                                key={item.id}
                                className={`flex items-center justify-between gap-2 rounded-lg border p-2.5 text-xs ${
                                    item.id === rule.id ? 'border-cyan-500/60 bg-cyan-950/25' : 'border-slate-800 bg-slate-900/60'
                                }`}
                            >
                                <button
                                    type="button"
                                    onClick={() => {
                                        dirtyRef.current = false;
                                        settingsDirtyRef.current = false; // the saved C2C and Universal Profit come back too
                                        applyStoredRule(item);
                                        void refresh(null);
                                    }}
                                    className="min-w-0 flex-1 text-left"
                                >
                                    <div className="truncate font-bold text-slate-100">{describeRule(item)}</div>
                                    <div className="mt-0.5 truncate text-[10px] text-slate-400">
                                        1m HA Hold · Lots: {item.lots || 1}
                                    </div>
                                    {item.enabled && notesOf(status.legNotes, item.id).map((text) => (
                                        <div key={text} className="mt-0.5 text-[10px] text-amber-300">{text}</div>
                                    ))}
                                </button>
                                <div className="flex items-center gap-1">
                                    <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() => void toggleRule(item)}
                                        className={`rounded px-2 py-1 text-[10px] font-bold ${item.enabled ? 'bg-emerald-500 text-slate-950' : 'bg-slate-800 text-slate-400'}`}
                                    >
                                        {item.enabled ? 'ON' : 'OFF'}
                                    </button>
                                    <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() => void deleteRule(item.id)}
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

            {/* Chart view switcher: Side-by-Side CE & PE Graphs (default in BOTH mode) or single-leg + Original */}
            {rule.strikeSelection?.enabled && rule.strikeSelection.optionType === 'BOTH' && (
                <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-slate-400">Chart View:</span>
                    {[
                        { id: 'BOTH', label: 'CE & PE Side-by-Side' },
                        { id: 'CE', label: 'CALL (CE) + Original' },
                        { id: 'PE', label: 'PUT (PE) + Original' }
                    ].map((opt) => (
                        <button
                            key={opt.id}
                            type="button"
                            onClick={() => setSelectedChartLeg(opt.id)}
                            className={`rounded px-2.5 py-1 font-bold ${selectedChartLeg === opt.id ? 'bg-cyan-500 text-slate-950' : 'bg-slate-800 text-slate-300'}`}
                        >
                            {opt.label}
                        </button>
                    ))}
                </div>
            )}

            {/* Side-by-Side CE & PE Graphs (or Single Leg + Original Chart) */}
            {rule.strikeSelection?.enabled && rule.strikeSelection.optionType === 'BOTH' && selectedChartLeg === 'BOTH' ? (
                <div className="grid gap-3 xl:grid-cols-2">
                    <Algo2ContractPane
                        title="CALL (CE) · Algo 2"
                        accentClass="text-emerald-300"
                        borderClass="border-emerald-500/30"
                        symbol={ceTarget.symbol}
                        token={ceTarget.token}
                        exchange={ceTarget.exchange}
                        feedState={feedState}
                        ticks={ticks}
                        subscribeChart={subscribeChart}
                        unsubscribeChart={unsubscribeChart}
                        addCandleListener={addCandleListener}
                        trades={ceTrades}
                    />
                    <Algo2ContractPane
                        title="PUT (PE) · Algo 2"
                        accentClass="text-rose-300"
                        borderClass="border-rose-500/30"
                        symbol={peTarget.symbol}
                        token={peTarget.token}
                        exchange={peTarget.exchange}
                        feedState={feedState}
                        ticks={ticks}
                        subscribeChart={subscribeChart}
                        unsubscribeChart={unsubscribeChart}
                        addCandleListener={addCandleListener}
                        trades={peTrades}
                    />
                </div>
            ) : (
                <HaHoldLiveChart
                    symbol={chartTarget.symbol}
                    token={chartTarget.token}
                    exchange={chartTarget.exchange}
                    feedState={feedState}
                    ticks={ticks}
                    subscribeChart={subscribeChart}
                    unsubscribeChart={unsubscribeChart}
                    addCandleListener={addCandleListener}
                    trades={chartTrades}
                />
            )}

            {/* Active Trades (removed immediately on exit) & Closed Trade History (kept with exit reason & P&L) */}
            <div className="grid gap-3 lg:grid-cols-2 text-xs">
                <div className="space-y-2 rounded-lg border border-emerald-500/25 bg-slate-950/60 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-bold text-emerald-300">Active Trades ({activeEntryList.length})</span>
                        <div className="flex items-center gap-1.5">
                            {rule.strikeSelection?.enabled && rule.strikeSelection.optionType === 'BOTH' ? (
                                <>
                                    <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() => void manualStartTrade('CE')}
                                        className="rounded bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 px-2 py-1 text-[10px] font-bold text-emerald-300 disabled:opacity-50"
                                    >
                                        ▶ Enter CE Now
                                    </button>
                                    <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() => void manualStartTrade('PE')}
                                        className="rounded bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/40 px-2 py-1 text-[10px] font-bold text-rose-300 disabled:opacity-50"
                                    >
                                        ▶ Enter PE Now
                                    </button>
                                </>
                            ) : (
                                <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void manualStartTrade(null)}
                                    className="rounded bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 px-2.5 py-1 text-[10px] font-bold text-cyan-300 disabled:opacity-50"
                                >
                                    ▶ Enter Now (Manual Start)
                                </button>
                            )}
                        </div>
                    </div>
                    {activeEntryList.length === 0 ? (
                        <p className="py-3 text-center text-[11px] text-slate-500">
                            No active Algo 2 trade. Enter via scheduled window or click <strong>Enter Now</strong> to set the initial point.
                        </p>
                    ) : (
                        <div className="overflow-x-auto">
                            <table className="w-full text-[11px]">
                                <thead>
                                    <tr className="border-b border-slate-800 text-left text-slate-500">
                                        <th className="py-1 pr-2">Contract</th>
                                        <th className="py-1 pr-2">Entry (Initial)</th>
                                        <th className="py-1 pr-2">LTP</th>
                                        <th className="py-1 pr-2">Qty</th>
                                        <th className="py-1 pr-2">Live P&amp;L</th>
                                        <th className="py-1 pr-2">C2C / Target</th>
                                        <th className="py-1 text-right">Action</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {activeEntryList.map((t) => (
                                        <tr key={t.legKey} className="border-b border-slate-800/60 text-slate-200">
                                            <td className="py-1.5 pr-2 font-mono font-semibold">{t.symbol}</td>
                                            <td className="py-1.5 pr-2 font-mono text-emerald-300">₹{t.entryPx.toFixed(2)}</td>
                                            <td className="py-1.5 pr-2 font-mono">₹{t.liveLtp.toFixed(2)}</td>
                                            <td className="py-1.5 pr-2 font-mono">{t.quantity}</td>
                                            <td className={`py-1.5 pr-2 font-mono font-bold ${t.livePnl >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                                                {t.livePnl >= 0 ? '+' : ''}₹{t.livePnl.toFixed(2)}
                                            </td>
                                            <td className="py-1.5 pr-2 text-[10px] text-slate-400">
                                                {t.ctcArmed ? <span className="text-cyan-300 font-bold">C2C ARMED</span> : (strategySettings.risk?.ctc_enabled ? 'C2C wait' : 'C2C off')}
                                                {Number(t.targetPts) > 0 ? ` · Tgt +${t.targetPts}` : ''}
                                            </td>
                                            <td className="py-1.5 text-right">
                                                <button
                                                    type="button"
                                                    disabled={busy}
                                                    onClick={() => void manualExitTrade(t.legKey)}
                                                    className="rounded bg-rose-500/20 hover:bg-rose-500/35 px-2 py-0.5 text-[10px] font-bold text-rose-300"
                                                >
                                                    Exit
                                                </button>
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    )}
                </div>

                <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                    <div className="flex items-center justify-between">
                        <span className="font-bold text-slate-200">Trade History Today ({closedTradeHistory.length})</span>
                        <span className="text-[10px] text-slate-500">Closed trades kept with exit reason &amp; net P&amp;L</span>
                    </div>
                    {closedTradeHistory.length === 0 ? (
                        <p className="py-3 text-center text-[11px] text-slate-500">No closed Algo 2 trades yet today.</p>
                    ) : (
                        <div className="max-h-44 overflow-y-auto">
                            <table className="w-full text-[11px]">
                                <thead>
                                    <tr className="border-b border-slate-800 text-left text-slate-500">
                                        <th className="py-1 pr-2">Contract</th>
                                        <th className="py-1 pr-2">Entry → Exit</th>
                                        <th className="py-1 pr-2">Qty</th>
                                        <th className="py-1 pr-2">Net P&amp;L</th>
                                        <th className="py-1">Exit Reason</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {closedTradeHistory.map((h, idx) => (
                                        <tr key={`${h.tradeId}-${idx}`} className="border-b border-slate-800/60 text-slate-200">
                                            <td className="py-1 pr-2 font-mono">
                                                <div>{h.symbol}</div>
                                                <div className="text-[9px] text-slate-500">{h.entryAt ? formatTime(h.entryAt) : '—'} → {formatTime(h.exitAt)}</div>
                                            </td>
                                            <td className="py-1 pr-2 font-mono">
                                                {h.entryPrice != null ? `₹${h.entryPrice.toFixed(2)}` : '—'} → {h.exitPrice != null ? `₹${h.exitPrice.toFixed(2)}` : 'UNKNOWN'}
                                            </td>
                                            <td className="py-1 pr-2 font-mono">{h.quantity}</td>
                                            <td className={`py-1 pr-2 font-mono font-bold ${Number(h.netPnl || 0) >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                                                {h.netPnl != null ? `${Number(h.netPnl) >= 0 ? '+' : ''}₹${Number(h.netPnl).toFixed(2)}` : '—'}
                                            </td>
                                            <td className="py-1">
                                                <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-semibold text-cyan-200">
                                                    {h.exitReason}
                                                </span>
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    )}
                </div>
            </div>

            {/* Instrument / Strike Selection */}
            <div className="space-y-3 rounded-lg border border-slate-800 bg-slate-950/50 p-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-bold text-slate-200">Instrument &amp; Strike — {describeRule(rule)}</span>
                    <div className="flex rounded-lg border border-slate-700 bg-slate-900 p-0.5 text-[11px]">
                        <button
                            type="button"
                            onClick={() => updateStrike({ enabled: false })}
                            className={`rounded-md px-2.5 py-1 font-semibold ${!rule.strikeSelection?.enabled ? 'bg-cyan-500 text-slate-950' : 'text-slate-400'}`}
                        >
                            Direct Symbol
                        </button>
                        <button
                            type="button"
                            onClick={() => updateStrike({ enabled: true })}
                            className={`rounded-md px-2.5 py-1 font-semibold ${rule.strikeSelection?.enabled ? 'bg-cyan-500 text-slate-950' : 'text-slate-400'}`}
                        >
                            Option Strike (CE / PE / BOTH)
                        </button>
                    </div>
                </div>

                {rule.strikeSelection?.enabled ? (
                    <>
                    <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-5">
                        <label className="block text-[11px] text-slate-400">Underlying
                            <select
                                value={rule.strikeSelection.underlying}
                                onChange={(e) => updateStrike({ underlying: e.target.value, expiry: '' })}
                                className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                            >
                                {underlyings.map((u) => <option key={u} value={u}>{u}</option>)}
                            </select>
                        </label>
                        <label className="block text-[11px] text-slate-400">Expiry
                            <select
                                value={rule.strikeSelection.expiry || ''}
                                onChange={(e) => updateStrike({ expiry: e.target.value })}
                                className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                            >
                                <option value="">Nearest Active</option>
                                {expiries.map((exp) => <option key={exp} value={exp}>{exp}</option>)}
                            </select>
                        </label>
                        <label className="block text-[11px] text-slate-400">Option Type
                            <select
                                value={rule.strikeSelection.optionType}
                                onChange={(e) => updateStrike({ optionType: e.target.value })}
                                className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                            >
                                <option value="BOTH">BOTH (CE + PE)</option>
                                <option value="CE">CE (Call)</option>
                                <option value="PE">PE (Put)</option>
                            </select>
                        </label>
                        <label className="block text-[11px] text-slate-400">Strike Mode
                            <select
                                value={rule.strikeSelection.mode}
                                onChange={(e) => updateStrike({ mode: e.target.value })}
                                className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                            >
                                <option value="ATM_OFFSET">ATM / ITM / OTM</option>
                                <option value="DELTA">By Delta</option>
                                <option value="EXACT_STRIKE">Exact Strike</option>
                            </select>
                        </label>
                        {rule.strikeSelection.mode === 'ATM_OFFSET' && (
                            <label className="block text-[11px] text-slate-400">Step
                                <select
                                    value={rule.strikeSelection.moneyness}
                                    onChange={(e) => updateStrike({ moneyness: e.target.value })}
                                    className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                                >
                                    {MONEYNESS_OPTIONS.map((m) => <option key={m} value={m}>{m}</option>)}
                                </select>
                            </label>
                        )}
                        {rule.strikeSelection.mode === 'DELTA' && (
                            <label className="block text-[11px] text-slate-400">Target Delta
                                <input
                                    type="number" min="0.05" max="0.95" step="0.05"
                                    value={rule.strikeSelection.targetDelta}
                                    onChange={(e) => updateStrike({ targetDelta: Math.min(0.95, Math.max(0.05, Number(e.target.value) || 0.5)) })}
                                    className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                                />
                            </label>
                        )}
                        {rule.strikeSelection.mode === 'EXACT_STRIKE' && (
                            <label className="block text-[11px] text-slate-400">Strike Price
                                <input
                                    type="number" min="1" step="any"
                                    value={rule.strikeSelection.strikePrice || ''}
                                    onChange={(e) => updateStrike({ strikePrice: Math.max(0, Number(e.target.value) || 0) })}
                                    className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                                />
                            </label>
                        )}
                    </div>

                    {/* Side-by-side Option Chain (CALL + PUT together by Strike Price) */}
                    <div className="mt-3 space-y-2 rounded-lg border border-slate-800 bg-slate-950/70 p-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                            <div className="flex flex-wrap items-center gap-2">
                                <span className="font-bold text-cyan-300">
                                    Option Chain · {rule.strikeSelection.underlying} ({effectiveChainExpiry || '—'})
                                </span>
                                {Number(chainData?.spotPrice) > 0 && (
                                    <span className="font-mono text-slate-300">
                                        Spot: <strong className="text-slate-100">₹{Number(chainData.spotPrice).toFixed(2)}</strong>
                                        {chainData?.spotSource === 'estimated' && (
                                            <span className="ml-1 rounded bg-amber-500/25 px-1 text-[9px] font-bold text-amber-300">EST · NO TRADE</span>
                                        )}
                                    </span>
                                )}
                                {Number(chainData?.atmStrike) > 0 && (
                                    <span className="rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-300">
                                        ATM {chainData.atmStrike}
                                    </span>
                                )}
                                {(resolvedContracts?.CE?.symbol || resolvedStrike?.symbol) && (
                                    <span className="font-mono text-[10px] text-emerald-300">
                                        CE: {resolvedContracts?.CE?.symbol || (resolvedStrike?.optionType === 'CE' ? resolvedStrike.symbol : '—')}
                                    </span>
                                )}
                                {(resolvedContracts?.PE?.symbol || resolvedStrike?.symbol) && (
                                    <span className="font-mono text-[10px] text-rose-300">
                                        PE: {resolvedContracts?.PE?.symbol || (resolvedStrike?.optionType === 'PE' ? resolvedStrike.symbol : '—')}
                                    </span>
                                )}
                            </div>
                            <button
                                type="button"
                                onClick={() => setShowOptionChain((v) => !v)}
                                className="rounded bg-slate-800 hover:bg-slate-700 px-2 py-0.5 text-[10px] font-semibold text-slate-300"
                            >
                                {showOptionChain ? 'Hide Chain' : 'Show Chain'}
                            </button>
                        </div>

                        {showOptionChain && (
                            chainLoading && liveChainRows.length === 0 ? (
                                <p className="py-4 text-center text-[11px] text-slate-400">Loading option chain…</p>
                            ) : liveChainRows.length === 0 ? (
                                <p className="py-3 text-center text-[11px] text-slate-500">No option chain strikes available for {rule.strikeSelection.underlying}.</p>
                            ) : (
                                <div className="max-h-72 overflow-y-auto rounded border border-slate-800/80">
                                    <table className="w-full text-[11px] border-collapse">
                                        <thead className="sticky top-0 z-10 bg-slate-900 text-[10px] uppercase tracking-wide">
                                            <tr className="border-b border-slate-800">
                                                <th colSpan={4} className="py-1.5 text-center text-emerald-400 bg-emerald-950/20">CALL (CE)</th>
                                                <th className="py-1.5 text-center text-amber-300 bg-slate-900">STRIKE</th>
                                                <th colSpan={4} className="py-1.5 text-center text-rose-400 bg-rose-950/20">PUT (PE)</th>
                                            </tr>
                                            <tr className="border-b border-slate-800 text-slate-400">
                                                <th className="py-1 px-2 text-right">OI</th>
                                                <th className="py-1 px-2 text-right">Delta</th>
                                                <th className="py-1 px-2 text-right">CE LTP</th>
                                                <th className="py-1 px-1.5 text-center">Pick</th>
                                                <th className="py-1 px-2 text-center">Strike · Both</th>
                                                <th className="py-1 px-1.5 text-center">Pick</th>
                                                <th className="py-1 px-2 text-left">PE LTP</th>
                                                <th className="py-1 px-2 text-left">Delta</th>
                                                <th className="py-1 px-2 text-left">OI</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {liveChainRows.map((row) => {
                                                const ceSelected = Boolean(
                                                    (resolvedContracts?.CE?.symbol && row.call?.symbol === resolvedContracts.CE.symbol)
                                                    || (resolvedStrike?.symbol && row.call?.symbol === resolvedStrike.symbol)
                                                );
                                                const peSelected = Boolean(
                                                    (resolvedContracts?.PE?.symbol && row.put?.symbol === resolvedContracts.PE.symbol)
                                                    || (resolvedStrike?.symbol && row.put?.symbol === resolvedStrike.symbol)
                                                );
                                                const isAtm = Boolean(row.isAtm || (chainData?.atmStrike && row.strikePrice === chainData.atmStrike));
                                                return (
                                                    <tr
                                                        key={row.strikePrice}
                                                        className={`border-b border-slate-800/60 hover:bg-slate-900/80 ${isAtm ? 'bg-amber-500/10' : ''}`}
                                                    >
                                                        {/* CALL SIDE */}
                                                        <td className={`py-1 px-2 text-right font-mono text-slate-400 ${ceSelected ? 'bg-emerald-500/15' : ''}`}>
                                                            {row.call?.oi ? Number(row.call.oi).toLocaleString('en-IN') : '—'}
                                                        </td>
                                                        <td className={`py-1 px-2 text-right font-mono text-slate-400 ${ceSelected ? 'bg-emerald-500/15' : ''}`}>
                                                            {row.call?.delta != null ? Number(row.call.delta).toFixed(2) : '—'}
                                                        </td>
                                                        <td className={`py-1 px-2 text-right font-mono font-semibold text-emerald-300 ${ceSelected ? 'bg-emerald-500/15' : ''}`}>
                                                            {row.call?.ltp > 0 ? `₹${Number(row.call.ltp).toFixed(2)}` : '—'}
                                                            {row.call?.estimated && <span className="ml-1 rounded bg-amber-500/25 px-1 text-[9px] font-bold text-amber-300">EST</span>}
                                                        </td>
                                                        <td className={`py-1 px-1.5 text-center ${ceSelected ? 'bg-emerald-500/15' : ''}`}>
                                                            {row.call && (
                                                                <button
                                                                    type="button"
                                                                    disabled={Boolean(row.call.estimated)}
                                                                    onClick={() => {
                                                                        if (row.call.estimated) return;
                                                                        updateStrike({ mode: 'EXACT_STRIKE', strikePrice: row.strikePrice, optionType: 'CE' });
                                                                        setSelectedChartLeg('CE');
                                                                    }}
                                                                    className={`rounded px-1.5 py-0.5 text-[10px] font-bold disabled:opacity-35 disabled:cursor-not-allowed ${ceSelected ? 'bg-emerald-500 text-slate-950' : 'bg-slate-800 text-emerald-300 hover:bg-emerald-500/30'}`}
                                                                    title={row.call.estimated ? 'Estimated price — cannot trade without live quote' : `Select ${row.call.symbol} (CE)`}
                                                                >
                                                                    CE
                                                                </button>
                                                            )}
                                                        </td>

                                                        {/* STRIKE (CENTER) */}
                                                        <td className="py-1 px-2 text-center bg-slate-900/70">
                                                            <button
                                                                type="button"
                                                                disabled={Boolean(row.call?.estimated && row.put?.estimated)}
                                                                onClick={() => updateStrike({ mode: 'EXACT_STRIKE', strikePrice: row.strikePrice, optionType: 'BOTH' })}
                                                                className={`rounded px-2 py-0.5 font-mono font-bold disabled:opacity-35 disabled:cursor-not-allowed ${
                                                                    ceSelected && peSelected
                                                                        ? 'bg-cyan-500 text-slate-950'
                                                                        : isAtm
                                                                            ? 'border border-amber-500/50 bg-amber-500/15 text-amber-200 hover:bg-cyan-500/20'
                                                                            : 'text-slate-100 hover:bg-slate-800'
                                                                }`}
                                                                title={`Select BOTH CE + PE at strike ${row.strikePrice}`}
                                                            >
                                                                {row.strikePrice}{isAtm ? ' · ATM' : ''}
                                                            </button>
                                                        </td>

                                                        {/* PUT SIDE */}
                                                        <td className={`py-1 px-1.5 text-center ${peSelected ? 'bg-rose-500/15' : ''}`}>
                                                            {row.put && (
                                                                <button
                                                                    type="button"
                                                                    disabled={Boolean(row.put.estimated)}
                                                                    onClick={() => {
                                                                        if (row.put.estimated) return;
                                                                        updateStrike({ mode: 'EXACT_STRIKE', strikePrice: row.strikePrice, optionType: 'PE' });
                                                                        setSelectedChartLeg('PE');
                                                                    }}
                                                                    className={`rounded px-1.5 py-0.5 text-[10px] font-bold disabled:opacity-35 disabled:cursor-not-allowed ${peSelected ? 'bg-rose-500 text-slate-950' : 'bg-slate-800 text-rose-300 hover:bg-rose-500/30'}`}
                                                                    title={row.put.estimated ? 'Estimated price — cannot trade without live quote' : `Select ${row.put.symbol} (PE)`}
                                                                >
                                                                    PE
                                                                </button>
                                                            )}
                                                        </td>
                                                        <td className={`py-1 px-2 text-left font-mono font-semibold text-rose-300 ${peSelected ? 'bg-rose-500/15' : ''}`}>
                                                            {row.put?.ltp > 0 ? `₹${Number(row.put.ltp).toFixed(2)}` : '—'}
                                                            {row.put?.estimated && <span className="ml-1 rounded bg-amber-500/25 px-1 text-[9px] font-bold text-amber-300">EST</span>}
                                                        </td>
                                                        <td className={`py-1 px-2 text-left font-mono text-slate-400 ${peSelected ? 'bg-rose-500/15' : ''}`}>
                                                            {row.put?.delta != null ? Number(row.put.delta).toFixed(2) : '—'}
                                                        </td>
                                                        <td className={`py-1 px-2 text-left font-mono text-slate-400 ${peSelected ? 'bg-rose-500/15' : ''}`}>
                                                            {row.put?.oi ? Number(row.put.oi).toLocaleString('en-IN') : '—'}
                                                        </td>
                                                    </tr>
                                                );
                                            })}
                                        </tbody>
                                    </table>
                                </div>
                            )
                        )}
                    </div>
                    </>
                ) : (
                    <div className="relative">
                        <input
                            value={rule.tradingsymbol}
                            onChange={(e) => updateRule((c) => ({ ...c, tradingsymbol: e.target.value.toUpperCase(), symboltoken: '' }))}
                            placeholder="Search symbol e.g. SBIN-EQ, RELIANCE-EQ..."
                            className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                        />
                        {suggestions.length > 0 && (
                            <div className="absolute left-0 right-0 top-full z-20 mt-1 max-h-44 overflow-y-auto rounded border border-slate-700 bg-slate-900">
                                {suggestions.map((item, idx) => (
                                    <button
                                        key={`${item.exchange}-${item.token}-${idx}`}
                                        type="button"
                                        onClick={() => {
                                            updateRule((c) => ({ ...c, tradingsymbol: item.symbol, symboltoken: item.token || '', exchange: item.exchange || c.exchange }));
                                            setSuggestions([]);
                                        }}
                                        className="flex w-full justify-between px-2.5 py-1.5 text-left text-[11px] text-slate-200 hover:bg-slate-800"
                                    >
                                        <strong>{item.symbol}</strong>
                                        <span className="text-cyan-400">{item.exchange}</span>
                                    </button>
                                ))}
                            </div>
                        )}
                    </div>
                )}
            </div>

            {/* Unified Algo 2 Parameters (Every UI input persists & executes in backend) */}
            <div className="space-y-3 rounded-lg border border-slate-800 bg-slate-950/50 p-3 text-xs">
                <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                    <label className="block text-[11px] text-slate-400">Start Time (IST)
                        <input
                            type="time"
                            value={rule.schedule.startTime}
                            onChange={(e) => updateRule((c) => ({ ...c, schedule: { ...c.schedule, startTime: e.target.value } }))}
                            className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                        />
                    </label>
                    <label className="block text-[11px] text-slate-400">Stop New Entries (IST)
                        <input
                            type="time"
                            value={rule.schedule.noNewEntryAfter}
                            onChange={(e) => updateRule((c) => ({ ...c, schedule: { ...c.schedule, noNewEntryAfter: e.target.value } }))}
                            className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                        />
                    </label>
                    <label className="block text-[11px] text-slate-400">Square-Off Time (IST)
                        <input
                            type="time"
                            value={rule.schedule.squareOffTime}
                            onChange={(e) => updateRule((c) => ({ ...c, schedule: { ...c.schedule, squareOffTime: e.target.value } }))}
                            className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                        />
                        <label className="mt-1 flex items-center gap-1.5 text-[10px] text-slate-300">
                            <input
                                type="checkbox"
                                checked={Boolean(rule.schedule?.squareOffAtEndTime)}
                                onChange={(e) => updateRule((c) => ({ ...c, schedule: { ...c.schedule, squareOffAtEndTime: e.target.checked } }))}
                                className="accent-cyan-500"
                            />
                            Square off open trades at end time
                        </label>
                    </label>
                    <label className="block text-[11px] text-slate-400">Entry Mode (Original 1m)
                        <select
                            value={rule.entryTrigger?.mode || 'CANDLE_GREEN_TICK'}
                            onChange={(e) => updateRule((c) => ({ ...c, entryTrigger: { ...c.entryTrigger, mode: e.target.value } }))}
                            className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                        >
                            <option value="CANDLE_GREEN_TICK">Original Green Tick</option>
                            <option value="CANDLE_GREEN_CLOSE">Original Green Close</option>
                        </select>
                    </label>
                </div>

                <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-5">
                    <label className="block text-[11px] text-slate-400">Lots
                        <input
                            type="number"
                            min="1"
                            value={rule.lots}
                            onChange={(e) => updateRule((c) => ({ ...c, lots: Math.max(1, parseInt(e.target.value, 10) || 1) }))}
                            className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                        />
                    </label>
                    <div className="block text-[11px] text-slate-400">
                        <label className="block text-[11px] text-slate-400">
                            Initial Stop <span className="text-rose-400">*</span>
                            <select
                                value={rule.haHold?.initialStopEnabled == null ? '' : rule.haHold.initialStopEnabled ? 'STOP' : 'NONE'}
                                onChange={(e) => updateHaHold({ initialStopEnabled: { '': null, STOP: true, NONE: false }[e.target.value] })}
                                className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                            >
                                <option value="">Choose…</option>
                                <option value="STOP">Stop below the cost</option>
                                <option value="NONE">No stop</option>
                            </select>
                        </label>
                        {rule.haHold?.initialStopEnabled ? (
                            <>
                                <input
                                    type="number"
                                    min="0"
                                    step="0.5"
                                    required
                                    placeholder="Buffer pts (e.g. 2)"
                                    value={rule.haHold?.stopBufferPts ?? ''}
                                    onChange={(e) => updateHaHold({ stopBufferPts: e.target.value === '' ? '' : Math.max(0, Number(e.target.value)) })}
                                    className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                                />
                                {rule.haHold?.stopBufferPts !== '' && rule.haHold?.stopBufferPts !== null && Number(rule.haHold?.stopBufferPts) === 0 && (
                                    <span className="mt-0.5 block text-[10px] text-amber-300">Warning: buffer 0 puts stop right at fill price.</span>
                                )}
                            </>
                        ) : rule.haHold?.initialStopEnabled === false && (
                            <span className="mt-1 block text-[10px] text-amber-300">
                                A price that only falls has no limit: the trade stays open until the square-off.
                            </span>
                        )}
                    </div>
                    <label className="block text-[11px] text-slate-400">Profit Target (pts, 0=off)
                        <input
                            type="number"
                            min="0"
                            step="0.5"
                            value={rule.haHold?.targetPts ?? 0}
                            onChange={(e) => updateHaHold({ targetPts: Math.max(0, Number(e.target.value) || 0) })}
                            className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                        />
                    </label>
                    <label className="block text-[11px] text-slate-400">
                        Max Trades / Day <span className="text-rose-400">*</span>
                        <input
                            type="number"
                            min="1"
                            required
                            placeholder="Required (>=1)"
                            value={rule.maxEntriesPerDay ?? ''}
                            onChange={(e) => updateRule((c) => ({ ...c, maxEntriesPerDay: e.target.value === '' ? '' : Math.max(1, parseInt(e.target.value, 10) || 1) }))}
                            className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                        />
                    </label>
                    <label className="block text-[11px] text-slate-400">
                        Re-entry Delay (s) <span className="text-rose-400">*</span>
                        <input
                            type="number"
                            min="0"
                            max="3600"
                            required
                            placeholder="Required (>=0)"
                            value={rule.reentryDelaySec ?? ''}
                            onChange={(e) => updateRule((c) => ({ ...c, reentryDelaySec: e.target.value === '' ? '' : Math.max(0, parseInt(e.target.value, 10) || 0) }))}
                            className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                        />
                    </label>
                </div>

                <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4 items-end">
                    <div className="space-y-1 rounded border border-slate-800 bg-slate-900/50 p-2">
                        <label className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-200">
                            <input
                                type="checkbox"
                                checked={Boolean(strategySettings.risk?.ctc_enabled)}
                                onChange={(e) => updateStrategyRisk({ ctc_enabled: e.target.checked })}
                                className="accent-cyan-500"
                            />
                            C2C (Cost-to-Cost)
                        </label>
                        <div className="grid grid-cols-2 gap-1.5">
                            <label className="block text-[10px] text-slate-400" title="Once the price was above the cost, coming back to the cost closes the trade. After this many points of profit, the trade closes at cost + Lock instead.">Trigger for Lock (0=off)
                                <input
                                    type="number" min="0" step="0.5"
                                    value={strategySettings.risk?.ctc_trigger_points ?? 0}
                                    onChange={(e) => updateStrategyRisk({ ctc_trigger_points: Math.max(0, Number(e.target.value) || 0) })}
                                    className="mt-0.5 w-full rounded border border-slate-700 bg-slate-950 px-1.5 py-1 text-slate-100"
                                />
                            </label>
                            <label className="block text-[10px] text-slate-400">Lock (0=cost)
                                <input
                                    type="number" min="0" step="0.5"
                                    value={strategySettings.risk?.ctc_lock_points ?? 0}
                                    onChange={(e) => updateStrategyRisk({ ctc_lock_points: Math.max(0, Number(e.target.value) || 0) })}
                                    className="mt-0.5 w-full rounded border border-slate-700 bg-slate-950 px-1.5 py-1 text-slate-100"
                                />
                            </label>
                        </div>
                    </div>

                    <div className="block text-[11px] text-slate-400">
                        <div className="flex items-center gap-1.5">
                            Universal Profit
                            <span className="inline-flex overflow-hidden rounded border border-slate-700 bg-slate-900">
                                {[['AMOUNT', '₹'], ['PERCENT', '%']].map(([mode, label]) => (
                                    <button
                                        key={mode}
                                        type="button"
                                        onClick={() => updateStrategyRisk({ universal_profit_mode: mode })}
                                        className={`px-1.5 py-0.5 text-[10px] font-bold ${universalMode === mode ? 'bg-cyan-500 text-slate-950' : 'text-slate-400'}`}
                                    >
                                        {label}
                                    </button>
                                ))}
                            </span>
                        </div>
                        <input
                            type="number"
                            min="0"
                            step={universalMode === 'PERCENT' ? '0.1' : '100'}
                            value={strategySettings.risk?.universal_profit_value ?? 0}
                            onChange={(e) => updateStrategyRisk({ universal_profit_value: Math.max(0, Number(e.target.value) || 0) })}
                            title={`All Algo 2 trades today (closed + open). ${universalMode === 'PERCENT' ? '% of trading capital' : 'Rupees'}. 0 = off.`}
                            className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                        />
                        <div className="mt-0.5 text-[10px] text-slate-500">{universalNote}</div>
                    </div>

                    <label className="flex items-center gap-2 text-[11px] text-slate-300 pb-2">
                        <input
                            type="checkbox"
                            checked={Boolean(rule.allowSameCandleReentry)}
                            onChange={(e) => updateRule((c) => ({ ...c, allowSameCandleReentry: e.target.checked }))}
                            className="accent-cyan-500"
                        />
                        Allow same-candle re-entry
                    </label>

                    <div className="flex justify-end gap-2">
                        <button
                            type="button"
                            disabled={busy}
                            onClick={() => void saveRule(true)}
                            className="rounded-lg bg-emerald-500 hover:bg-emerald-400 px-3 py-2 text-xs font-bold text-slate-950 disabled:opacity-50"
                        >
                            {busy ? 'Saving...' : 'Save & Enable'}
                        </button>
                        <button
                            type="button"
                            disabled={busy}
                            onClick={() => void saveRule(null)}
                            className="rounded-lg bg-cyan-500 hover:bg-cyan-400 px-3 py-2 text-xs font-bold text-slate-950 disabled:opacity-50"
                        >
                            Save Rule
                        </button>
                    </div>
                </div>
            </div>
        </section>
    );
}
