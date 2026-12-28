import { useEffect, useMemo, useRef, useState } from 'react';
import { useApi } from '../lib/apiContext';
import { useKeep, useKeptState, useRestored } from '../lib/keptState';
import { CandleChart } from './CandleChart';
import { INTERVAL_SECONDS, applyTickToBar, bucketTime, mergeLiveCandle, sanitizeCandles } from '../lib/indicators';
import { reasonText } from '../lib/replayResults';
import { LtpNote } from './LtpNote';
import { evaluateHaHoldFromOriginal, haHoldMarkers, haHoldTradesForSymbol } from '../lib/haHoldChartState';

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
    id: 'algo2',
    enabled: false,
    lots: 1,
    strikeSelection: {
        enabled: true,
        underlying: 'NIFTY',
        expiry: '',
        optionType: 'BOTH',
        mode: 'ATM_OFFSET',
        moneyness: 'ATM',
        targetDelta: 0.5,
        strikePrice: 0
    }
};

const DEFAULT_STRATEGY_RISK = {
    universal_profit_mode: 'PERCENT',
    universal_profit_value: 0
};

const FALLBACK_UNDERLYINGS = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX'];

const sameSym = (a, b) => String(a || '').toUpperCase() === String(b || '').toUpperCase();
const formatTime = (ms) => new Date(ms).toLocaleTimeString('en-IN', { hour12: false, timeZone: 'Asia/Kolkata' });

/**
 * A candle of the market hours, 09:15 to 15:30 in India. When the app is opened outside of them, the feed sends an old
 * price, which would be drawn as a candle of that moment.
 */
const inMarketHours = ({ time }) => {
    const minutes = Math.floor(((Number(time) + 19_800) % 86_400) / 60);
    return minutes >= 555 && minutes <= 930;
};

/** The strike is the nearest one (ATM) or an exact one. Other ways of choosing it from before become ATM. */
const plainStrike = (selection) => (selection.mode === 'EXACT_STRIKE' ? selection : { ...selection, mode: 'ATM_OFFSET', moneyness: 'ATM' });

const NOT_BUYING_TEXT = {
    DISABLED: 'Algo 2 is OFF',
    PAUSED: 'stopped by Exit All',
    RISK_LOCKED: 'the risk rules have halted trading',
    WAITING_BROKER_SYNC: 'waiting for the broker',
    WAITING_FOR_START_TIME: 'waiting for 09:15',
    NO_NEW_ENTRIES: 'the day is over (15:15)',
    SQUARED_OFF: 'the day is over (15:15)',
    PROFIT_TARGET_DONE: 'the Universal Profit is reached, done for today',
    ENTERING: 'green, the buy order is on its way'
};

/** One side: is its trade placed (✓) or not (✗), and why not. */
function SideTick({ label, symbol, entry, initial, ltp, state, note }) {
    const price = (value) => `₹${Number(value).toFixed(2)}`;
    const missed = !entry && state === 'SCANNING_GREEN_ENTRY' && initial && ltp > initial.price && note;
    let text;
    if (entry) {
        text = `Trade placed: bought at ${price(entry.entryPrice)}, sells at the Initial ${price(entry.initialPoint)}`;
    } else if (state && state !== 'SCANNING_GREEN_ENTRY') {
        text = `No trade: ${NOT_BUYING_TEXT[state] || state}`;
    } else if (!initial) {
        text = `No trade: ${note || 'waiting for the first live price'}`;
    } else if (missed) {
        text = `Green, but no trade: ${note.replace(/\.$/, '')}. Algo 2 does not try again by itself. It buys when the price was back at ${price(initial.price)} and goes above it again.`;
    } else {
        text = `No trade: not green yet, it buys above ${price(initial.price)}`;
    }
    return (
        <div className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-xs ${entry ? 'border-emerald-500/50 bg-emerald-950/40 text-emerald-200' : missed ? 'border-amber-500/60 bg-amber-950/40 text-amber-200' : 'border-slate-700 bg-slate-950/60 text-slate-300'}`}>
            <span className={`text-base font-bold leading-4 ${entry ? 'text-emerald-400' : 'text-rose-400'}`}>{entry ? '✓' : '✗'}</span>
            <div className="min-w-0">
                <div><strong>{label}</strong> <span className="font-mono text-[11px]">{symbol || '—'}</span>{ltp > 0 && <span className="ml-2 font-mono">LTP {price(ltp)}</span>}</div>
                <div className="text-[11px]">{text}</div>
            </div>
        </div>
    );
}

function describeRule(item) {
    if (item?.strikeSelection?.enabled) {
        const s = item.strikeSelection;
        const strikePart = s.mode === 'EXACT_STRIKE' && s.strikePrice ? `${s.strikePrice}` : 'ATM';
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
    tradeLog = [],
    misses = [],
    initial = null,
    wide = false
}) {
    const [allCandles, setCandles] = useState([]);
    const [lastCandle, setLiveCandle] = useState(null);
    const candles = useMemo(() => allCandles.filter(inMarketHours), [allCandles]);
    const liveCandle = lastCandle && inMarketHours(lastCandle) ? lastCandle : null;
    const [notice, setNotice] = useState('');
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
        () => evaluateHaHoldFromOriginal(originalBars, { trades, liveLtp: ltp > 0 ? ltp : null, initial }),
        [originalBars, trades, ltp, initial?.at, initial?.price]
    );

    const priceLines = useMemo(() => {
        const level = Number(initial?.price || haHoldEval.entryLevel || 0);
        if (level > 0) {
            return [{
                price: level,
                color: '#10b981',
                lineWidth: 2,
                lineStyle: 'dashed',
                title: `Initial ₹${level.toFixed(2)}`
            }];
        }
        return [];
    }, [haHoldEval.entryLevel, initial?.price]);

    // The same marks stay the same object, so that the charts are drawn again only when a mark is new.
    const markersKey = JSON.stringify(haHoldMarkers(tradeLog, symbol, misses, initial));
    const markers = useMemo(() => JSON.parse(markersKey), [markersKey]);

    if (!symbol) {
        return (
            <div className="rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-8 text-center text-xs text-slate-400">
                {title}: select a strike below.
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
                            GREEN · Initial ₹{Number(haHoldEval.entryLevel).toFixed(2)}
                        </span>
                    ) : haHoldEval.state === 'RED' ? (
                        <span className="rounded-full border border-rose-500/40 bg-rose-500/20 px-2 py-0.5 text-[10px] font-bold text-rose-300">
                            RED · Initial ₹{Number(haHoldEval.entryLevel).toFixed(2)}
                        </span>
                    ) : haHoldEval.state === 'AT_COST' ? (
                        <span className="rounded-full border border-slate-600 bg-slate-800 px-2 py-0.5 text-[10px] font-bold text-slate-200">
                            AT COST · Initial ₹{Number(haHoldEval.entryLevel).toFixed(2)}
                        </span>
                    ) : (
                        <span className="rounded-full border border-slate-700 bg-slate-900 px-2 py-0.5 text-[10px] text-slate-400">
                            NO TRADE{initial ? ` · Initial ₹${Number(initial.price).toFixed(2)}` : ''}
                        </span>
                    )}
                    {ltp > 0 && <span className="text-[11px] font-mono text-slate-300">LTP ₹{ltp.toFixed(2)}</span>}
                </div>
            </div>

            <div className={wide ? 'grid gap-3 xl:grid-cols-2' : 'space-y-3'}>
                <div className="min-w-0 space-y-1">
                    <div className="px-1 text-[11px] font-bold text-slate-200">Original chart <span className="font-normal text-slate-400">· real prices, Algo 2 trades on these</span></div>
                    <CandleChart
                        candles={candles}
                        liveCandle={liveCandle}
                        interval="ONE_MINUTE"
                        feedState={feedState}
                        symbol={symbol}
                        notice={notice}
                        markers={markers}
                        priceLines={priceLines}
                        barColorOverrides={haHoldEval.colorByTime}
                        chartTypeOverride="candle"
                    />
                </div>
                <div className="min-w-0 space-y-1">
                    <div className="px-1 text-[11px] font-bold text-slate-200">Heikin-Ashi <span className="font-normal text-slate-400">· averaged candles, only to look at · green = above the Initial, red = below it</span></div>
                    <CandleChart
                        candles={candles}
                        liveCandle={liveCandle}
                        interval="ONE_MINUTE"
                        feedState={feedState}
                        symbol={symbol}
                        notice={notice}
                        chartTypeOverride="heikin"
                        indicatorOverride={NO_INDICATORS_OVERRIDE}
                        markers={markers}
                        priceLines={priceLines}
                        barColorOverrides={haHoldEval.colorByTime}
                    />
                </div>
            </div>
        </div>
    );
}

export function HaHoldPanel({
    feedState = null,
    ticks = {},
    subscribeChart,
    unsubscribeChart,
    addCandleListener,
    chosenChart = null,
    onChartChosen
}) {
    const { apiGet, apiPost } = useApi();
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
    // After a refresh the choices that are not saved yet are still there.
    const before = useRestored('algo2Form');
    const [rule, setRule] = useState(before?.rule || {
        ...DEFAULT_RULE,
        // The strike chosen before, also when it was not saved: the screen shows what the Replay Lab records.
        strikeSelection: plainStrike({ ...DEFAULT_RULE.strikeSelection, ...(chosenChart?.strikeSelection || {}), enabled: true })
    });
    const [strategySettings, setStrategySettings] = useState(before?.settings || {
        allowSameContractAcrossStrategies: false,
        risk: { ...DEFAULT_STRATEGY_RISK }
    });
    const [underlyings, setUnderlyings] = useState(FALLBACK_UNDERLYINGS);
    const [expiries, setExpiries] = useState([]);
    const [resolvedContracts, setResolvedContracts] = useState(null);
    const [resolvedStrike, setResolvedStrike] = useState(null);
    const [chainData, setChainData] = useState(null);
    const [chainLoading, setChainLoading] = useState(false);
    const [showOptionChain, setShowOptionChain] = useKeptState('algo2ShowChain', true);
    const [selectedChartLeg, setSelectedChartLeg] = useKeptState('algo2Side', 'BOTH');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [savedMsg, setSavedMsg] = useState('');
    const dirtyRef = useRef(Boolean(before?.rule));
    // Counts the edits: an answer of the backend must not replace what was typed after the question.
    const editsRef = useRef(0);
    const settingsDirtyRef = useRef(Boolean(before?.settings));
    useKeep('algo2Form', { rule: dirtyRef.current ? rule : null, settings: settingsDirtyRef.current ? strategySettings : null });
    const initializedRef = useRef(false);

    // The Replay Lab records the chart on this screen, saved or not.
    useEffect(() => {
        onChartChosen?.({ strikeSelection: rule.strikeSelection });
    }, [rule.strikeSelection, onChartChosen]);

    const applyStoredRule = (stored) => {
        if (!stored) return;
        setRule({
            id: stored.id,
            accountId: stored.accountId ?? null,
            lots: stored.lots || 1,
            // While it is off, the strike that was chosen last on this screen counts, saved or not.
            strikeSelection: plainStrike({ ...DEFAULT_RULE.strikeSelection, ...((!stored.enabled && chosenChart?.strikeSelection) || stored.strikeSelection || {}), enabled: true })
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

    // The strikes of the chain, and the chosen one also when the chain does not show it.
    const strikeChoices = Array.from(new Set([
        ...liveChainRows.map((row) => Number(row.strikePrice)),
        ...(rule.strikeSelection.mode === 'EXACT_STRIKE' ? [Number(rule.strikeSelection.strikePrice)] : [])
    ])).filter((strike) => strike > 0).sort((a, b) => a - b);

    const updateRule = (updater) => {
        dirtyRef.current = true;
        editsRef.current += 1;
        setSavedMsg('');
        setRule(updater);
    };

    const updateStrategyRisk = (patch) => {
        settingsDirtyRef.current = true;
        setSavedMsg('');
        setStrategySettings((curr) => ({ ...curr, risk: { ...DEFAULT_STRATEGY_RISK, ...(curr.risk || {}), ...patch } }));
    };

    const updateStrike = (patch) => {
        updateRule((curr) => ({ ...curr, strikeSelection: { ...DEFAULT_RULE.strikeSelection, ...(curr.strikeSelection || {}), ...patch } }));
    };

    const saveStrategySettings = async () => {
        await apiPost('/api/ha-hold/settings', { risk: strategySettings.risk });
        settingsDirtyRef.current = false;
    };

    const savedRules = Array.isArray(status.rules) ? status.rules : [];
    const isOn = Boolean((status.masterEnabled ?? status.enabled) && !status.entriesPaused && savedRules.find((item) => item.id === rule.id)?.enabled);

    /** ON saves what is on the screen; the price of that moment is the Initial. OFF sells the open trades and buys nothing more. */
    const switchAlgo = async () => {
        setBusy(true);
        setError('');
        setSavedMsg('');
        try {
            if (isOn) {
                await apiPost('/api/ha-hold/rules', { ...savedRules.find((item) => item.id === rule.id), enabled: false });
                setSavedMsg(Object.keys(status.activeEntries || {}).length > 0
                    ? 'Algo 2 is OFF. Its open trades are being sold now.'
                    : 'Algo 2 is OFF.');
            } else {
                await saveStrategySettings();
                // Only the strike on this screen trades.
                for (const item of savedRules) {
                    if (item.enabled && item.id !== rule.id) await apiPost('/api/ha-hold/rules', { ...item, enabled: false });
                }
                await apiPost('/api/ha-hold/rules', { ...rule, enabled: true });
                if (!(status.masterEnabled ?? status.enabled) || status.entriesPaused) await apiPost('/api/ha-hold/master', { enabled: true });
                setSavedMsg(`Algo 2 is ON: ${describeRule(rule)}. Each side is bought when its price goes above its Initial.`);
            }
            dirtyRef.current = false;
            await refresh(rule.id);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Algo 2 could not be switched');
            await refresh(null);
        } finally {
            setBusy(false);
        }
    };

    const ceTarget = useMemo(() => {
        const entries = status.activeEntries || {};
        const legs = status.legContracts?.[rule.id] || {};
        const entry = entries[`${rule.id}:CE`] || (rule.strikeSelection?.optionType === 'CE' ? entries[rule.id] : null);
        // While it is on, the strike stays the one of the moment it was switched on.
        const contract = (isOn && legs.CE) || resolvedContracts?.CE || (resolvedStrike?.optionType === 'CE' ? resolvedStrike : null) || legs.CE || null;
        return {
            symbol: entry?.symbol || contract?.symbol || '',
            token: String(entry?.token || contract?.token || ''),
            exchange: entry?.exchange || contract?.exchange || 'NFO',
            entry
        };
    }, [rule.id, rule.strikeSelection?.optionType, status.activeEntries, status.legContracts, resolvedContracts, resolvedStrike, isOn]);

    const peTarget = useMemo(() => {
        const entries = status.activeEntries || {};
        const legs = status.legContracts?.[rule.id] || {};
        const entry = entries[`${rule.id}:PE`] || (rule.strikeSelection?.optionType === 'PE' ? entries[rule.id] : null);
        // While it is on, the strike stays the one of the moment it was switched on.
        const contract = (isOn && legs.PE) || resolvedContracts?.PE || (resolvedStrike?.optionType === 'PE' ? resolvedStrike : null) || legs.PE || null;
        return {
            symbol: entry?.symbol || contract?.symbol || '',
            token: String(entry?.token || contract?.token || ''),
            exchange: entry?.exchange || contract?.exchange || 'NFO',
            entry
        };
    }, [rule.id, rule.strikeSelection?.optionType, status.activeEntries, status.legContracts, resolvedContracts, resolvedStrike, isOn]);

    const { optionType } = rule.strikeSelection;
    const legKeyOf = (type) => (optionType === 'BOTH' ? `${rule.id}:${type}` : rule.id);
    const ltpOf = (symbol) => {
        const packet = ticks?.[symbol];
        return Number(packet?.tick?.ltp ?? packet?.ltp ?? 0);
    };

    const ceTrades = useMemo(
        () => haHoldTradesForSymbol(status.tradeLog, status.activeEntries, ceTarget.symbol),
        [status.tradeLog, status.activeEntries, ceTarget.symbol]
    );
    const peTrades = useMemo(
        () => haHoldTradesForSymbol(status.tradeLog, status.activeEntries, peTarget.symbol),
        [status.tradeLog, status.activeEntries, peTarget.symbol]
    );
    // Both sides, or the one that is chosen, as the switches above the charts say.
    const sides = [
        { type: 'CE', label: 'CALL (CE)', target: ceTarget, trades: ceTrades, accentClass: 'text-emerald-300', borderClass: 'border-emerald-500/30' },
        { type: 'PE', label: 'PUT (PE)', target: peTarget, trades: peTrades, accentClass: 'text-rose-300', borderClass: 'border-rose-500/30' }
    ].filter(({ type }) => optionType === 'BOTH' || optionType === type)
        .map((side) => ({ ...side, legKey: legKeyOf(side.type), initial: (isOn && status.initials?.[legKeyOf(side.type)]) || null }));
    const shownSides = sides.filter(({ type }) => optionType !== 'BOTH' || selectedChartLeg === 'BOTH' || selectedChartLeg === type);

    const universalValue = Number(strategySettings.risk?.universal_profit_value || 0);
    const up = status.universalProfit || null;
    const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
    const universalNote = !(universalValue > 0)
        ? '0 = no goal. Counts all Algo 2 trades of today after charges.'
        : up?.hit
            ? `Reached at ${formatTime(up.hit.at)} (Net ${inr(up.hit.pnl)}). Algo 2 stopped for today.`
            : strategySettings.risk.universal_profit_mode !== 'PERCENT'
                ? `The goal saved before is ${inr(universalValue)}. It counts until you enter a %.`
                : !(up?.invested > 0)
                ? `${universalValue}% of the money put into the trades. The rupees are known after the first buy.`
                : `Net ${inr(up.netDayPnl)} of ${inr((up.invested * universalValue) / 100)} = ${universalValue}% of ${inr(up.invested)} (Gross ${inr(up?.grossDayPnl)}, Chg ${inr(up?.chargesPaid)})`;
    const activeEntryList = useMemo(
        () => Object.entries(status.activeEntries || {}).map(([legKey, entry]) => {
            const sym = entry?.symbol || '';
            const pkt = sym ? ticks?.[sym] : null;
            const liveLtp = Number(pkt?.tick?.ltp ?? pkt?.ltp ?? entry?.entryPrice ?? 0);
            const entryPx = Number(entry?.entryPrice ?? 0);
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
                    entryAtLtp: openRow?.filledAtLtp,
                    exitAtLtp: item.filledAtLtp,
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
                    <h2 className="text-sm font-bold text-slate-100">Algo 2</h2>
                    <p className="text-[11px] text-slate-400">
                        The price at the moment of ON is the Initial, one for the CALL and one for the PUT. A side is bought when its own price goes above its Initial (green) and sold when the price is back at the Initial or below it. Green again, it buys again. If a buy is refused, you only get a message: it is not tried again until the price was back at the Initial. The Universal Profit ends the day. OFF, or 15:15, sells the open trades.
                    </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        disabled={busy}
                        onClick={() => void switchAlgo()}
                        aria-pressed={isOn}
                        className={`rounded-lg px-5 py-2 text-sm font-bold disabled:opacity-50 ${isOn ? 'bg-emerald-500 text-slate-950' : 'bg-slate-800 text-slate-200 hover:bg-slate-700'}`}
                    >
                        {busy ? 'Wait…' : isOn ? 'Algo 2 ON' : 'Algo 2 OFF'}
                    </button>
                </div>
            </div>

            {status.entriesPaused && (
                <p className="rounded-lg border border-amber-500/40 bg-amber-950/40 px-3 py-2 text-xs text-amber-200">
                    Algo 2 was stopped by Exit All ({status.pauseReason || 'MANUAL_EXIT_ALL'}). Switch it ON to trade again.
                </p>
            )}
            {status.risk?.halted && (
                <div className="rounded-lg border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
                    Global Risk Halt Active ({status.risk.haltReason}) — BOTH Algo 1 and Algo 2 (HA Hold) are halted until unlocked.
                </div>
            )}
            {error && <p className="rounded-lg border border-rose-500/30 bg-rose-950/30 px-3 py-2 text-xs text-rose-300">{error}</p>}
            {savedMsg && <p className="rounded-lg border border-emerald-500/30 bg-emerald-950/30 px-3 py-2 text-xs text-emerald-300">{savedMsg}</p>}

            {/* Is the trade of each side placed or not, and why not */}
            <div className={`grid gap-2 ${sides.length > 1 ? 'sm:grid-cols-2' : ''}`}>
                {sides.map(({ type, label, target, legKey, initial }) => (
                    <SideTick
                        key={type}
                        label={label}
                        symbol={target.symbol}
                        entry={status.activeEntries?.[legKey]}
                        initial={initial}
                        ltp={ltpOf(target.symbol)}
                        state={isOn ? status.ruleStates?.[legKey] : 'DISABLED'}
                        note={status.legNotes?.[legKey]?.text}
                    />
                ))}
            </div>

            {/* Which side the charts show */}
            {rule.strikeSelection?.enabled && rule.strikeSelection.optionType === 'BOTH' && (
                <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-slate-400">Chart View:</span>
                    {[
                        { id: 'BOTH', label: 'CE & PE Side-by-Side' },
                        { id: 'CE', label: 'CALL (CE)' },
                        { id: 'PE', label: 'PUT (PE)' }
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

            <div className={shownSides.length > 1 ? 'grid gap-3 xl:grid-cols-2' : ''}>
                {shownSides.map(({ type, label, target, trades, initial, accentClass, borderClass }) => (
                    <Algo2ContractPane
                        key={type}
                        title={`${label} · Algo 2`}
                        accentClass={accentClass}
                        borderClass={borderClass}
                        symbol={target.symbol}
                        token={target.token}
                        exchange={target.exchange}
                        feedState={feedState}
                        ticks={ticks}
                        subscribeChart={subscribeChart}
                        unsubscribeChart={unsubscribeChart}
                        addCandleListener={addCandleListener}
                        trades={trades}
                        tradeLog={status.tradeLog}
                        misses={status.misses}
                        initial={initial}
                        wide={shownSides.length === 1}
                    />
                ))}
            </div>

            {/* Active Trades (removed immediately on exit) & Closed Trade History (kept with exit reason & P&L) */}
            <div className="grid gap-3 lg:grid-cols-2 text-xs">
                <div className="space-y-2 rounded-lg border border-emerald-500/25 bg-slate-950/60 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-bold text-emerald-300">Active Trades ({activeEntryList.length})</span>
                    </div>
                    {activeEntryList.length === 0 ? (
                        <p className="py-3 text-center text-[11px] text-slate-500">
                            {isOn ? 'No open trade now. It buys when the price goes above the Initial.' : 'No open trade. Switch Algo 2 ON to start.'}
                        </p>
                    ) : (
                        <div className="overflow-x-auto">
                            <table className="w-full text-[11px]">
                                <thead>
                                    <tr className="border-b border-slate-800 text-left text-slate-500">
                                        <th className="py-1 pr-2">Contract</th>
                                        <th className="py-1 pr-2">Initial</th>
                                        <th className="py-1 pr-2">Bought at</th>
                                        <th className="py-1 pr-2">LTP</th>
                                        <th className="py-1 pr-2">Qty</th>
                                        <th className="py-1 pr-2">Live P&amp;L</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {activeEntryList.map((t) => (
                                        <tr key={t.legKey} className="border-b border-slate-800/60 text-slate-200">
                                            <td className="py-1.5 pr-2 font-mono font-semibold">{t.symbol}</td>
                                            <td className="py-1.5 pr-2 font-mono text-emerald-300">₹{Number(t.initialPoint ?? t.entryPx).toFixed(2)}</td>
                                            <td className="py-1.5 pr-2 font-mono">₹{t.entryPx.toFixed(2)}<LtpNote show={t.filledAtLtp} /></td>
                                            <td className="py-1.5 pr-2 font-mono">₹{t.liveLtp.toFixed(2)}</td>
                                            <td className="py-1.5 pr-2 font-mono">{t.quantity}</td>
                                            <td className={`py-1.5 pr-2 font-mono font-bold ${t.livePnl >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                                                {t.livePnl >= 0 ? '+' : ''}₹{t.livePnl.toFixed(2)}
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
                                                {h.entryPrice != null ? `₹${h.entryPrice.toFixed(2)}` : '—'}<LtpNote show={h.entryAtLtp} /> → {h.exitPrice != null ? `₹${h.exitPrice.toFixed(2)}` : 'UNKNOWN'}<LtpNote show={h.exitAtLtp} />
                                            </td>
                                            <td className="py-1 pr-2 font-mono">{h.quantity}</td>
                                            <td className={`py-1 pr-2 font-mono font-bold ${Number(h.netPnl || 0) >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                                                {h.netPnl != null ? `${Number(h.netPnl) >= 0 ? '+' : ''}₹${Number(h.netPnl).toFixed(2)}` : '—'}
                                            </td>
                                            <td className="py-1">
                                                <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-semibold text-cyan-200">
                                                    {reasonText(h.exitReason)}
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
                    {isOn && <span className="text-[11px] text-amber-300">Switch Algo 2 OFF to change these.</span>}
                </div>

                <fieldset disabled={isOn || busy} className="min-w-0 space-y-3 disabled:opacity-60">
                    <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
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
                        <label className="block text-[11px] text-slate-400">Strike
                            <select
                                value={rule.strikeSelection.mode === 'EXACT_STRIKE' ? String(rule.strikeSelection.strikePrice) : ''}
                                onChange={(e) => updateStrike(e.target.value
                                    ? { mode: 'EXACT_STRIKE', strikePrice: Number(e.target.value) }
                                    : { mode: 'ATM_OFFSET', moneyness: 'ATM' })}
                                className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                            >
                                <option value="">ATM (nearest to the index)</option>
                                {strikeChoices.map((strike) => <option key={strike} value={String(strike)}>{strike}</option>)}
                            </select>
                        </label>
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
                    <div className="grid gap-2.5 sm:grid-cols-2">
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
                        Universal Profit (% of the money in the trades)
                        <input
                            type="number"
                            min="0"
                            step="any"
                            value={strategySettings.risk?.universal_profit_mode === 'PERCENT' ? strategySettings.risk.universal_profit_value ?? 0 : ''}
                            onChange={(e) => updateStrategyRisk({ universal_profit_mode: 'PERCENT', universal_profit_value: Math.max(0, Number(e.target.value) || 0) })}
                            title="All Algo 2 trades of today (closed and open), after charges, in % of the money put into the trades (the biggest buy of each side). 0 = no goal."
                            className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                        />
                        <div className="mt-0.5 text-[10px] text-slate-500">{universalNote}</div>
                    </div>
                    </div>
                </fieldset>
            </div>
        </section>
    );
}
