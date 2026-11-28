import { useEffect, useState } from 'react';
import { apiDelete, apiGet, apiPost, apiPut } from '../lib/api';

const INITIAL_SETTINGS = {
    strategyId: 'default',
    paperMode: false,
    slEnabled: true,
    slMode: 'POINTS',
    slValue: 20,
    ctcEnabled: true,
    ctcTriggerPoints: 30,
    ctcBufferPoints: 0,
    profitLockEnabled: false,
    profitLockTrigger: 1000,
    profitLockAmount: 800,
    profitLockTrailing: false,
    universalExitEnabled: true,
    maxDailyLoss: 2000,
    maxDailyProfitEnabled: false,
    maxDailyProfit: 5000,
    consecutiveSlEnabled: true,
    maxConsecutiveSlHits: 3,
    consecutiveSlResetRule: 'NON_LOSS'
};

export function RiskManagementPanel({ liveStatus = null, liveLogs = [], riskAlert = null, onClearAlert }) {
    const [status, setStatus] = useState(liveStatus);
    const [settings, setSettings] = useState(INITIAL_SETTINGS);
    const [logs, setLogs] = useState([]);
    const [saving, setSaving] = useState(false);
    const [feedback, setFeedback] = useState(null);
    const [validationError, setValidationError] = useState('');
    const [showOverrideModal, setShowOverrideModal] = useState(false);

    // Paper-trade / Simulation inputs
    const [simSymbol, setSimSymbol] = useState('SBIN-EQ');
    const [simSide, setSimSide] = useState('BUY');
    const [simQty, setSimQty] = useState(10);
    const [simEntry, setSimEntry] = useState(500);
    const [simLtp, setSimLtp] = useState(500);

    const loadInitial = async () => {
        try {
            const [statusRes, settingsRes, logsRes] = await Promise.all([
                apiGet('/api/risk/status'),
                apiGet('/api/risk/settings'),
                apiGet('/api/risk/logs')
            ]);
            if (statusRes.ok && statusRes.data) setStatus(statusRes.data);
            if (settingsRes.ok && settingsRes.data) setSettings({ ...INITIAL_SETTINGS, ...settingsRes.data });
            if (logsRes.ok && Array.isArray(logsRes.data)) setLogs(logsRes.data);
        } catch (err) {
            setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Failed to load risk data' });
        }
    };

    useEffect(() => {
        void loadInitial();
    }, []);

    useEffect(() => {
        if (liveStatus) setStatus(liveStatus);
    }, [liveStatus]);

    useEffect(() => {
        if (liveLogs.length > 0) {
            setLogs((prev) => {
                const seen = new Set(prev.map((l) => l.id));
                const fresh = liveLogs.filter((l) => !seen.has(l.id));
                return [...fresh, ...prev].slice(0, 100);
            });
        }
    }, [liveLogs]);

    const validateSettings = (s) => {
        if (!s.strategyId || !String(s.strategyId).trim()) return 'Strategy name cannot be empty.';
        const positiveFields = [
            ['SL Distance', s.slValue],
            ['CTC Trigger Points', s.ctcTriggerPoints],
            ['Profit Lock Trigger (₹)', s.profitLockTrigger],
            ['Locked Profit Amount (₹)', s.profitLockAmount],
            ['Max Daily Loss (₹)', s.maxDailyLoss],
            ['Max Daily Profit (₹)', s.maxDailyProfit],
            ['Max Consecutive SL Hits', s.maxConsecutiveSlHits]
        ];
        for (const [label, val] of positiveFields) {
            if (val === '' || val === null || val === undefined || !Number.isFinite(Number(val)) || Number(val) <= 0) {
                return `${label} must be a positive number (> 0).`;
            }
        }
        if (s.ctcBufferPoints === '' || !Number.isFinite(Number(s.ctcBufferPoints)) || Number(s.ctcBufferPoints) < 0) {
            return 'CTC Brokerage Buffer cannot be negative or empty.';
        }
        if (!Number.isInteger(Number(s.maxConsecutiveSlHits))) {
            return 'Max Consecutive SL Hits must be a whole number.';
        }
        return '';
    };

    const handleSaveSettings = async (e) => {
        e.preventDefault();
        const errMsg = validateSettings(settings);
        setValidationError(errMsg);
        if (errMsg) return;

        setSaving(true);
        setFeedback(null);
        try {
            const payload = {
                ...settings,
                strategyId: String(settings.strategyId).trim(),
                slValue: Number(settings.slValue),
                ctcTriggerPoints: Number(settings.ctcTriggerPoints),
                ctcBufferPoints: Number(settings.ctcBufferPoints),
                profitLockTrigger: Number(settings.profitLockTrigger),
                profitLockAmount: Number(settings.profitLockAmount),
                maxDailyLoss: Number(settings.maxDailyLoss),
                maxDailyProfit: Number(settings.maxDailyProfit),
                maxConsecutiveSlHits: parseInt(settings.maxConsecutiveSlHits, 10)
            };
            const res = await apiPut('/api/risk/settings', payload);
            if (res.ok) {
                setSettings(res.data);
                setFeedback({ type: 'success', message: 'Risk Management settings saved & persisted.' });
                void loadInitial();
            }
        } catch (err) {
            setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Failed to save settings' });
        } finally {
            setSaving(false);
        }
    };

    const handleOverrideConfirm = async () => {
        try {
            await apiPost('/api/risk/override', { confirm: true, reason: 'Manual override confirmed by user in UI' });
            setShowOverrideModal(false);
            setFeedback({ type: 'success', message: 'Algo resumed via manual override.' });
            void loadInitial();
        } catch (err) {
            setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Override failed' });
        }
    };

    const handlePlacePaperTrade = async (e) => {
        e.preventDefault();
        setFeedback(null);
        try {
            const res = await apiPost('/api/risk/paper-trade', {
                symbol: simSymbol.trim().toUpperCase(),
                side: simSide,
                quantity: parseInt(simQty, 10),
                entryPrice: Number(simEntry)
            });
            if (res.ok) {
                setFeedback({ type: 'success', message: `Paper ${simSide} ${simSymbol} @ ₹${simEntry} registered.` });
                void loadInitial();
            }
        } catch (err) {
            setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Paper trade blocked' });
        }
    };

    const handleSimulateTick = async (e) => {
        e.preventDefault();
        setFeedback(null);
        try {
            const res = await apiPost('/api/risk/simulate-tick', {
                symbol: simSymbol.trim().toUpperCase(),
                ltp: Number(simLtp)
            });
            if (res.ok && res.data) {
                setStatus(res.data);
                const logsRes = await apiGet('/api/risk/logs');
                if (logsRes.ok) setLogs(logsRes.data);
            }
        } catch (err) {
            setFeedback({ type: 'error', message: err instanceof Error ? err.message : 'Tick simulation failed' });
        }
    };

    const activeGuards = status?.activeGuards || [];
    const totalDailyPnl = status?.totalDailyPnl ?? 0;
    const isStopped = status?.algoState === 'STOPPED';

    return (
        <section className="space-y-4">
            {/* STOPPED Banner */}
            {isStopped && (
                <div className="rounded-xl border border-rose-500/60 bg-rose-950/70 p-4 flex flex-wrap items-center justify-between gap-3">
                    <div>
                        <div className="text-sm font-extrabold text-rose-300 uppercase tracking-wider">
                            ALGO STOPPED — {status.stopRule || 'RISK LIMIT HIT'}
                        </div>
                        <p className="text-xs text-rose-200 mt-0.5">{status.stopReason}</p>
                    </div>
                    <button
                        type="button"
                        onClick={() => setShowOverrideModal(true)}
                        className="rounded-lg bg-rose-500 hover:bg-rose-400 px-3 py-1.5 text-xs font-bold text-slate-950"
                    >
                        Manual Override & Resume
                    </button>
                </div>
            )}

            {/* Alert Banner (WS Disconnect / Exit Order Failure) */}
            {riskAlert && (
                <div className="rounded-xl border border-amber-500/50 bg-amber-950/60 p-3 flex items-center justify-between gap-3 text-xs text-amber-200">
                    <span><strong>[{riskAlert.rule}]</strong> {riskAlert.message}</span>
                    {onClearAlert && (
                        <button onClick={onClearAlert} className="text-amber-300 hover:underline font-bold">Dismiss</button>
                    )}
                </div>
            )}

            {feedback && (
                <div className={`rounded-lg border p-3 text-xs font-medium ${
                    feedback.type === 'success'
                        ? 'bg-emerald-950/60 border-emerald-500/50 text-emerald-300'
                        : 'bg-rose-950/60 border-rose-500/50 text-rose-300'
                }`}>
                    {feedback.message}
                </div>
            )}

            {/* Live Status Card */}
            <div className="panel space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2">
                    <h2 className="text-sm font-bold text-slate-100">Live Risk Status</h2>
                    <div className="flex items-center gap-2 text-xs">
                        <span className={`px-2 py-0.5 rounded font-bold ${
                            settings.paperMode ? 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/40' : 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                        }`}>
                            {settings.paperMode ? 'PAPER / SIMULATION' : 'LIVE MODE'}
                        </span>
                        <span className={`px-2 py-0.5 rounded font-bold ${
                            isStopped ? 'bg-rose-500/20 text-rose-300 border border-rose-500/40' : 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
                        }`}>
                            ALGO: {status?.algoState || 'RUNNING'}
                        </span>
                    </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <div className="rounded-lg bg-slate-950 border border-slate-800 p-3">
                        <div className="text-[10px] text-slate-400 uppercase font-semibold">Daily P&L (Realized + Unrealized)</div>
                        <div className={`text-lg font-bold mt-1 ${totalDailyPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                            {totalDailyPnl >= 0 ? '+' : ''}₹{totalDailyPnl.toFixed(2)}
                        </div>
                        <div className="text-[10px] text-slate-500">
                            R: ₹{(status?.realizedPnl ?? 0).toFixed(2)} | U: ₹{(status?.unrealizedPnl ?? 0).toFixed(2)}
                        </div>
                    </div>

                    <div className="rounded-lg bg-slate-950 border border-slate-800 p-3">
                        <div className="text-[10px] text-slate-400 uppercase font-semibold">Consecutive SL Hits</div>
                        <div className="text-lg font-bold text-amber-300 mt-1">
                            {status?.consecutiveSlHits ?? 0} / {settings.maxConsecutiveSlHits}
                        </div>
                        <div className="text-[10px] text-slate-500">Reset: {settings.consecutiveSlResetRule}</div>
                    </div>

                    <div className="rounded-lg bg-slate-950 border border-slate-800 p-3">
                        <div className="text-[10px] text-slate-400 uppercase font-semibold">Active Guards</div>
                        <div className="text-lg font-bold text-cyan-300 mt-1">{activeGuards.length}</div>
                        <div className="text-[10px] text-slate-500">Tick-evaluated in real time</div>
                    </div>

                    <div className="rounded-lg bg-slate-950 border border-slate-800 p-3">
                        <div className="text-[10px] text-slate-400 uppercase font-semibold">Trading Date (IST)</div>
                        <div className="text-sm font-bold text-slate-200 mt-1">{status?.tradingDate || '--'}</div>
                        <div className="text-[10px] text-slate-500">Auto-resets next day</div>
                    </div>
                </div>

                {/* Active Guard Positions */}
                {activeGuards.length > 0 && (
                    <div className="space-y-2 pt-2">
                        <div className="text-xs font-bold text-slate-300">Active Position Guards</div>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                            {activeGuards.map((g) => (
                                <div key={g.id} className="rounded-lg border border-slate-800 bg-slate-950 p-3 text-xs space-y-1.5">
                                    <div className="flex items-center justify-between">
                                        <span className="font-bold text-slate-100">
                                            {g.symbol} <span className={g.side === 'BUY' ? 'text-emerald-400' : 'text-rose-400'}>({g.side} × {g.quantity})</span>
                                        </span>
                                        <span className={`font-bold ${g.currentPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                                            {g.currentPnl >= 0 ? '+' : ''}₹{Number(g.currentPnl || 0).toFixed(2)}
                                        </span>
                                    </div>
                                    <div className="grid grid-cols-2 gap-1 text-[11px] text-slate-400">
                                        <span>Entry: <strong className="text-slate-200">₹{g.entryPrice}</strong></span>
                                        <span>LTP: <strong className="text-cyan-300">₹{g.currentLtp}</strong></span>
                                        <span>Current SL: <strong className="text-rose-300">{g.slPrice !== null ? `₹${g.slPrice}` : 'OFF'}</strong></span>
                                        <span>CTC Done?: <strong className={g.c2cActivated ? 'text-emerald-400' : 'text-slate-300'}>{g.c2cActivated ? 'YES' : 'NO'}</strong></span>
                                        <span>Locked Floor: <strong className="text-amber-300">{g.lockedProfitFloor !== null ? `₹${g.lockedProfitFloor}` : 'Not Armed'}</strong></span>
                                        <span>Broker SL-M: <strong className="text-slate-300">{g.brokerSlOrderId || (g.paperMode ? 'SIMULATED' : 'LOCAL')}</strong></span>
                                    </div>
                                    <div className="flex gap-2 pt-1">
                                        {!g.c2cActivated && (
                                            <button
                                                type="button"
                                                onClick={async () => {
                                                    await apiPost(`/api/trade/guards/${g.id}/c2c`, {});
                                                    void loadInitial();
                                                }}
                                                className="rounded bg-cyan-500/20 text-cyan-300 border border-cyan-500/40 px-2 py-0.5 text-[10px] font-bold"
                                            >
                                                Move SL to CTC
                                            </button>
                                        )}
                                        <button
                                            type="button"
                                            onClick={async () => {
                                                await apiDelete(`/api/trade/guards/${g.id}`);
                                                void loadInitial();
                                            }}
                                            className="rounded bg-slate-800 text-slate-300 px-2 py-0.5 text-[10px]"
                                        >
                                            Cancel Guard
                                        </button>
                                    </div>
                                </div>
                            ))}
                        </div>
                    </div>
                )}
            </div>

            {/* Settings + Paper Trade Sandbox */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                <form onSubmit={handleSaveSettings} className="panel lg:col-span-2 space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2">
                        <h3 className="text-sm font-bold text-slate-100">Risk Management Settings</h3>
                        <label className="flex items-center gap-2 text-xs text-indigo-300 font-semibold cursor-pointer">
                            <input
                                type="checkbox"
                                checked={settings.paperMode}
                                onChange={(e) => setSettings({ ...settings, paperMode: e.target.checked })}
                            />
                            Paper-Trade / Simulation Mode
                        </label>
                    </div>

                    {validationError && (
                        <div className="rounded border border-rose-500/50 bg-rose-950/60 p-2 text-xs text-rose-300">
                            {validationError}
                        </div>
                    )}

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                        {/* 1. Stop Loss */}
                        <div className="rounded-lg border border-slate-800 bg-slate-950 p-3 space-y-2">
                            <div className="flex items-center justify-between">
                                <span className="font-bold text-slate-200">1. Stop Loss (SL)</span>
                                <Toggle checked={settings.slEnabled} onChange={(v) => setSettings({ ...settings, slEnabled: v })} />
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                                <select
                                    value={settings.slMode}
                                    onChange={(e) => setSettings({ ...settings, slMode: e.target.value })}
                                    className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-slate-200"
                                >
                                    <option value="POINTS">Points</option>
                                    <option value="PERCENT">Percent (%)</option>
                                </select>
                                <input
                                    type="number"
                                    step="0.05"
                                    min="0.05"
                                    value={settings.slValue}
                                    onChange={(e) => setSettings({ ...settings, slValue: e.target.value })}
                                    className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-slate-200"
                                />
                            </div>
                        </div>

                        {/* 2. CTC */}
                        <div className="rounded-lg border border-slate-800 bg-slate-950 p-3 space-y-2">
                            <div className="flex items-center justify-between">
                                <span className="font-bold text-slate-200">2. CTC (Breakeven)</span>
                                <Toggle checked={settings.ctcEnabled} onChange={(v) => setSettings({ ...settings, ctcEnabled: v })} />
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                                <label className="text-[10px] text-slate-400">
                                    Trigger Points
                                    <input
                                        type="number"
                                        step="0.05"
                                        min="0.05"
                                        value={settings.ctcTriggerPoints}
                                        onChange={(e) => setSettings({ ...settings, ctcTriggerPoints: e.target.value })}
                                        className="mt-0.5 w-full rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-200"
                                    />
                                </label>
                                <label className="text-[10px] text-slate-400">
                                    Brokerage Buffer (pts)
                                    <input
                                        type="number"
                                        step="0.05"
                                        min="0"
                                        value={settings.ctcBufferPoints}
                                        onChange={(e) => setSettings({ ...settings, ctcBufferPoints: e.target.value })}
                                        className="mt-0.5 w-full rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-200"
                                    />
                                </label>
                            </div>
                        </div>

                        {/* 3. Profit Lock */}
                        <div className="rounded-lg border border-slate-800 bg-slate-950 p-3 space-y-2">
                            <div className="flex items-center justify-between">
                                <span className="font-bold text-slate-200">3. Profit Lock (₹)</span>
                                <Toggle checked={settings.profitLockEnabled} onChange={(v) => setSettings({ ...settings, profitLockEnabled: v })} />
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                                <label className="text-[10px] text-slate-400">
                                    Trigger Profit (₹)
                                    <input
                                        type="number"
                                        step="1"
                                        min="1"
                                        value={settings.profitLockTrigger}
                                        onChange={(e) => setSettings({ ...settings, profitLockTrigger: e.target.value })}
                                        className="mt-0.5 w-full rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-200"
                                    />
                                </label>
                                <label className="text-[10px] text-slate-400">
                                    Locked Amount (₹)
                                    <input
                                        type="number"
                                        step="1"
                                        min="1"
                                        value={settings.profitLockAmount}
                                        onChange={(e) => setSettings({ ...settings, profitLockAmount: e.target.value })}
                                        className="mt-0.5 w-full rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-200"
                                    />
                                </label>
                            </div>
                            <label className="flex items-center gap-2 text-[11px] text-slate-300 cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={settings.profitLockTrailing}
                                    onChange={(e) => setSettings({ ...settings, profitLockTrailing: e.target.checked })}
                                />
                                Trailing Profit Lock (floor rises with profit)
                            </label>
                        </div>

                        {/* 4. Universal Exit */}
                        <div className="rounded-lg border border-slate-800 bg-slate-950 p-3 space-y-2">
                            <div className="flex items-center justify-between">
                                <span className="font-bold text-slate-200">4. Universal Exit (Kill Switch)</span>
                                <Toggle checked={settings.universalExitEnabled} onChange={(v) => setSettings({ ...settings, universalExitEnabled: v })} />
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                                <label className="text-[10px] text-slate-400">
                                    Max Daily Loss (₹)
                                    <input
                                        type="number"
                                        step="1"
                                        min="1"
                                        value={settings.maxDailyLoss}
                                        onChange={(e) => setSettings({ ...settings, maxDailyLoss: e.target.value })}
                                        className="mt-0.5 w-full rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-200"
                                    />
                                </label>
                                <label className="text-[10px] text-slate-400">
                                    Max Daily Profit (₹)
                                    <input
                                        type="number"
                                        step="1"
                                        min="1"
                                        disabled={!settings.maxDailyProfitEnabled}
                                        value={settings.maxDailyProfit}
                                        onChange={(e) => setSettings({ ...settings, maxDailyProfit: e.target.value })}
                                        className="mt-0.5 w-full rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-200 disabled:opacity-40"
                                    />
                                </label>
                            </div>
                            <label className="flex items-center gap-2 text-[11px] text-slate-300 cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={settings.maxDailyProfitEnabled}
                                    onChange={(e) => setSettings({ ...settings, maxDailyProfitEnabled: e.target.checked })}
                                />
                                Enable Max Daily Profit Target
                            </label>
                        </div>

                        {/* 5. Consecutive SL Limit */}
                        <div className="rounded-lg border border-slate-800 bg-slate-950 p-3 space-y-2 md:col-span-2">
                            <div className="flex items-center justify-between">
                                <span className="font-bold text-slate-200">5. Consecutive SL Hit Limit</span>
                                <Toggle checked={settings.consecutiveSlEnabled} onChange={(v) => setSettings({ ...settings, consecutiveSlEnabled: v })} />
                            </div>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                <label className="text-[10px] text-slate-400">
                                    Max Consecutive SL Hits
                                    <input
                                        type="number"
                                        min="1"
                                        step="1"
                                        value={settings.maxConsecutiveSlHits}
                                        onChange={(e) => setSettings({ ...settings, maxConsecutiveSlHits: e.target.value })}
                                        className="mt-0.5 w-full rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-200"
                                    />
                                </label>
                                <label className="text-[10px] text-slate-400">
                                    Counter Reset Rule
                                    <select
                                        value={settings.consecutiveSlResetRule}
                                        onChange={(e) => setSettings({ ...settings, consecutiveSlResetRule: e.target.value })}
                                        className="mt-0.5 w-full rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-200"
                                    >
                                        <option value="NON_LOSS">Winning / CTC ≥ 0 / Profit Lock</option>
                                        <option value="STRICT_PROFIT">Strict Profit (&gt; ₹0) Only</option>
                                        <option value="NEXT_DAY_ONLY">Next Trading Day Only</option>
                                    </select>
                                </label>
                            </div>
                        </div>
                    </div>

                    <button
                        type="submit"
                        disabled={saving}
                        className="w-full rounded-lg bg-cyan-500 hover:bg-cyan-400 py-2 text-xs font-bold text-slate-950 disabled:opacity-50"
                    >
                        {saving ? 'Saving...' : 'Save Risk Settings'}
                    </button>
                </form>

                {/* Paper-Trade / Tick Simulation Sandbox */}
                <div className="panel space-y-3 text-xs">
                    <h3 className="text-sm font-bold text-slate-100 border-b border-slate-800 pb-2">
                        Paper-Trade & Tick Simulator
                    </h3>
                    <form onSubmit={handlePlacePaperTrade} className="space-y-2">
                        <div className="grid grid-cols-2 gap-2">
                            <input
                                type="text"
                                value={simSymbol}
                                onChange={(e) => setSimSymbol(e.target.value.toUpperCase())}
                                placeholder="Symbol"
                                className="rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-200 uppercase"
                            />
                            <select
                                value={simSide}
                                onChange={(e) => setSimSide(e.target.value)}
                                className="rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-200"
                            >
                                <option value="BUY">BUY (Long)</option>
                                <option value="SELL">SELL (Short)</option>
                            </select>
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                            <label className="text-[10px] text-slate-400">
                                Qty
                                <input
                                    type="number"
                                    min="1"
                                    value={simQty}
                                    onChange={(e) => setSimQty(e.target.value)}
                                    className="mt-0.5 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-200"
                                />
                            </label>
                            <label className="text-[10px] text-slate-400">
                                Entry Price (₹)
                                <input
                                    type="number"
                                    step="0.05"
                                    min="0.05"
                                    value={simEntry}
                                    onChange={(e) => setSimEntry(e.target.value)}
                                    className="mt-0.5 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-200"
                                />
                            </label>
                        </div>
                        <button type="submit" className="w-full rounded bg-indigo-500 hover:bg-indigo-400 py-1.5 font-bold text-slate-950">
                            Open Paper Position
                        </button>
                    </form>

                    <form onSubmit={handleSimulateTick} className="space-y-2 border-t border-slate-800 pt-3">
                        <label className="block text-[10px] text-slate-400">
                            Simulate Live Tick Price (₹) for {simSymbol}
                            <input
                                type="number"
                                step="0.05"
                                min="0.05"
                                value={simLtp}
                                onChange={(e) => setSimLtp(e.target.value)}
                                className="mt-0.5 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-200"
                            />
                        </label>
                        <button type="submit" className="w-full rounded bg-slate-800 hover:bg-slate-700 py-1.5 font-bold text-cyan-300 border border-cyan-500/30">
                            Send Simulated Tick
                        </button>
                    </form>
                </div>
            </div>

            {/* Risk Log Table */}
            <div className="panel space-y-2">
                <h3 className="text-sm font-bold text-slate-100 border-b border-slate-800 pb-2">Risk Log</h3>
                {logs.length === 0 ? (
                    <div className="py-8 text-center text-xs text-slate-500">No risk events logged yet.</div>
                ) : (
                    <div className="overflow-x-auto max-h-80 overflow-y-auto">
                        <table className="w-full text-left text-xs">
                            <thead className="sticky top-0 bg-slate-900 text-[11px] text-slate-400 border-b border-slate-800">
                                <tr>
                                    <th className="py-2 px-2">Time</th>
                                    <th className="py-2 px-2">Rule</th>
                                    <th className="py-2 px-2">Symbol</th>
                                    <th className="py-2 px-2">Price</th>
                                    <th className="py-2 px-2">P&L</th>
                                    <th className="py-2 px-2">Mode</th>
                                    <th className="py-2 px-2">Detail</th>
                                </tr>
                            </thead>
                            <tbody>
                                {logs.map((log, idx) => (
                                    <tr key={log.id || idx} className="border-b border-slate-900/80 hover:bg-slate-950/40">
                                        <td className="py-1.5 px-2 text-slate-400 whitespace-nowrap">
                                            {new Date(log.timestamp).toLocaleTimeString('en-IN', { hour12: false })}
                                        </td>
                                        <td className="py-1.5 px-2 font-bold text-cyan-300 whitespace-nowrap">{log.rule}</td>
                                        <td className="py-1.5 px-2 text-slate-200">{log.symbol || '-'}</td>
                                        <td className="py-1.5 px-2 text-slate-300">{log.price != null ? `₹${log.price}` : '-'}</td>
                                        <td className={`py-1.5 px-2 font-semibold ${
                                            log.pnl == null ? 'text-slate-400' : (log.pnl >= 0 ? 'text-emerald-400' : 'text-rose-400')
                                        }`}>
                                            {log.pnl != null ? `${log.pnl >= 0 ? '+' : ''}₹${Number(log.pnl).toFixed(2)}` : '-'}
                                        </td>
                                        <td className="py-1.5 px-2 text-[10px] text-slate-400">{log.mode}</td>
                                        <td className="py-1.5 px-2 text-slate-300">{log.detail}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>

            {/* Manual Override Confirm Popup */}
            {showOverrideModal && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 px-4">
                    <div className="panel max-w-md w-full border border-rose-500/50 space-y-3">
                        <h4 className="text-sm font-bold text-rose-300">Confirm Manual Override</h4>
                        <p className="text-xs text-slate-300">
                            The algo was stopped today because: <strong>{status?.stopReason}</strong>.
                            Are you sure you want to override this safety stop and allow new orders?
                        </p>
                        <div className="flex justify-end gap-2 pt-2">
                            <button
                                type="button"
                                onClick={() => setShowOverrideModal(false)}
                                className="rounded bg-slate-800 px-3 py-1.5 text-xs text-slate-300"
                            >
                                Cancel
                            </button>
                            <button
                                type="button"
                                onClick={handleOverrideConfirm}
                                className="rounded bg-rose-500 hover:bg-rose-400 px-3 py-1.5 text-xs font-bold text-slate-950"
                            >
                                Yes, Override & Resume
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </section>
    );
}

function Toggle({ checked, onChange }) {
    return (
        <button
            type="button"
            onClick={() => onChange(!checked)}
            className={`px-2 py-0.5 rounded text-[10px] font-bold transition-colors ${
                checked ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40' : 'bg-slate-800 text-slate-400 border border-slate-700'
            }`}
        >
            {checked ? 'ON' : 'OFF'}
        </button>
    );
}
