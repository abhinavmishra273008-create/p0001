import { useEffect, useMemo, useRef, useState } from 'react';
import { apiGet, apiPost } from '../lib/api';

const DEFAULT_RULE = {
    id: 'default',
    enabled: false,
    lots: 1,
    symboltoken: '',
    exchange: 'NSE',
    tradingsymbol: '',
    timeframe: 'ONE_MINUTE',
    schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' },
    entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0, indicatorCondition: 'SMA_CROSS_UP' },
    exitTrigger: { mode: 'CANDLE_RED_TICK_START', tickBufferPoints: 0, indicatorCondition: 'SMA_CROSS_DOWN' }
};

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

export function AlgoAutomationPanel({ selectedSymbol = '', onOpenRiskSettings }) {
    const [status, setStatus] = useState({ enabled: false, stopAll: false, ruleStates: {}, risk: null, rules: [] });
    const [rule, setRule] = useState({ ...DEFAULT_RULE, tradingsymbol: selectedSymbol });
    const [suggestions, setSuggestions] = useState([]);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [savedMsg, setSavedMsg] = useState('');
    const dirtyRef = useRef(false);
    const initializedRef = useRef(false);

    const applyStoredRule = (stored) => {
        if (!stored) return;
        setRule((current) => ({
            ...current,
            ...stored,
            schedule: { ...DEFAULT_RULE.schedule, ...(stored.schedule || {}) },
            entryTrigger: { ...DEFAULT_RULE.entryTrigger, ...(stored.entryTrigger || {}) },
            exitTrigger: { ...DEFAULT_RULE.exitTrigger, ...(stored.exitTrigger || {}) }
        }));
    };

    const refresh = async (forceSyncRule = false) => {
        try {
            const nextStatus = await apiGet('/api/algo/status');
            setStatus(nextStatus);
            const stored = nextStatus.rules?.find((item) => item.enabled) || nextStatus.rules?.[0];
            if (stored && (forceSyncRule || (!initializedRef.current && !dirtyRef.current))) {
                applyStoredRule(stored);
                initializedRef.current = true;
                dirtyRef.current = false;
            }
        } catch {
            // Keep last known status visible.
        }
    };

    useEffect(() => {
        void refresh();
        const timer = setInterval(() => void refresh(false), 3000);
        return () => clearInterval(timer);
    }, []);

    useEffect(() => {
        if (selectedSymbol && !dirtyRef.current && !rule.tradingsymbol) {
            setRule((current) => ({ ...current, tradingsymbol: selectedSymbol }));
        }
    }, [selectedSymbol, rule.tradingsymbol]);

    useEffect(() => {
        const query = rule.tradingsymbol.trim();
        if (!dirtyRef.current || query.length < 2) {
            setSuggestions([]);
            return undefined;
        }
        const timer = setTimeout(async () => {
            try {
                const res = await apiGet(`/api/instruments/search?q=${encodeURIComponent(query)}`);
                setSuggestions(Array.isArray(res?.data) ? res.data.slice(0, 6) : []);
            } catch {
                setSuggestions([]);
            }
        }, 250);
        return () => clearTimeout(timer);
    }, [rule.tradingsymbol]);

    const riskSettings = status.risk?.settings || {};
    const maxLossRemaining = riskSettings.ue_enabled
        ? Math.max(0, Number(riskSettings.ue_max_loss || 0) - Math.abs(Math.min(0, Number(status.risk?.dayPnl || 0))))
        : null;
    const currentState = status.ruleStates?.[rule.id] || (status.enabled ? 'WAITING_FOR_START_TIME' : 'DISABLED');

    const stateLabel = useMemo(() => {
        if (status.stopAll) return 'Paused — Global Stop All Active';
        if (!status.enabled) return 'Automation Disabled';
        if (currentState === 'WAITING_FOR_START_TIME') return `Waiting for ${rule.schedule.startTime} IST`;
        if (currentState === 'NO_NEW_ENTRIES') return `No New Entries After ${rule.schedule.noNewEntryAfter} IST`;
        if (currentState === 'SCANNING_GREEN_ENTRY') return 'Scanning for Entry Signal';
        if (currentState === 'ENTERING') return 'Entering Position';
        if (currentState === 'IN_POSITION') return 'In Position — Watching for Exit';
        if (currentState === 'EXITING') return 'Exiting Position';
        if (currentState === 'RISK_LOCKED') return `Blocked by Risk Rule: ${status.risk?.haltReason || 'RISK_LOCKED'}`;
        if (currentState === 'SQUARED_OFF') return 'Squared Off for Today';
        return currentState;
    }, [status.stopAll, status.enabled, currentState, rule.schedule.startTime, rule.schedule.noNewEntryAfter, status.risk?.haltReason]);

    const updateRuleField = (updater) => {
        dirtyRef.current = true;
        setSavedMsg('');
        setRule(updater);
    };

    const save = async () => {
        setBusy(true);
        setError('');
        setSavedMsg('');
        try {
            const payload = { ...rule, enabled: status.enabled };
            const res = await apiPost('/api/algo/rules', payload);
            if (res?.rule) applyStoredRule(res.rule);
            dirtyRef.current = false;
            initializedRef.current = true;
            setSuggestions([]);
            setSavedMsg('Automation rule saved');
            await refresh(true);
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
            if (nextEnabled) {
                if (!rule.tradingsymbol?.trim() && !rule.symboltoken?.trim()) {
                    throw new Error('Select or enter a symbol before turning Automation ON.');
                }
                const saved = await apiPost('/api/algo/rules', { ...rule, enabled: true });
                if (saved?.rule) applyStoredRule(saved.rule);
                dirtyRef.current = false;
                initializedRef.current = true;
            }
            await apiPost('/api/algo/master', { enabled: nextEnabled });
            await refresh(true);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to toggle automation');
        } finally {
            setBusy(false);
        }
    };

    return (
        <section className="panel space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
                <div>
                    <h2 className="text-sm font-bold text-slate-100">Algo Automation</h2>
                    <p className="text-[11px] text-slate-500">Scheduled IST entries, exits and risk lock synchronization</p>
                </div>
                <button type="button" disabled={busy} onClick={toggleMaster} className={`rounded-lg px-3 py-2 text-xs font-bold disabled:opacity-50 ${status.enabled ? 'bg-emerald-500 text-slate-950' : 'bg-slate-800 text-slate-300'}`}>
                    {status.enabled ? 'Automation ON' : 'Automation OFF'}
                </button>
            </div>

            {error && <p className="rounded-lg border border-rose-500/30 bg-rose-950/30 px-3 py-2 text-xs text-rose-300">{error}</p>}
            {savedMsg && <p className="rounded-lg border border-emerald-500/30 bg-emerald-950/30 px-3 py-2 text-xs text-emerald-300">{savedMsg}</p>}

            <div className="rounded-lg border border-cyan-500/25 bg-cyan-950/20 p-3 text-xs">
                <div className="mb-2 flex items-center justify-between gap-2">
                    <span className="font-bold text-cyan-300">Live Risk Sync</span>
                    <button type="button" onClick={onOpenRiskSettings} className="text-cyan-400 underline">Open Risk Settings</button>
                </div>
                <div className="grid gap-2 sm:grid-cols-3">
                    <div><span className="text-slate-500">Max Daily Loss Remaining</span><div className="mt-1 font-bold text-slate-200">{maxLossRemaining == null ? 'Not enabled' : `₹${maxLossRemaining.toLocaleString('en-IN')}`}</div></div>
                    <div><span className="text-slate-500">Position Size / Risk Rule</span><div className="mt-1 font-bold text-slate-200">{riskSettings.sl_enabled ? `SL ${riskSettings.sl_points} pts` : 'Existing order limits active'}</div></div>
                    <div><span className="text-slate-500">Trades Remaining</span><div className="mt-1 font-bold text-slate-200">{riskSettings.csl_enabled ? Math.max(0, Number(riskSettings.csl_max_count || 0) - Number(status.risk?.consecutiveSlHits || 0)) : 'Risk rule not limiting trades'}</div></div>
                </div>
            </div>

            <div className="grid gap-3 lg:grid-cols-3">
                <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/50 p-3">
                    <h3 className="text-xs font-bold text-slate-300">IST Scheduler</h3>
                    {[['startTime','Start Algo Time'],['noNewEntryAfter','Stop New Entries'],['squareOffTime','Auto Square-Off']].map(([key,label]) => (
                        <label key={key} className="block text-[11px] text-slate-400">{label}
                            <input type="time" value={rule.schedule[key]} onChange={(event) => updateRuleField((current) => ({ ...current, schedule: { ...current.schedule, [key]: event.target.value } }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100" />
                        </label>
                    ))}
                </div>

                <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/50 p-3">
                    <h3 className="text-xs font-bold text-slate-300">Entry Signal</h3>
                    <label className="block text-[11px] text-slate-400">Entry Mode
                        <select value={rule.entryTrigger.mode} onChange={(event) => updateRuleField((current) => ({ ...current, entryTrigger: { ...current.entryTrigger, mode: event.target.value } }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100">
                            <option value="CANDLE_GREEN_TICK">Start When Candle Goes Green (Live Tick)</option>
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
                    <div className="relative">
                        <label className="block text-[11px] text-slate-400">Symbol {rule.exchange && rule.symboltoken ? `(${rule.exchange}:${rule.symboltoken})` : ''}
                            <input
                                value={rule.tradingsymbol}
                                onChange={(event) => updateRuleField((current) => ({
                                    ...current,
                                    tradingsymbol: event.target.value.toUpperCase(),
                                    symboltoken: ''
                                }))}
                                placeholder="e.g. SBIN-EQ, NIFTY..."
                                className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                            />
                        </label>
                        {suggestions.length > 0 && (
                            <div className="absolute left-0 right-0 top-full mt-1 z-20 max-h-40 overflow-y-auto rounded border border-slate-700 bg-slate-900 shadow-lg">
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
                                        className="flex w-full items-center justify-between px-2 py-1.5 text-left text-[11px] text-slate-200 hover:bg-slate-800"
                                    >
                                        <span className="font-semibold">{item.symbol}</span>
                                        <span className="text-slate-400">{item.exchange}</span>
                                    </button>
                                ))}
                            </div>
                        )}
                    </div>
                    <label className="block text-[11px] text-slate-400">Timeframe
                        <select value={rule.timeframe} onChange={(event) => updateRuleField((current) => ({ ...current, timeframe: event.target.value }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100">
                            <option value="ONE_MINUTE">1 minute</option><option value="FIVE_MINUTE">5 minute</option><option value="FIFTEEN_MINUTE">15 minute</option>
                        </select>
                    </label>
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
                    <h3 className="text-xs font-bold text-slate-300">Exit Signal</h3>
                    <label className="block text-[11px] text-slate-400">Exit Mode
                        <select value={rule.exitTrigger.mode} onChange={(event) => updateRuleField((current) => ({ ...current, exitTrigger: { ...current.exitTrigger, mode: event.target.value } }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100">
                            <option value="CANDLE_RED_TICK_START">Stop at Starting of Red Candle (Live Tick)</option>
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
                <span className={`rounded-full px-3 py-1.5 text-xs font-bold ${status.enabled && !status.stopAll ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30' : 'bg-slate-800 text-slate-400'}`}>{stateLabel}</span>
                <button type="button" disabled={busy} onClick={save} className="rounded-lg bg-cyan-500 px-4 py-2 text-xs font-bold text-slate-950 disabled:opacity-50">{busy ? 'Saving...' : 'Save Automation Rule'}</button>
            </div>
        </section>
    );
}
