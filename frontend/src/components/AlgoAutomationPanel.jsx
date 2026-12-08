import { useEffect, useMemo, useRef, useState } from 'react';
import { apiDelete, apiGet, apiPost } from '../lib/api';

const DEFAULT_RULE = {
    id: 'default',
    enabled: false,
    lots: 1,
    signalSource: 'CONTRACT',
    chartType: 'candle',
    symboltoken: '',
    exchange: 'NSE',
    tradingsymbol: '',
    timeframe: 'ONE_MINUTE',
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
    schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' },
    entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0, indicatorCondition: 'SMA_CROSS_UP' },
    exitTrigger: { mode: 'CANDLE_RED_TICK_START', tickBufferPoints: 0, indicatorCondition: 'SMA_CROSS_DOWN' }
};

const FALLBACK_UNDERLYINGS = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX'];

const MONEYNESS_OPTIONS = [
    'ITM5', 'ITM4', 'ITM3', 'ITM2', 'ITM1',
    'ATM',
    'OTM1', 'OTM2', 'OTM3', 'OTM4', 'OTM5'
];

const TIMEFRAME_OPTIONS = [
    { value: 'ONE_MINUTE', label: '1 minute' },
    { value: 'TWO_MINUTE', label: '2 minute' },
    { value: 'THREE_MINUTE', label: '3 minute' },
    { value: 'FIVE_MINUTE', label: '5 minute' },
    { value: 'TEN_MINUTE', label: '10 minute' },
    { value: 'FIFTEEN_MINUTE', label: '15 minute' },
    { value: 'THIRTY_MINUTE', label: '30 minute' },
    { value: 'ONE_HOUR', label: '1 hour' }
];

const CHART_TYPE_OPTIONS = [
    { value: 'candle', label: 'Candle (Candlestick)' },
    { value: 'bar', label: 'OHLC Bars' },
    { value: 'heikin', label: 'Heikin Ashi' },
    { value: 'line', label: 'Line' },
    { value: 'area', label: 'Area' },
    { value: 'baseline', label: 'Baseline' },
    { value: 'histogram', label: 'Histogram' },
    { value: 'mountain', label: 'Mountain' },
    { value: 'step', label: 'Step Line' }
];

const ENTRY_INDICATOR_CONDITIONS = [
    { value: 'SMA_CROSS_UP', label: 'SMA Cross Up' },
    { value: 'EMA_CROSS_UP', label: 'EMA Cross Up' },
    { value: 'SUPERTREND_BUY', label: 'Supertrend Flip Bullish' },
    { value: 'RSI_OVERSOLD_CROSS_UP', label: 'RSI Crosses Above Oversold' },
    { value: 'MACD_CROSS_UP', label: 'MACD Cross Above Signal' }
];

const EXIT_INDICATOR_CONDITIONS = [
    { value: 'SMA_CROSS_DOWN', label: 'SMA Cross Down' },
    { value: 'EMA_CROSS_DOWN', label: 'EMA Cross Down' },
    { value: 'SUPERTREND_SELL', label: 'Supertrend Flip Bearish' },
    { value: 'RSI_OVERBOUGHT_CROSS_DOWN', label: 'RSI Crosses Below Overbought' },
    { value: 'MACD_CROSS_DOWN', label: 'MACD Cross Below Signal' }
];

function makeRuleId(prefix = 'rule') {
    const clean = String(prefix || 'rule').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'rule';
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
    return item?.tradingsymbol || item?.id || 'Unconfigured Rule';
}

const DEFAULT_RISK = {
    sl_enabled: false,
    sl_points: 10,
    ctc_enabled: false,
    ctc_trigger_points: 10,
    pl_enabled: false,
    pl_trigger_amount: 1000,
    pl_lock_amount: 500,
    ue_enabled: false,
    ue_max_loss: 5000,
    ue_max_profit: 5000,
    ue_profit_mode: 'AMOUNT',
    csl_enabled: false,
    csl_max_count: 3
};

export function AlgoAutomationPanel({ selectedSymbol = '', preset = null }) {
    const [status, setStatus] = useState({ enabled: false, stopAll: false, ruleStates: {}, legContracts: {}, risk: null, rules: [] });
    const [rule, setRule] = useState({ ...DEFAULT_RULE, tradingsymbol: selectedSymbol });
    const [riskForm, setRiskForm] = useState(DEFAULT_RISK);
    const [underlyings, setUnderlyings] = useState(FALLBACK_UNDERLYINGS);
    const [underlyingQuery, setUnderlyingQuery] = useState('');
    const [expiries, setExpiries] = useState([]);
    const [suggestions, setSuggestions] = useState([]);
    const [resolvedStrike, setResolvedStrike] = useState(null);
    const [resolvedContracts, setResolvedContracts] = useState(null);
    const [strikeError, setStrikeError] = useState('');
    const [resolvingStrike, setResolvingStrike] = useState(false);
    const [syncingMaster, setSyncingMaster] = useState(false);
    const [busy, setBusy] = useState(false);
    const [riskBusy, setRiskBusy] = useState(false);
    const [error, setError] = useState('');
    const [savedMsg, setSavedMsg] = useState('');
    const dirtyRef = useRef(false);
    const riskDirtyRef = useRef(false);
    const initializedRef = useRef(false);
    const appliedPresetRef = useRef(0);

    const applyStoredRule = (stored) => {
        if (!stored) return;
        setRule({
            ...DEFAULT_RULE,
            ...stored,
            strikeSelection: { ...DEFAULT_RULE.strikeSelection, ...(stored.strikeSelection || {}) },
            schedule: { ...DEFAULT_RULE.schedule, ...(stored.schedule || {}) },
            entryTrigger: { ...DEFAULT_RULE.entryTrigger, ...(stored.entryTrigger || {}) },
            exitTrigger: { ...DEFAULT_RULE.exitTrigger, ...(stored.exitTrigger || {}) }
        });
    };

    const loadUnderlyings = async () => {
        try {
            const res = await apiGet('/api/options/underlyings');
            if (res?.ok && Array.isArray(res.data) && res.data.length > 0) {
                setUnderlyings(res.data.map((u) => String(u).trim().toUpperCase()).filter(Boolean));
            }
        } catch {
            // Keep fallback list
        }
    };

    const refresh = async (forceSyncRuleId = null) => {
        try {
            const nextStatus = await apiGet('/api/algo/status');
            setStatus(nextStatus);
            if (!riskDirtyRef.current && nextStatus?.risk?.settings) {
                setRiskForm((prev) => ({ ...prev, ...nextStatus.risk.settings }));
            }
            const rulesList = Array.isArray(nextStatus.rules) ? nextStatus.rules : [];
            if (forceSyncRuleId) {
                const match = rulesList.find((item) => item.id === forceSyncRuleId);
                if (match) {
                    applyStoredRule(match);
                    initializedRef.current = true;
                    dirtyRef.current = false;
                }
            } else if (!initializedRef.current && !dirtyRef.current && rulesList.length > 0) {
                const stored = rulesList.find((item) => item.enabled) || rulesList[0];
                applyStoredRule(stored);
                initializedRef.current = true;
                dirtyRef.current = false;
            }
        } catch {
            // Keep last known status visible.
        }
    };

    useEffect(() => {
        void loadUnderlyings();
        void refresh();
        const timer = setInterval(() => void refresh(null), 3000);
        return () => clearInterval(timer);
    }, []);

    // Apply incoming preset from Option Chain or Trading Panel ("⚡ Automate")
    useEffect(() => {
        if (!preset?.key || appliedPresetRef.current === preset.key) return;
        appliedPresetRef.current = preset.key;
        dirtyRef.current = true;
        initializedRef.current = true;
        setError('');
        setSavedMsg('');

        const rulesList = Array.isArray(status.rules) ? status.rules : [];
        if (preset.mode === 'OPTION') {
            const targetOptionType = preset.optionType || 'BOTH';
            const existing = rulesList.find((r) => (
                r.strikeSelection?.enabled
                && r.strikeSelection.underlying === preset.underlying
                && r.strikeSelection.optionType === targetOptionType
            ));
            if (existing) {
                applyStoredRule({
                    ...existing,
                    tradingsymbol: preset.symbol || existing.tradingsymbol,
                    symboltoken: preset.token || existing.symboltoken,
                    exchange: preset.exchange || existing.exchange || 'NFO',
                    strikeSelection: {
                        ...existing.strikeSelection,
                        enabled: true,
                        underlying: preset.underlying,
                        expiry: preset.expiry || existing.strikeSelection.expiry || '',
                        optionType: targetOptionType,
                        ...(preset.strikePrice ? { mode: 'EXACT_STRIKE', strikePrice: Number(preset.strikePrice) } : {})
                    }
                });
            } else {
                const useId = rulesList.length === 0 ? 'default' : makeRuleId(`${preset.underlying}-${targetOptionType.toLowerCase()}`);
                setRule({
                    ...DEFAULT_RULE,
                    id: useId,
                    enabled: true,
                    tradingsymbol: preset.symbol || '',
                    symboltoken: preset.token || '',
                    exchange: preset.exchange || 'NFO',
                    strikeSelection: {
                        ...DEFAULT_RULE.strikeSelection,
                        enabled: true,
                        underlying: preset.underlying || 'NIFTY',
                        expiry: preset.expiry || '',
                        optionType: targetOptionType,
                        mode: preset.strikePrice ? 'EXACT_STRIKE' : 'ATM_OFFSET',
                        strikePrice: Number(preset.strikePrice || 0),
                        moneyness: 'ATM'
                    }
                });
            }
        } else if (preset.tradingsymbol) {
            const sym = String(preset.tradingsymbol).toUpperCase();
            const existing = rulesList.find((r) => !r.strikeSelection?.enabled && r.tradingsymbol === sym);
            if (existing) {
                applyStoredRule(existing);
            } else {
                const useId = rulesList.length === 0 ? 'default' : makeRuleId(sym);
                setRule({
                    ...DEFAULT_RULE,
                    id: useId,
                    enabled: true,
                    tradingsymbol: sym,
                    symboltoken: '',
                    strikeSelection: { ...DEFAULT_RULE.strikeSelection, enabled: false }
                });
            }
        }
    }, [preset, status.rules]);

    useEffect(() => {
        if (selectedSymbol && !dirtyRef.current && !rule.tradingsymbol && !rule.strikeSelection?.enabled) {
            setRule((current) => ({ ...current, tradingsymbol: selectedSymbol }));
        }
    }, [selectedSymbol, rule.tradingsymbol, rule.strikeSelection?.enabled]);

    // Load available expiries for selected F&O underlying
    useEffect(() => {
        const target = rule.strikeSelection?.underlying;
        if (!rule.strikeSelection?.enabled || !target) {
            setExpiries([]);
            return undefined;
        }
        let active = true;
        void apiGet(`/api/options/expiries?underlying=${encodeURIComponent(target)}`).then((res) => {
            if (!active) return;
            const list = Array.isArray(res?.data) ? res.data : [];
            setExpiries(list);
        }).catch(() => {
            if (active) setExpiries([]);
        });
        return () => { active = false; };
    }, [rule.strikeSelection?.enabled, rule.strikeSelection?.underlying]);

    useEffect(() => {
        if (rule.strikeSelection?.enabled) {
            setSuggestions([]);
            return undefined;
        }
        const query = rule.tradingsymbol.trim();
        if (!dirtyRef.current || query.length < 2) {
            setSuggestions([]);
            return undefined;
        }
        const timer = setTimeout(async () => {
            try {
                const res = await apiGet(`/api/instruments/search?q=${encodeURIComponent(query)}`);
                setSuggestions(Array.isArray(res?.data) ? res.data.slice(0, 8) : []);
            } catch {
                setSuggestions([]);
            }
        }, 250);
        return () => clearTimeout(timer);
    }, [rule.tradingsymbol, rule.strikeSelection?.enabled]);

    const resolveStrikePreview = async (strikeSel = rule.strikeSelection) => {
        if (!strikeSel?.enabled) {
            setResolvedStrike(null);
            setResolvedContracts(null);
            setStrikeError('');
            return;
        }
        setResolvingStrike(true);
        setStrikeError('');
        try {
            const res = await apiPost('/api/algo/resolve-strike', {
                underlying: strikeSel.underlying,
                expiry: strikeSel.expiry || undefined,
                optionType: strikeSel.optionType,
                mode: strikeSel.mode,
                moneyness: strikeSel.moneyness,
                targetDelta: Number(strikeSel.targetDelta || 0.5),
                strikePrice: Number(strikeSel.strikePrice || 0)
            });
            setResolvedStrike(res?.contract || null);
            setResolvedContracts(res?.contracts || null);
        } catch (err) {
            setResolvedStrike(null);
            setResolvedContracts(null);
            setStrikeError(err instanceof Error ? err.message : 'Unable to resolve strike');
        } finally {
            setResolvingStrike(false);
        }
    };

    useEffect(() => {
        if (!rule.strikeSelection?.enabled) {
            setResolvedStrike(null);
            setResolvedContracts(null);
            setStrikeError('');
            return undefined;
        }
        const timer = setTimeout(() => {
            void resolveStrikePreview(rule.strikeSelection);
        }, 300);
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

    const riskSettings = status.risk?.settings || {};
    const maxLossRemaining = riskSettings.ue_enabled
        ? Math.max(0, Number(riskSettings.ue_max_loss || 0) - Math.abs(Math.min(0, Number(status.risk?.dayPnl || 0))))
        : null;
    const currentState = status.ruleStates?.[rule.id] || (rule.enabled ? 'WAITING_FOR_START_TIME' : 'DISABLED');

    const stateLabel = useMemo(() => {
        if (status.stopAll) return 'Paused — Global Stop All Active';
        if (!status.enabled && !rule.enabled) return 'Automation Disabled';
        if (currentState === 'WAITING_FOR_START_TIME') return `Waiting for ${rule.schedule.startTime} IST`;
        if (currentState === 'NO_NEW_ENTRIES') return `No New Entries After ${rule.schedule.noNewEntryAfter} IST`;
        if (currentState === 'SCANNING_GREEN_ENTRY') return 'Scanning for Entry Signal';
        if (currentState === 'ENTERING') return 'Entering Position';
        if (currentState === 'IN_POSITION') return 'In Position — Watching for Exit';
        if (currentState === 'EXITING') return 'Exiting Position';
        if (currentState === 'RISK_LOCKED') return `Blocked by Risk Rule: ${status.risk?.haltReason || 'RISK_LOCKED'}`;
        if (currentState === 'SQUARED_OFF') return 'Squared Off for Today';
        return currentState;
    }, [status.stopAll, status.enabled, rule.enabled, currentState, rule.schedule.startTime, rule.schedule.noNewEntryAfter, status.risk?.haltReason]);

    const updateRuleField = (updater) => {
        dirtyRef.current = true;
        setSavedMsg('');
        setRule(updater);
    };

    const updateStrikeField = (patch) => {
        updateRuleField((current) => ({
            ...current,
            strikeSelection: {
                ...DEFAULT_RULE.strikeSelection,
                ...(current.strikeSelection || {}),
                ...patch
            }
        }));
    };

    const handleSyncInstruments = async () => {
        setSyncingMaster(true);
        setError('');
        setSavedMsg('');
        try {
            const res = await apiPost('/api/instruments/refresh', {});
            await loadUnderlyings();
            setSavedMsg(`Synced ${Number(res?.totalSymbols || 0).toLocaleString('en-IN')} symbols & ${res?.optionUnderlyings || 0} F&O underlyings (including latest IPOs).`);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to refresh instruments');
        } finally {
            setSyncingMaster(false);
        }
    };

    const saveRiskSettings = async (silent = false) => {
        setRiskBusy(true);
        if (!silent) {
            setError('');
            setSavedMsg('');
        }
        try {
            const res = await apiPost('/api/risk/settings', { risk: riskForm });
            if (res?.risk) {
                setRiskForm((prev) => ({ ...prev, ...res.risk }));
            }
            riskDirtyRef.current = false;
            if (!silent) {
                setSavedMsg('Risk management rules saved & active simultaneously on all automated/open positions');
                await refresh(null);
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to save risk settings');
            throw err;
        } finally {
            setRiskBusy(false);
        }
    };

    const updateRiskField = (key, value) => {
        riskDirtyRef.current = true;
        setSavedMsg('');
        setRiskForm((prev) => ({ ...prev, [key]: value }));
    };

    const unlockRiskHalt = async () => {
        setRiskBusy(true);
        setError('');
        setSavedMsg('');
        try {
            await apiPost('/api/risk/reset-day', {});
            setSavedMsg('Risk halt unlocked — automation & trading resumed');
            await refresh(null);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to unlock risk halt');
        } finally {
            setRiskBusy(false);
        }
    };

    const emergencyExitAll = async () => {
        setRiskBusy(true);
        setError('');
        setSavedMsg('');
        try {
            await apiPost('/api/risk/exit-all', {});
            setSavedMsg('Emergency exit dispatched for all tracked risk positions');
            await refresh(null);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to exit positions');
        } finally {
            setRiskBusy(false);
        }
    };

    const save = async (overrideEnabled = null) => {
        setBusy(true);
        setError('');
        setSavedMsg('');
        try {
            if (riskDirtyRef.current) {
                await saveRiskSettings(true);
            }
            const shouldEnable = overrideEnabled !== null ? overrideEnabled : Boolean(rule.enabled || status.enabled);
            const payload = { ...rule, enabled: shouldEnable };
            const res = await apiPost('/api/algo/rules', payload);
            if (res?.rule) applyStoredRule(res.rule);
            dirtyRef.current = false;
            initializedRef.current = true;
            setSuggestions([]);
            setSavedMsg(`Rule & Risk synced (${describeRule(res?.rule || payload)})`);
            await refresh(res?.rule?.id || rule.id);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to save automation rule');
        } finally {
            setBusy(false);
        }
    };

    const toggleMaster = async () => {
        const nextEnabled = !status.enabled;
        setBusy(true);
        setError('');
        setSavedMsg('');
        try {
            if (riskDirtyRef.current) {
                await saveRiskSettings(true);
            }
            const rulesList = Array.isArray(status.rules) ? status.rules : [];
            if (nextEnabled && (rulesList.length === 0 || dirtyRef.current)) {
                if (!rule.strikeSelection?.enabled && !rule.tradingsymbol?.trim() && !rule.symboltoken?.trim()) {
                    throw new Error('Select any stock/IPO symbol or enable Option Strike Selection before turning Automation ON.');
                }
                const saved = await apiPost('/api/algo/rules', { ...rule, enabled: true });
                if (saved?.rule) applyStoredRule(saved.rule);
                dirtyRef.current = false;
                initializedRef.current = true;
            }
            await apiPost('/api/algo/master', { enabled: nextEnabled });
            await refresh(rule.id);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to toggle automation');
        } finally {
            setBusy(false);
        }
    };

    const toggleSingleRule = async (item) => {
        setBusy(true);
        setError('');
        try {
            await apiPost('/api/algo/rules', { ...item, enabled: !item.enabled });
            await refresh(item.id === rule.id ? item.id : null);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to toggle rule');
        } finally {
            setBusy(false);
        }
    };

    const removeSingleRule = async (id) => {
        setBusy(true);
        setError('');
        try {
            await apiDelete(`/api/algo/rules/${encodeURIComponent(id)}`);
            if (rule.id === id) {
                dirtyRef.current = false;
                setRule({ ...DEFAULT_RULE, id: 'default', tradingsymbol: selectedSymbol });
            }
            await refresh(null);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to delete rule');
        } finally {
            setBusy(false);
        }
    };

    const startNewRule = () => {
        dirtyRef.current = true;
        setError('');
        setSavedMsg('');
        setRule({
            ...DEFAULT_RULE,
            id: makeRuleId('rule'),
            enabled: true,
            tradingsymbol: ''
        });
    };

    const savedRules = Array.isArray(status.rules) ? status.rules : [];

    return (
        <section className="panel space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
                <div>
                    <h2 className="text-sm font-bold text-slate-100">Algo Automation (All Stocks, IPOs &amp; Option Chain)</h2>
                    <p className="text-[11px] text-slate-500">Multi-symbol automation for NSE/BSE stocks, newly listed IPOs, and all F&amp;O Option Chain underlyings</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        disabled={syncingMaster}
                        onClick={handleSyncInstruments}
                        className="rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 px-3 py-2 text-xs font-semibold text-cyan-300 disabled:opacity-50"
                        title="Refresh latest Angel One Scrip Master for newly listed IPOs & F&O contracts"
                    >
                        {syncingMaster ? 'Syncing...' : '↻ Sync IPOs & Symbols'}
                    </button>
                    <button
                        type="button"
                        onClick={startNewRule}
                        className="rounded-lg border border-cyan-500/40 bg-cyan-500/15 hover:bg-cyan-500/25 px-3 py-2 text-xs font-bold text-cyan-300"
                    >
                        + Add Symbol / Option Rule
                    </button>
                    <button
                        type="button"
                        disabled={busy}
                        onClick={toggleMaster}
                        className={`rounded-lg px-3 py-2 text-xs font-bold disabled:opacity-50 ${status.enabled ? 'bg-emerald-500 text-slate-950' : 'bg-slate-800 text-slate-300'}`}
                    >
                        {status.enabled ? 'All Automation ON' : 'All Automation OFF'}
                    </button>
                </div>
            </div>

            {error && <p className="rounded-lg border border-rose-500/30 bg-rose-950/30 px-3 py-2 text-xs text-rose-300">{error}</p>}
            {savedMsg && <p className="rounded-lg border border-emerald-500/30 bg-emerald-950/30 px-3 py-2 text-xs text-emerald-300">{savedMsg}</p>}

            {/* Active / Saved Multi-Symbol Rules List */}
            {savedRules.length > 0 && (
                <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                    <div className="flex items-center justify-between text-xs">
                        <span className="font-bold text-slate-200">Configured Automation Rules ({savedRules.length})</span>
                        <span className="text-[11px] text-slate-400">Click any rule to edit or toggle individually</span>
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                        {savedRules.map((item) => {
                            const rState = status.ruleStates?.[item.id] || (item.enabled ? 'WAITING_FOR_START_TIME' : 'DISABLED');
                            const isDual = Boolean(item.strikeSelection?.enabled && item.strikeSelection.optionType === 'BOTH');
                            const ceLegState = isDual ? (status.ruleStates?.[`${item.id}:CE`] || rState) : null;
                            const peLegState = isDual ? (status.ruleStates?.[`${item.id}:PE`] || rState) : null;
                            const isSelected = item.id === rule.id;
                            return (
                                <div
                                    key={item.id}
                                    className={`flex items-center justify-between gap-2 rounded-lg border p-2.5 text-xs ${
                                        isSelected ? 'border-cyan-500/60 bg-cyan-950/25' : 'border-slate-800 bg-slate-900/60'
                                    }`}
                                >
                                    <button
                                        type="button"
                                        onClick={() => {
                                            dirtyRef.current = false;
                                            applyStoredRule(item);
                                        }}
                                        className="min-w-0 flex-1 text-left"
                                    >
                                        <div className="truncate font-bold text-slate-100">{describeRule(item)}</div>
                                        <div className="mt-0.5 truncate text-[10px] text-slate-400">
                                            {item.chartType || 'candle'} · {item.timeframe} · {item.lots || 1} lot(s) · {isDual ? `CE:${ceLegState} | PE:${peLegState}` : rState}
                                        </div>
                                    </button>
                                    <div className="flex items-center gap-1">
                                        <button
                                            type="button"
                                            disabled={busy}
                                            onClick={() => void toggleSingleRule(item)}
                                            className={`rounded px-2 py-1 text-[10px] font-bold ${
                                                item.enabled ? 'bg-emerald-500 text-slate-950' : 'bg-slate-800 text-slate-400'
                                            }`}
                                        >
                                            {item.enabled ? 'ON' : 'OFF'}
                                        </button>
                                        <button
                                            type="button"
                                            disabled={busy}
                                            onClick={() => void removeSingleRule(item.id)}
                                            className="rounded bg-slate-800 hover:bg-rose-950 px-1.5 py-1 text-[10px] text-rose-300"
                                            title="Delete rule"
                                        >
                                            ✕
                                        </button>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}

            {/* Simultaneous Risk Management Engine Under Automation */}
            <div className="space-y-3 rounded-lg border border-cyan-500/30 bg-cyan-950/15 p-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-cyan-500/20 pb-2">
                    <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold text-cyan-300">Simultaneous Risk Management (Runs Live With Automation)</span>
                        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold border ${
                            status.risk?.halted
                                ? 'border-rose-500/40 bg-rose-500/20 text-rose-300'
                                : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                        }`}>
                            {status.risk?.halted ? `HALTED: ${status.risk.haltReason}` : 'ACTIVE & PROTECTING LIVE TICKS'}
                        </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                        {status.risk?.halted && (
                            <button
                                type="button"
                                disabled={riskBusy}
                                onClick={() => void unlockRiskHalt()}
                                className="rounded bg-amber-500 hover:bg-amber-400 px-2.5 py-1 text-[11px] font-bold text-slate-950 disabled:opacity-50"
                            >
                                Unlock &amp; Resume
                            </button>
                        )}
                        {(status.risk?.positions?.length || 0) > 0 && (
                            <button
                                type="button"
                                disabled={riskBusy}
                                onClick={() => void emergencyExitAll()}
                                className="rounded bg-rose-500 hover:bg-rose-400 px-2.5 py-1 text-[11px] font-bold text-slate-950 disabled:opacity-50"
                            >
                                Exit All ({status.risk.positions.length})
                            </button>
                        )}
                        <button
                            type="button"
                            disabled={riskBusy}
                            onClick={() => void saveRiskSettings(false)}
                            className="rounded bg-cyan-500 hover:bg-cyan-400 px-3 py-1 text-[11px] font-bold text-slate-950 disabled:opacity-50"
                        >
                            {riskBusy ? 'Syncing...' : 'Save & Apply Risk Rules'}
                        </button>
                    </div>
                </div>

                {/* Live Summary Metrics */}
                <div className="grid gap-2 sm:grid-cols-4">
                    <div className="rounded border border-slate-800 bg-slate-950/60 p-2">
                        <span className="text-[11px] text-slate-400">Live Day P&amp;L</span>
                        <div className={`mt-0.5 font-bold ${Number(status.risk?.dayPnl || 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                            ₹{Number(status.risk?.dayPnl || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </div>
                    </div>
                    <div className="rounded border border-slate-800 bg-slate-950/60 p-2">
                        <span className="text-[11px] text-slate-400">Max Daily Loss Remaining</span>
                        <div className="mt-0.5 font-bold text-slate-200">
                            {maxLossRemaining == null ? 'Not enabled' : `₹${maxLossRemaining.toLocaleString('en-IN')}`}
                        </div>
                    </div>
                    <div className="rounded border border-slate-800 bg-slate-950/60 p-2">
                        <span className="text-[11px] text-slate-400">Active Stop Loss / CTC</span>
                        <div className="mt-0.5 font-bold text-slate-200">
                            {riskForm.sl_enabled ? `SL ${riskForm.sl_points} pts` : 'SL Off'}
                            {' · '}
                            {riskForm.ctc_enabled ? `CTC ${riskForm.ctc_trigger_points} pts` : 'CTC Off'}
                        </div>
                    </div>
                    <div className="rounded border border-slate-800 bg-slate-950/60 p-2">
                        <span className="text-[11px] text-slate-400">Consecutive SL Hits</span>
                        <div className="mt-0.5 font-bold text-slate-200">
                            {Number(status.risk?.consecutiveSlHits || 0)}
                            {riskForm.csl_enabled ? ` / ${riskForm.csl_max_count} max` : ' (limit off)'}
                        </div>
                    </div>
                </div>

                {/* All 5 Risk Controls Directly Under Automation */}
                <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-5">
                    <div className="rounded border border-slate-800 bg-slate-950/70 p-2.5 space-y-1.5">
                        <label className="flex items-center gap-2 font-semibold text-slate-200">
                            <input
                                type="checkbox"
                                checked={Boolean(riskForm.sl_enabled)}
                                onChange={(e) => updateRiskField('sl_enabled', e.target.checked)}
                                className="accent-cyan-500"
                            />
                            Stop Loss (pts)
                        </label>
                        <input
                            type="number"
                            min="0"
                            step="0.5"
                            value={riskForm.sl_points ?? 0}
                            onChange={(e) => updateRiskField('sl_points', Math.max(0, Number(e.target.value) || 0))}
                            className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                        />
                    </div>

                    <div className="rounded border border-slate-800 bg-slate-950/70 p-2.5 space-y-1.5">
                        <label className="flex items-center gap-2 font-semibold text-slate-200">
                            <input
                                type="checkbox"
                                checked={Boolean(riskForm.ctc_enabled)}
                                onChange={(e) => updateRiskField('ctc_enabled', e.target.checked)}
                                className="accent-cyan-500"
                            />
                            Cost-to-Cost (pts)
                        </label>
                        <input
                            type="number"
                            min="0"
                            step="0.5"
                            value={riskForm.ctc_trigger_points ?? 0}
                            onChange={(e) => updateRiskField('ctc_trigger_points', Math.max(0, Number(e.target.value) || 0))}
                            className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                        />
                    </div>

                    <div className="rounded border border-slate-800 bg-slate-950/70 p-2.5 space-y-1.5">
                        <label className="flex items-center gap-2 font-semibold text-slate-200">
                            <input
                                type="checkbox"
                                checked={Boolean(riskForm.pl_enabled)}
                                onChange={(e) => updateRiskField('pl_enabled', e.target.checked)}
                                className="accent-cyan-500"
                            />
                            Profit Lock (₹)
                        </label>
                        <div className="grid grid-cols-2 gap-1">
                            <input
                                type="number"
                                min="0"
                                title="Trigger Profit (₹)"
                                placeholder="Trigger"
                                value={riskForm.pl_trigger_amount ?? 0}
                                onChange={(e) => updateRiskField('pl_trigger_amount', Math.max(0, Number(e.target.value) || 0))}
                                className="w-full rounded border border-slate-700 bg-slate-950 px-1.5 py-1 text-slate-100"
                            />
                            <input
                                type="number"
                                min="0"
                                title="Lock Floor (₹)"
                                placeholder="Lock"
                                value={riskForm.pl_lock_amount ?? 0}
                                onChange={(e) => updateRiskField('pl_lock_amount', Math.max(0, Number(e.target.value) || 0))}
                                className="w-full rounded border border-slate-700 bg-slate-950 px-1.5 py-1 text-slate-100"
                            />
                        </div>
                        <div className="text-[10px] text-slate-500">Trigger ₹ / Lock ₹</div>
                    </div>

                    <div className="rounded border border-slate-800 bg-slate-950/70 p-2.5 space-y-1.5">
                        <div className="flex items-center justify-between gap-1">
                            <label className="flex items-center gap-1.5 font-semibold text-slate-200">
                                <input
                                    type="checkbox"
                                    checked={Boolean(riskForm.ue_enabled)}
                                    onChange={(e) => updateRiskField('ue_enabled', e.target.checked)}
                                    className="accent-cyan-500"
                                />
                                Universal Exit
                            </label>
                            <span className="inline-flex rounded border border-slate-700 bg-slate-900 overflow-hidden">
                                <button
                                    type="button"
                                    onClick={() => updateRiskField('ue_profit_mode', 'AMOUNT')}
                                    className={`px-1.5 py-0.5 text-[10px] font-bold ${riskForm.ue_profit_mode !== 'PERCENT' ? 'bg-cyan-500 text-slate-950' : 'text-slate-400'}`}
                                >
                                    ₹
                                </button>
                                <button
                                    type="button"
                                    onClick={() => updateRiskField('ue_profit_mode', 'PERCENT')}
                                    className={`px-1.5 py-0.5 text-[10px] font-bold ${riskForm.ue_profit_mode === 'PERCENT' ? 'bg-cyan-500 text-slate-950' : 'text-slate-400'}`}
                                >
                                    %
                                </button>
                            </span>
                        </div>
                        <div className="grid grid-cols-2 gap-1">
                            <input
                                type="number"
                                min="0"
                                title="Max Daily Loss (₹)"
                                value={riskForm.ue_max_loss ?? 0}
                                onChange={(e) => updateRiskField('ue_max_loss', Math.max(0, Number(e.target.value) || 0))}
                                className="w-full rounded border border-slate-700 bg-slate-950 px-1.5 py-1 text-slate-100"
                            />
                            <input
                                type="number"
                                min="0"
                                step={riskForm.ue_profit_mode === 'PERCENT' ? '0.1' : '1'}
                                title={`Max Daily Profit (${riskForm.ue_profit_mode === 'PERCENT' ? '%' : '₹'})`}
                                value={riskForm.ue_max_profit ?? 0}
                                onChange={(e) => updateRiskField('ue_max_profit', Math.max(0, Number(e.target.value) || 0))}
                                className="w-full rounded border border-slate-700 bg-slate-950 px-1.5 py-1 text-slate-100"
                            />
                        </div>
                        <div className="text-[10px] text-slate-500">Max Loss ₹ / Profit {riskForm.ue_profit_mode === 'PERCENT' ? '%' : '₹'}</div>
                    </div>

                    <div className="rounded border border-slate-800 bg-slate-950/70 p-2.5 space-y-1.5">
                        <label className="flex items-center gap-2 font-semibold text-slate-200">
                            <input
                                type="checkbox"
                                checked={Boolean(riskForm.csl_enabled)}
                                onChange={(e) => updateRiskField('csl_enabled', e.target.checked)}
                                className="accent-cyan-500"
                            />
                            Max SL Hits
                        </label>
                        <input
                            type="number"
                            min="1"
                            step="1"
                            value={riskForm.csl_max_count ?? 3}
                            onChange={(e) => updateRiskField('csl_max_count', Math.max(1, parseInt(e.target.value, 10) || 1))}
                            className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                        />
                    </div>
                </div>

                {/* Live Protected Open Positions Monitor */}
                {(status.risk?.positions?.length || 0) > 0 && (
                    <div className="overflow-x-auto rounded border border-slate-800 bg-slate-950/80 p-2">
                        <div className="mb-1.5 text-[11px] font-bold text-slate-300">
                            Live Positions Under Simultaneous Risk + Algo Protection ({status.risk.positions.length})
                        </div>
                        <table className="w-full text-left text-[11px]">
                            <thead>
                                <tr className="border-b border-slate-800 text-slate-400">
                                    <th className="py-1 pr-2">Symbol</th>
                                    <th className="py-1 pr-2">Side / Qty</th>
                                    <th className="py-1 pr-2">Entry</th>
                                    <th className="py-1 pr-2">LTP</th>
                                    <th className="py-1 pr-2">Active SL</th>
                                    <th className="py-1 pr-2">Protection</th>
                                    <th className="py-1 text-right">Live P&amp;L</th>
                                </tr>
                            </thead>
                            <tbody>
                                {status.risk.positions.map((pos) => (
                                    <tr key={pos.symbol} className="border-b border-slate-900 last:border-0">
                                        <td className="py-1 pr-2 font-bold text-slate-100">{pos.symbol}</td>
                                        <td className="py-1 pr-2 text-slate-300">{pos.side} · {pos.quantity}</td>
                                        <td className="py-1 pr-2 text-slate-300">₹{Number(pos.entryPrice || 0).toFixed(2)}</td>
                                        <td className="py-1 pr-2 text-cyan-300">₹{Number(pos.lastLtp || pos.entryPrice || 0).toFixed(2)}</td>
                                        <td className="py-1 pr-2 text-amber-300">{pos.stopLoss != null ? `₹${Number(pos.stopLoss).toFixed(2)}` : '—'}</td>
                                        <td className="py-1 pr-2">
                                            <span className="inline-flex gap-1">
                                                {pos.ctcArmed && <span className="rounded bg-cyan-500/20 px-1.5 py-0.5 text-[10px] text-cyan-300">CTC Armed</span>}
                                                {pos.profitLockArmed && <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] text-emerald-300">Profit Locked</span>}
                                                {!pos.ctcArmed && !pos.profitLockArmed && <span className="text-slate-500">Monitoring</span>}
                                            </span>
                                        </td>
                                        <td className={`py-1 text-right font-bold ${Number(pos.pnl || 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                                            ₹{Number(pos.pnl || 0).toFixed(2)}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>

            {/* Strike Selection & Symbol/IPO Setup */}
            <div className="space-y-3 rounded-lg border border-slate-800 bg-slate-950/50 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-bold text-slate-200">
                        Instrument Mode — Editing: <span className="text-cyan-300">{describeRule(rule)}</span>
                    </h3>
                    <div className="flex rounded-lg border border-slate-700 bg-slate-900 p-0.5 text-[11px]">
                        <button
                            type="button"
                            onClick={() => updateStrikeField({ enabled: false })}
                            className={`rounded-md px-2.5 py-1 font-semibold ${!rule.strikeSelection?.enabled ? 'bg-cyan-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'}`}
                        >
                            Stocks / IPOs / Direct F&amp;O
                        </button>
                        <button
                            type="button"
                            onClick={() => updateStrikeField({ enabled: true })}
                            className={`rounded-md px-2.5 py-1 font-semibold ${rule.strikeSelection?.enabled ? 'bg-cyan-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'}`}
                        >
                            Option Chain Strike (CE / PE)
                        </button>
                    </div>
                </div>

                {rule.strikeSelection?.enabled ? (
                    <div className="space-y-3">
                        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                            <div className="block text-[11px] text-slate-400">F&amp;O Underlying ({underlyings.length})
                                <select
                                    value={underlyings.includes(rule.strikeSelection.underlying) ? rule.strikeSelection.underlying : ''}
                                    onChange={(e) => updateStrikeField({ underlying: e.target.value, expiry: '' })}
                                    className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                                >
                                    {!underlyings.includes(rule.strikeSelection.underlying) && rule.strikeSelection.underlying && (
                                        <option value={rule.strikeSelection.underlying}>{rule.strikeSelection.underlying}</option>
                                    )}
                                    {underlyings.map((u) => (
                                        <option key={u} value={u}>{u}</option>
                                    ))}
                                </select>
                                <input
                                    type="text"
                                    list="algo-underlyings-list"
                                    value={underlyingQuery}
                                    onChange={(e) => {
                                        const val = e.target.value.toUpperCase();
                                        setUnderlyingQuery(val);
                                        if (underlyings.includes(val)) {
                                            updateStrikeField({ underlying: val, expiry: '' });
                                            setUnderlyingQuery('');
                                        }
                                    }}
                                    placeholder="Quick filter e.g. SBIN, RELIANCE..."
                                    className="mt-1 w-full rounded border border-slate-800 bg-slate-900 px-2 py-1 text-[10px] text-slate-200 uppercase"
                                />
                                <datalist id="algo-underlyings-list">
                                    {underlyings.map((u) => (
                                        <option key={u} value={u} />
                                    ))}
                                </datalist>
                            </div>

                            <label className="block text-[11px] text-slate-400">Expiry Date
                                <select
                                    value={rule.strikeSelection.expiry || ''}
                                    onChange={(e) => updateStrikeField({ expiry: e.target.value })}
                                    className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                                >
                                    <option value="">Nearest Active Expiry</option>
                                    {expiries.map((exp) => (
                                        <option key={exp} value={exp}>{exp}</option>
                                    ))}
                                </select>
                            </label>

                            <div className="block text-[11px] text-slate-400">Option Type (Simultaneous Call &amp; Put / Single)
                                <div className="mt-1 grid grid-cols-3 gap-1">
                                    <button
                                        type="button"
                                        onClick={() => updateStrikeField({ optionType: 'BOTH' })}
                                        className={`rounded border px-2 py-1.5 text-xs font-bold ${rule.strikeSelection.optionType === 'BOTH' ? 'border-cyan-400 bg-cyan-500/20 text-cyan-200' : 'border-slate-700 bg-slate-950 text-slate-400'}`}
                                    >
                                        BOTH (CE+PE)
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => updateStrikeField({ optionType: 'CE' })}
                                        className={`rounded border px-2 py-1.5 text-xs font-bold ${rule.strikeSelection.optionType === 'CE' ? 'border-emerald-500 bg-emerald-500/20 text-emerald-300' : 'border-slate-700 bg-slate-950 text-slate-400'}`}
                                    >
                                        CE (Call)
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => updateStrikeField({ optionType: 'PE' })}
                                        className={`rounded border px-2 py-1.5 text-xs font-bold ${rule.strikeSelection.optionType === 'PE' ? 'border-rose-500 bg-rose-500/20 text-rose-300' : 'border-slate-700 bg-slate-950 text-slate-400'}`}
                                    >
                                        PE (Put)
                                    </button>
                                </div>
                            </div>

                            <label className="block text-[11px] text-slate-400">Strike Selection Mode
                                <select
                                    value={rule.strikeSelection.mode}
                                    onChange={(e) => updateStrikeField({ mode: e.target.value })}
                                    className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                                >
                                    <option value="ATM_OFFSET">ATM / ITM1–5 / OTM1–5</option>
                                    <option value="DELTA">By Delta (Option Greeks)</option>
                                    <option value="EXACT_STRIKE">Exact Strike Price</option>
                                </select>
                            </label>

                            {rule.strikeSelection.mode === 'ATM_OFFSET' && (
                                <label className="block text-[11px] text-slate-400">ITM / ATM / OTM Step
                                    <select
                                        value={rule.strikeSelection.moneyness}
                                        onChange={(e) => updateStrikeField({ moneyness: e.target.value })}
                                        className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                                    >
                                        {MONEYNESS_OPTIONS.map((opt) => (
                                            <option key={opt} value={opt}>{opt}</option>
                                        ))}
                                    </select>
                                </label>
                            )}

                            {rule.strikeSelection.mode === 'DELTA' && (
                                <div className="block text-[11px] text-slate-400">Target Delta (0.05 – 0.95)
                                    <input
                                        type="number"
                                        min="0.05"
                                        max="0.95"
                                        step="0.05"
                                        value={rule.strikeSelection.targetDelta}
                                        onChange={(e) => updateStrikeField({ targetDelta: Math.min(0.95, Math.max(0.05, Math.abs(Number(e.target.value) || 0.5))) })}
                                        className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                                    />
                                    <div className="mt-1 flex gap-1">
                                        {[0.2, 0.3, 0.5, 0.7].map((d) => (
                                            <button
                                                key={d}
                                                type="button"
                                                onClick={() => updateStrikeField({ targetDelta: d })}
                                                className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-[10px] text-slate-300 hover:bg-slate-800"
                                            >
                                                {d.toFixed(1)}
                                            </button>
                                        ))}
                                    </div>
                                </div>
                            )}

                            {rule.strikeSelection.mode === 'EXACT_STRIKE' && (
                                <label className="block text-[11px] text-slate-400">Strike Price
                                    <input
                                        type="number"
                                        min="1"
                                        step="any"
                                        value={rule.strikeSelection.strikePrice || ''}
                                        onChange={(e) => updateStrikeField({ strikePrice: Math.max(0, Number(e.target.value) || 0) })}
                                        placeholder="e.g. 24500 or 820"
                                        className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                                    />
                                </label>
                            )}
                        </div>

                        {rule.strikeSelection.optionType === 'BOTH' && (
                            <p className="rounded border border-cyan-500/25 bg-cyan-950/20 px-2.5 py-1.5 text-[11px] text-cyan-200">
                                {rule.signalSource === 'SPOT'
                                    ? 'Simultaneous CE + PE (Spot Candle): Spot Green exits PE & enters CE; Spot Red exits CE & enters PE.'
                                    : 'Simultaneous CE + PE (Option Candles): Green candle on CE enters CE & Green candle on PE enters PE; Red candle on either leg exits that leg while Green on the other enters.'}
                            </p>
                        )}

                        <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-800 bg-slate-900/60 px-3 py-2 text-[11px]">
                            <div className="text-slate-300">
                                {resolvingStrike ? (
                                    <span className="text-cyan-300">Resolving strike...</span>
                                ) : rule.strikeSelection.optionType === 'BOTH' && (resolvedContracts?.CE || resolvedContracts?.PE) ? (
                                    <div className="flex flex-wrap items-center gap-3">
                                        {resolvedContracts?.CE && (
                                            <span>
                                                CALL: <strong className="text-emerald-300">{resolvedContracts.CE.symbol}</strong>
                                                {' · '}Strike <strong className="text-slate-100">{resolvedContracts.CE.strike}</strong>
                                                {resolvedContracts.CE.delta !== undefined ? ` · Δ ${resolvedContracts.CE.delta}` : ''}
                                            </span>
                                        )}
                                        {resolvedContracts?.PE && (
                                            <span>
                                                PUT: <strong className="text-rose-300">{resolvedContracts.PE.symbol}</strong>
                                                {' · '}Strike <strong className="text-slate-100">{resolvedContracts.PE.strike}</strong>
                                                {resolvedContracts.PE.delta !== undefined ? ` · Δ ${resolvedContracts.PE.delta}` : ''}
                                                {resolvedContracts.PE.lotSize ? ` · 1 lot = ${resolvedContracts.PE.lotSize}` : ''}
                                            </span>
                                        )}
                                    </div>
                                ) : resolvedStrike ? (
                                    <span>
                                        Selected Strike: <strong className="text-emerald-300">{resolvedStrike.symbol}</strong>
                                        {' · '}Strike <strong className="text-slate-100">{resolvedStrike.strike}</strong>
                                        {resolvedStrike.moneyness ? ` (${resolvedStrike.moneyness})` : ''}
                                        {resolvedStrike.delta !== undefined ? ` · Δ ${resolvedStrike.delta}` : ''}
                                        {resolvedStrike.lotSize ? ` · 1 lot = ${resolvedStrike.lotSize}` : ''}
                                    </span>
                                ) : strikeError ? (
                                    <span className="text-amber-300">{strikeError}</span>
                                ) : (
                                    <span className="text-slate-400">
                                        {rule.tradingsymbol ? `Saved Contract: ${rule.tradingsymbol}` : 'Will resolve live strike from spot & option chain.'}
                                    </span>
                                )}
                            </div>
                            <button
                                type="button"
                                onClick={() => void resolveStrikePreview()}
                                className="rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] text-cyan-300 hover:bg-slate-700"
                            >
                                Preview Strike
                            </button>
                        </div>
                    </div>
                ) : (
                    <div className="relative">
                        <label className="block text-[11px] text-slate-400">
                            Search Any NSE/BSE Stock, Newly Listed IPO, Future, or Option {rule.exchange && rule.symboltoken ? `(${rule.exchange}:${rule.symboltoken})` : ''}
                            <input
                                value={rule.tradingsymbol}
                                onChange={(event) => updateRuleField((current) => ({
                                    ...current,
                                    tradingsymbol: event.target.value.toUpperCase(),
                                    symboltoken: ''
                                }))}
                                placeholder="Search any IPO, Stock (-EQ / BSE), or Contract e.g. HYUNDAI, SWIGGY, SBIN..."
                                className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                            />
                        </label>
                        {suggestions.length > 0 && (
                            <div className="absolute left-0 right-0 top-full mt-1 z-20 max-h-48 overflow-y-auto rounded border border-slate-700 bg-slate-900 shadow-lg">
                                {suggestions.map((item, idx) => (
                                    <button
                                        key={`${item.exchange}-${item.token}-${idx}`}
                                        type="button"
                                        onClick={() => {
                                            updateRuleField((current) => ({
                                                ...current,
                                                tradingsymbol: item.symbol,
                                                symboltoken: item.token || '',
                                                exchange: item.exchange || current.exchange
                                            }));
                                            setSuggestions([]);
                                        }}
                                        className="flex w-full items-center justify-between px-2.5 py-1.5 text-left text-[11px] text-slate-200 hover:bg-slate-800 border-b border-slate-800/60 last:border-0"
                                    >
                                        <span>
                                            <strong className="font-semibold text-slate-100">{item.symbol}</strong>
                                            {item.name && item.name !== item.symbol ? <span className="ml-1.5 text-[10px] text-slate-400">{item.name}</span> : null}
                                        </span>
                                        <span className="text-cyan-400">{item.exchange}{item.lotSize > 1 ? ` · Lot ${item.lotSize}` : ''}</span>
                                    </button>
                                ))}
                            </div>
                        )}
                    </div>
                )}
            </div>

            <div className="grid gap-3 lg:grid-cols-3">
                <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/50 p-3">
                    <h3 className="text-xs font-bold text-slate-300">IST Scheduler &amp; Lots</h3>
                    {[['startTime','Start Algo Time'],['noNewEntryAfter','Stop New Entries'],['squareOffTime','Auto Square-Off']].map(([key,label]) => (
                        <label key={key} className="block text-[11px] text-slate-400">{label}
                            <input type="time" value={rule.schedule[key]} onChange={(event) => updateRuleField((current) => ({ ...current, schedule: { ...current.schedule, [key]: event.target.value } }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100" />
                        </label>
                    ))}
                    <label className="block text-[11px] text-slate-400">Lots (1 lot = broker lot size)
                        <div className="mt-1 flex items-center gap-1">
                            <button
                                type="button"
                                onClick={() => updateRuleField((current) => ({ ...current, lots: Math.max(1, Number(current.lots || 1) - 1) }))}
                                className="rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-bold text-slate-200 hover:bg-slate-800"
                            >
                                -
                            </button>
                            <input
                                type="number"
                                min="1"
                                step="1"
                                value={rule.lots ?? 1}
                                onChange={(event) => updateRuleField((current) => ({ ...current, lots: Math.max(1, parseInt(event.target.value, 10) || 1) }))}
                                className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-center text-slate-100"
                            />
                            <button
                                type="button"
                                onClick={() => updateRuleField((current) => ({ ...current, lots: Math.max(1, Number(current.lots || 1) + 1) }))}
                                className="rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-bold text-slate-200 hover:bg-slate-800"
                            >
                                +
                            </button>
                        </div>
                    </label>
                </div>

                <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/50 p-3">
                    <h3 className="text-xs font-bold text-slate-300">Chart / Candle Selection &amp; Entry</h3>
                    {rule.strikeSelection?.enabled && (
                        <label className="block text-[11px] text-slate-400">Signal Candle Source
                            <select
                                value={rule.signalSource || 'CONTRACT'}
                                onChange={(event) => updateRuleField((current) => ({ ...current, signalSource: event.target.value }))}
                                className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                            >
                                <option value="CONTRACT">
                                    {rule.strikeSelection.optionType === 'BOTH'
                                        ? 'Option Contract Candles (CE & PE Simultaneously)'
                                        : `Option Contract Candle (${rule.strikeSelection.optionType})`}
                                </option>
                                <option value="SPOT">Underlying Spot Candle ({rule.strikeSelection.underlying})</option>
                            </select>
                        </label>
                    )}
                    <label className="block text-[11px] text-slate-400">Chart / Candle Type
                        <select value={rule.chartType || 'candle'} onChange={(event) => updateRuleField((current) => ({ ...current, chartType: event.target.value }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100">
                            {CHART_TYPE_OPTIONS.map((ct) => (
                                <option key={ct.value} value={ct.value}>{ct.label}</option>
                            ))}
                        </select>
                    </label>
                    <label className="block text-[11px] text-slate-400">Candle Timeframe
                        <select value={rule.timeframe} onChange={(event) => updateRuleField((current) => ({ ...current, timeframe: event.target.value }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100">
                            {TIMEFRAME_OPTIONS.map((tf) => (
                                <option key={tf.value} value={tf.value}>{tf.label}</option>
                            ))}
                        </select>
                    </label>
                    <label className="block text-[11px] text-slate-400">Entry Candle Rule
                        <select value={rule.entryTrigger.mode} onChange={(event) => updateRuleField((current) => ({ ...current, entryTrigger: { ...current.entryTrigger, mode: event.target.value } }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100">
                            <option value="CANDLE_GREEN_TICK">Live Forming Green Candle (Tick)</option>
                            <option value="CANDLE_GREEN_CLOSE">Green Candle Close</option>
                            <option value="INDICATOR">Configured Indicator Signal</option>
                        </select>
                    </label>
                    {rule.entryTrigger.mode === 'INDICATOR' && (
                        <label className="block text-[11px] text-slate-400">Entry Indicator Condition
                            <select value={rule.entryTrigger.indicatorCondition} onChange={(event) => updateRuleField((current) => ({ ...current, entryTrigger: { ...current.entryTrigger, indicatorCondition: event.target.value } }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100">
                                {ENTRY_INDICATOR_CONDITIONS.map((opt) => (
                                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                                ))}
                            </select>
                        </label>
                    )}
                </div>

                <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/50 p-3">
                    <h3 className="text-xs font-bold text-slate-300">Exit Candle Rule</h3>
                    <label className="block text-[11px] text-slate-400">Exit Mode
                        <select value={rule.exitTrigger.mode} onChange={(event) => updateRuleField((current) => ({ ...current, exitTrigger: { ...current.exitTrigger, mode: event.target.value } }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100">
                            <option value="CANDLE_RED_TICK_START">Live Forming Red Candle (Tick)</option>
                            <option value="CANDLE_RED_CLOSE">Red Candle Close</option>
                            <option value="INDICATOR">Configured Indicator Signal</option>
                        </select>
                    </label>
                    {rule.exitTrigger.mode === 'INDICATOR' && (
                        <label className="block text-[11px] text-slate-400">Exit Indicator Condition
                            <select value={rule.exitTrigger.indicatorCondition} onChange={(event) => updateRuleField((current) => ({ ...current, exitTrigger: { ...current.exitTrigger, indicatorCondition: event.target.value } }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100">
                                {EXIT_INDICATOR_CONDITIONS.map((opt) => (
                                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                                ))}
                            </select>
                        </label>
                    )}
                    <label className="block text-[11px] text-slate-400">Anti-Whipsaw Buffer (points)
                        <input type="number" min="0" step="0.05" value={rule.entryTrigger.tickBufferPoints} onChange={(event) => updateRuleField((current) => ({ ...current, entryTrigger: { ...current.entryTrigger, tickBufferPoints: Math.max(0, Number(event.target.value) || 0) }, exitTrigger: { ...current.exitTrigger, tickBufferPoints: Math.max(0, Number(event.target.value) || 0) } }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100" />
                    </label>
                </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                    <span className={`rounded-full px-3 py-1.5 text-xs font-bold ${rule.enabled && !status.stopAll ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30' : 'bg-slate-800 text-slate-400'}`}>{stateLabel}</span>
                    {rule.strikeSelection?.enabled && rule.strikeSelection.optionType === 'BOTH' && (
                        <>
                            <span className="rounded-full border border-emerald-500/30 bg-emerald-950/40 px-2.5 py-1 text-[11px] font-semibold text-emerald-300">
                                CE: {status.ruleStates?.[`${rule.id}:CE`] || currentState}
                                {status.legContracts?.[`${rule.id}:CE`]?.symbol ? ` (${status.legContracts[`${rule.id}:CE`].symbol})` : ''}
                            </span>
                            <span className="rounded-full border border-rose-500/30 bg-rose-950/40 px-2.5 py-1 text-[11px] font-semibold text-rose-300">
                                PE: {status.ruleStates?.[`${rule.id}:PE`] || currentState}
                                {status.legContracts?.[`${rule.id}:PE`]?.symbol ? ` (${status.legContracts[`${rule.id}:PE`].symbol})` : ''}
                            </span>
                        </>
                    )}
                </div>
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        disabled={busy}
                        onClick={() => void save(true)}
                        className="rounded-lg bg-emerald-500 hover:bg-emerald-400 px-4 py-2 text-xs font-bold text-slate-950 disabled:opacity-50"
                    >
                        {busy ? 'Saving...' : 'Save & Enable Rule'}
                    </button>
                    <button
                        type="button"
                        disabled={busy}
                        onClick={() => void save(null)}
                        className="rounded-lg bg-cyan-500 hover:bg-cyan-400 px-4 py-2 text-xs font-bold text-slate-950 disabled:opacity-50"
                    >
                        {busy ? 'Saving...' : 'Save Rule'}
                    </button>
                </div>
            </div>
        </section>
    );
}
