import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { useApi } from '../lib/apiContext';
import { useKeep, useRestored } from '../lib/keptState';
import { NumberField } from './NumberField';

// Mirrors shared/indicators/defaults.js (risk block). Every amount accepts 0 = that limit is off.
export const DEFAULT_RISK = {
    sl_enabled: false,
    sl_points: 10,
    ctc_enabled: false,
    ctc_trigger_points: 10,
    ctc_lock_points: 0,
    pl_enabled: false,
    pl_trigger_amount: 1000,
    pl_lock_amount: 1000,
    ue_enabled: false,
    ue_max_loss: 5000,
    ue_max_profit: 5000,
    ue_profit_mode: 'AMOUNT',
    csl_enabled: false,
    csl_max_count: 3
};

const pts = (n) => Number(Number(n || 0).toFixed(2));
const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const inputClass = 'w-full rounded border border-slate-700 bg-slate-950 px-1.5 py-1 text-slate-100';

/** Day-loss room left before Universal Exit fires: null = not enabled, Infinity = no loss limit (0). */
export function maxLossRemaining(settings = {}, dayPnl = 0) {
    if (!settings.ue_enabled) return null;
    const maxLoss = Number(settings.ue_max_loss || 0);
    if (!(maxLoss > 0)) return Infinity;
    return Math.max(0, maxLoss - Math.abs(Math.min(0, Number(dayPnl || 0))));
}

/** One-line summary of the active rules, e.g. "SL 10 pts · CTC +10 · Day loss ₹5,000". */
export function riskSummary(settings = {}) {
    const parts = [];
    if (settings.sl_enabled && Number(settings.sl_points) > 0) parts.push(`SL ${settings.sl_points} pts`);
    if (settings.ctc_enabled && Number(settings.ctc_trigger_points) > 0) parts.push(`CTC +${settings.ctc_trigger_points}`);
    if (settings.pl_enabled && Number(settings.pl_trigger_amount) > 0) parts.push(`Lock ${inr(settings.pl_trigger_amount)}→${inr(settings.pl_lock_amount)}`);
    if (settings.ue_enabled) {
        const loss = Number(settings.ue_max_loss) > 0 ? `-${inr(settings.ue_max_loss)}` : 'no loss limit';
        const profit = Number(settings.ue_max_profit) > 0
            ? (settings.ue_profit_mode === 'PERCENT' ? `+${settings.ue_max_profit}%` : `+${inr(settings.ue_max_profit)}`)
            : 'no profit target';
        parts.push(`Day ${loss} / ${profit}`);
    }
    if (settings.csl_enabled) parts.push(`Max ${settings.csl_max_count} SL hits`);
    return parts.length ? parts.join(' · ') : 'No risk rules on';
}

/** Plain-language explanation of the 5 risk controls, with an example using the current values. */
function RiskGuide({ risk }) {
    const entry = 100;
    const qty = 75;
    const sl = pts(risk.sl_points);
    const trig = pts(risk.ctc_trigger_points);
    let lock = pts(risk.ctc_lock_points);
    if (trig > 0 && lock >= trig) lock = trig / 2;
    const plTrig = Number(risk.pl_trigger_amount || 0);
    const plLock = Number(risk.pl_lock_amount || 0);
    const profitUnit = Number(risk.ue_max_profit) > 0
        ? (risk.ue_profit_mode === 'PERCENT' ? `≥ ${risk.ue_max_profit}% of capital` : `≥ ${inr(risk.ue_max_profit)}`)
        : null;
    const lossUnit = Number(risk.ue_max_loss) > 0 ? `≤ -${inr(risk.ue_max_loss)}` : null;
    const ueExample = lossUnit || profitUnit
        ? `Day P&L ${[lossUnit, profitUnit].filter(Boolean).join(' or ')} → exit everything and halt. Use "Unlock" to trade again the same day.`
        : 'Both limits are 0, so Universal Exit never fires.';

    const items = [
        {
            title: '1. Stop Loss',
            on: risk.sl_enabled && sl > 0,
            what: 'Closes a trade when price moves the set number of points against your entry. This caps the loss on every single trade. 0 = off.',
            example: `Buy at ${entry}, SL ${sl} pts → exits if price falls to ${pts(entry - sl)} (loss ${inr(sl * qty)} on ${qty} qty). Counts as an "SL hit".`
        },
        {
            title: '2. Cost-to-Cost (CTC)',
            on: risk.ctc_enabled && trig > 0,
            what: 'Once the trade is in profit by "Activate at" points, the stop moves to entry + "Move stop to" points, so a winning trade cannot turn into a loss. It replaces the stop loss for that trade and is not counted as an SL hit. Activate at 0 = off.',
            example: `Buy at ${entry}. When price reaches ${pts(entry + trig)}, the stop moves to ${pts(entry + lock)}${lock > 0 ? ` (locks ${inr(lock * qty)})` : ' (exact cost, no loss)'}. If price then falls back to ${pts(entry + lock)}, the trade exits.`
        },
        {
            title: '3. Profit Lock (₹ per trade)',
            on: risk.pl_enabled && plTrig > 0,
            what: 'When the trade\'s rupee profit reaches "Trigger ₹" the lock arms; if the profit then drops back to "Lock ₹" or below, the trade exits and keeps that profit. Keep Lock lower than Trigger. Trigger 0 = off.',
            example: `Trigger ${inr(plTrig)}, Lock ${inr(plLock)}: profit touches ${inr(plTrig)} → armed; if it falls to ${inr(plLock)} the trade closes with about ${inr(plLock)} profit.`
        },
        {
            title: '4. Universal Exit (whole day)',
            on: risk.ue_enabled,
            what: "Watches the day's total P&L across all positions. When it reaches the max loss or the max profit, every open position is closed and new trades stop for the rest of the day. Set either limit to 0 to switch just that side off.",
            example: ueExample
        },
        {
            title: '5. Max SL Hits',
            on: risk.csl_enabled,
            what: 'Counts stop-loss exits in a row. When the count reaches the limit, no new trades are taken for the rest of the day. Algo 1 counts CE and PE each on its own and stops only that side, until its rule is switched OFF and ON; with this control off, its first SL hit does that. Open trades stay protected. A profitable exit resets the count; CTC exits do not change it.',
            example: `Limit ${risk.csl_max_count}: after ${risk.csl_max_count} SL hits in a row, no new entries until tomorrow (or "Unlock").`
        }
    ];

    return (
        <details className="rounded border border-slate-800 bg-slate-950/60 p-2.5">
            <summary className="cursor-pointer select-none text-[11px] font-bold text-cyan-300">
                What do these 5 risk controls do? (example with your numbers)
            </summary>
            <div className="mt-2 grid gap-2 md:grid-cols-2 lg:grid-cols-3">
                {items.map((item) => (
                    <div key={item.title} className="rounded border border-slate-800 bg-slate-900/60 p-2">
                        <div className="flex items-center justify-between gap-2">
                            <span className="font-bold text-slate-200">{item.title}</span>
                            <span className={`rounded px-1.5 py-0.5 text-[9px] font-bold ${item.on ? 'bg-emerald-500/20 text-emerald-300' : 'bg-slate-800 text-slate-500'}`}>
                                {item.on ? 'ON' : 'OFF'}
                            </span>
                        </div>
                        <p className="mt-1 text-[11px] leading-snug text-slate-400">{item.what}</p>
                        <p className="mt-1 text-[11px] leading-snug text-slate-300">{item.example}</p>
                    </div>
                ))}
                <div className="rounded border border-slate-800 bg-slate-900/60 p-2 text-[11px] leading-snug text-slate-400">
                    <span className="font-bold text-slate-200">Applies to every position:</span> manual trades from the terminal and automated ones.
                    Checked on every price tick: Stop Loss (or the CTC stop once active) → Cost-to-Cost → Profit Lock. Universal Exit is checked
                    for the whole account at most once a second. A halt blocks new entries only; closing a position is always allowed.
                </div>
            </div>
        </details>
    );
}

function Toggle({ checked, onChange, children }) {
    return (
        <label className="flex items-center gap-2 font-semibold text-slate-200">
            <input type="checkbox" checked={Boolean(checked)} onChange={(e) => onChange(e.target.checked)} className="accent-cyan-500" />
            {children}
        </label>
    );
}

/**
 * The one place risk rules are edited. Saving applies them at once to every open position
 * (manual and automated). `risk` is the live status from the backend (settings, day P&L,
 * halt state, tracked positions); `onChanged` reloads it after an action.
 * The parent can call `ref.current.saveIfDirty()` to save unsaved edits with its own save.
 */
export const RiskManagementPanel = forwardRef(function RiskManagementPanel({ risk = null, onChanged = null }, ref) {
    const { apiPost } = useApi();
    // Edits that are not saved yet are still there after a refresh.
    const unsaved = useRestored('riskForm');
    const [form, setForm] = useState(unsaved || DEFAULT_RISK);
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState(null);
    const dirtyRef = useRef(Boolean(unsaved));
    useKeep('riskForm', dirtyRef.current ? form : null);

    // Follow the saved settings until the user starts editing.
    useEffect(() => {
        if (!dirtyRef.current && risk?.settings) setForm((prev) => ({ ...prev, ...risk.settings }));
    }, [risk?.settings]);

    const update = (key, value) => {
        dirtyRef.current = true;
        setMessage(null);
        setForm((prev) => ({ ...prev, [key]: value }));
    };

    const save = async ({ silent = false } = {}) => {
        setBusy(true);
        try {
            const res = await apiPost('/api/risk/settings', { risk: form });
            dirtyRef.current = false;
            if (res?.risk) setForm((prev) => ({ ...prev, ...res.risk }));
            if (res?.warnings?.length) {
                setMessage({ type: 'warn', text: `Saved, but some values were invalid and reset: ${res.warnings.join('; ')}` });
            } else if (!silent) {
                setMessage({ type: 'ok', text: 'Risk rules saved — active now on every open position (manual and automated).' });
            }
            await onChanged?.();
        } catch (err) {
            setMessage({ type: 'error', text: err instanceof Error ? err.message : 'Failed to save risk settings' });
            throw err;
        } finally {
            setBusy(false);
        }
    };

    useImperativeHandle(ref, () => ({
        isDirty: () => dirtyRef.current,
        saveIfDirty: () => (dirtyRef.current ? save({ silent: true }) : Promise.resolve())
    }));

    const runAction = async (path, okText, failText) => {
        setBusy(true);
        setMessage(null);
        try {
            const res = await apiPost(path, {});
            setMessage({ type: 'ok', text: res?.message || okText });
            await onChanged?.();
        } catch (err) {
            setMessage({ type: 'error', text: err instanceof Error ? err.message : failText });
        } finally {
            setBusy(false);
        }
    };

    const positions = Array.isArray(risk?.positions) ? risk.positions : [];
    const dayPnl = Number(risk?.dayPnl || 0);
    const remaining = maxLossRemaining(risk?.settings || {}, dayPnl);
    // The same rule as in the backend, which refuses to save such values.
    const ctcTrigger = Number(form.ctc_trigger_points || 0);
    const ctcLock = Number(form.ctc_lock_points || 0);
    const ctcRefused = (form.ctc_enabled || ctcTrigger > 0 || ctcLock > 0) && ctcLock >= ctcTrigger;

    return (
        <div className="space-y-3 rounded-lg border border-cyan-500/30 bg-cyan-950/15 p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-cyan-500/20 pb-2">
                <div className="flex flex-wrap items-center gap-2">
                    <span className="font-bold text-cyan-300">Risk Management (manual + automated trades)</span>
                    <span className={`rounded-full border px-2 py-0.5 text-[10px] font-bold ${
                        risk?.halted
                            ? 'border-rose-500/40 bg-rose-500/20 text-rose-300'
                            : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                    }`}>
                        {risk?.halted ? `HALTED: ${risk.haltReason}` : 'ACTIVE ON LIVE TICKS'}
                    </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                    {risk?.halted && (
                        <button
                            type="button"
                            disabled={busy}
                            onClick={() => void runAction('/api/risk/reset-day', 'Risk halt unlocked — trading resumed', 'Failed to unlock risk halt')}
                            className="rounded bg-amber-500 px-2.5 py-1 text-[11px] font-bold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
                        >
                            Unlock &amp; Resume
                        </button>
                    )}
                    {positions.length > 0 && (
                        <button
                            type="button"
                            disabled={busy}
                            onClick={() => {
                                if (window.confirm(`Exit all ${positions.length} risk-managed position(s) at market now?`)) {
                                    void runAction('/api/risk/exit-all', 'Exit orders sent for all risk-managed positions', 'Failed to exit positions');
                                }
                            }}
                            className="rounded bg-rose-500 px-2.5 py-1 text-[11px] font-bold text-slate-950 hover:bg-rose-400 disabled:opacity-50"
                        >
                            Exit All ({positions.length})
                        </button>
                    )}
                    <button
                        type="button"
                        disabled={busy}
                        onClick={() => void save().catch(() => {})}
                        className="rounded bg-cyan-500 px-3 py-1 text-[11px] font-bold text-slate-950 hover:bg-cyan-400 disabled:opacity-50"
                    >
                        {busy ? 'Saving…' : 'Save & Apply Risk Rules'}
                    </button>
                </div>
            </div>

            {message && (
                <p className={`rounded border px-2.5 py-1.5 text-[11px] ${
                    message.type === 'error'
                        ? 'border-rose-500/30 bg-rose-950/30 text-rose-300'
                        : message.type === 'warn'
                            ? 'border-amber-500/30 bg-amber-950/30 text-amber-200'
                            : 'border-emerald-500/30 bg-emerald-950/30 text-emerald-300'
                }`}>
                    {message.text}
                </p>
            )}

            <div className="grid gap-2 sm:grid-cols-4">
                <div className="rounded border border-slate-800 bg-slate-950/60 p-2">
                    <span className="text-[11px] text-slate-400">Live Day P&amp;L</span>
                    <div className={`mt-0.5 font-bold ${dayPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                        ₹{dayPnl.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </div>
                </div>
                <div className="rounded border border-slate-800 bg-slate-950/60 p-2">
                    <span className="text-[11px] text-slate-400">Day Loss Left Before Universal Exit</span>
                    <div className="mt-0.5 font-bold text-slate-200">
                        {remaining == null ? 'Universal Exit off' : remaining === Infinity ? 'No loss limit (0)' : inr(remaining)}
                    </div>
                </div>
                <div className="rounded border border-slate-800 bg-slate-950/60 p-2">
                    <span className="text-[11px] text-slate-400">Active Rules</span>
                    <div className="mt-0.5 font-bold text-slate-200">{riskSummary(risk?.settings || {})}</div>
                </div>
                <div className="rounded border border-slate-800 bg-slate-950/60 p-2">
                    <span className="text-[11px] text-slate-400">Consecutive SL Hits</span>
                    <div className="mt-0.5 font-bold text-slate-200">
                        {Number(risk?.consecutiveSlHits || 0)}
                        {risk?.settings?.csl_enabled ? ` / ${risk.settings.csl_max_count} max` : ' (limit off)'}
                        {Object.entries(risk?.legSlHits || {}).map(([leg, hits]) => (
                            <div key={leg} className="text-[11px] font-normal text-slate-400">Algo 1 {/:(CE|PE)$/.exec(leg)?.[1] || 'rule'}: {hits}</div>
                        ))}
                    </div>
                </div>
            </div>

            <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-5">
                <div className="space-y-1.5 rounded border border-slate-800 bg-slate-950/70 p-2.5">
                    <Toggle checked={form.sl_enabled} onChange={(v) => update('sl_enabled', v)}>Stop Loss (pts)</Toggle>
                    <NumberField min={0} step="0.5" value={form.sl_points} onChange={(v) => update('sl_points', v)} className={inputClass} />
                    <div className="text-[10px] text-slate-500">Points from entry · 0 = off</div>
                </div>

                <div className="space-y-1.5 rounded border border-slate-800 bg-slate-950/70 p-2.5">
                    <Toggle checked={form.ctc_enabled} onChange={(v) => update('ctc_enabled', v)}>Cost-to-Cost (pts)</Toggle>
                    <div className="grid grid-cols-2 gap-1">
                        <label className="block text-[10px] text-slate-500">Activate at +
                            <NumberField
                                min={0}
                                step="0.5"
                                title="Price must move this many points in your favour before cost-to-cost starts "
                                value={form.ctc_trigger_points}
                                onChange={(v) => update('ctc_trigger_points', v)}
                                className={inputClass}
                            />
                        </label>
                        <label className="block text-[10px] text-slate-500">Move stop to +
                            <NumberField
                                min={0}
                                step="0.5"
                                title="Where the stop moves once active: 0 = exact entry (cost), 2 = entry + 2 points"
                                value={form.ctc_lock_points}
                                onChange={(v) => update('ctc_lock_points', v)}
                                className={inputClass}
                            />
                        </label>
                    </div>
                    {ctcRefused && (
                        <div className="text-[10px] text-amber-300">
                            {ctcTrigger > 0 ? '"Move stop to" must be below "Activate at".' : '"Activate at" must be more than 0.'} These values cannot be saved.
                        </div>
                    )}
                </div>

                <div className="space-y-1.5 rounded border border-slate-800 bg-slate-950/70 p-2.5">
                    <Toggle checked={form.pl_enabled} onChange={(v) => update('pl_enabled', v)}>Profit Lock (₹)</Toggle>
                    <div className="grid grid-cols-2 gap-1">
                        <NumberField min={0} title="Trigger profit (₹), 0 = off" value={form.pl_trigger_amount} onChange={(v) => update('pl_trigger_amount', v)} className={inputClass} />
                        <NumberField min={0} title="Lock floor (₹)" value={form.pl_lock_amount} onChange={(v) => update('pl_lock_amount', v)} className={inputClass} />
                    </div>
                    <div className="text-[10px] text-slate-500">Trigger ₹ / Lock ₹</div>
                </div>

                <div className="space-y-1.5 rounded border border-slate-800 bg-slate-950/70 p-2.5">
                    <div className="flex items-center justify-between gap-1">
                        <Toggle checked={form.ue_enabled} onChange={(v) => update('ue_enabled', v)}>Universal Exit</Toggle>
                        <span className="inline-flex overflow-hidden rounded border border-slate-700 bg-slate-900">
                            {[['AMOUNT', '₹'], ['PERCENT', '%']].map(([mode, label]) => (
                                <button
                                    key={mode}
                                    type="button"
                                    onClick={() => update('ue_profit_mode', mode)}
                                    className={`px-1.5 py-0.5 text-[10px] font-bold ${(form.ue_profit_mode === 'PERCENT') === (mode === 'PERCENT') ? 'bg-cyan-500 text-slate-950' : 'text-slate-400'}`}
                                >
                                    {label}
                                </button>
                            ))}
                        </span>
                    </div>
                    <div className="grid grid-cols-2 gap-1">
                        <NumberField min={0} title="Max daily loss (₹), 0 = no loss limit" value={form.ue_max_loss} onChange={(v) => update('ue_max_loss', v)} className={inputClass} />
                        <NumberField
                            min={0}
                            step={form.ue_profit_mode === 'PERCENT' ? '0.1' : '1'}
                            title={`Max daily profit (${form.ue_profit_mode === 'PERCENT' ? '% of capital' : '₹'}), 0 = no profit target`}
                            value={form.ue_max_profit}
                            onChange={(v) => update('ue_max_profit', v)}
                            className={inputClass}
                        />
                    </div>
                    <div className="text-[10px] text-slate-500">Max loss ₹ / profit {form.ue_profit_mode === 'PERCENT' ? '%' : '₹'} · 0 = that side off</div>
                </div>

                <div className="space-y-1.5 rounded border border-slate-800 bg-slate-950/70 p-2.5">
                    <Toggle checked={form.csl_enabled} onChange={(v) => update('csl_enabled', v)}>Max SL Hits</Toggle>
                    <NumberField min={1} step="1" integer value={form.csl_max_count} onChange={(v) => update('csl_max_count', v)} className={inputClass} />
                    <div className="text-[10px] text-slate-500">SL exits in a row before halting</div>
                </div>
            </div>

            <RiskGuide risk={form} />

            {positions.length > 0 && (
                <div className="overflow-x-auto rounded border border-slate-800 bg-slate-950/80 p-2">
                    <div className="mb-1.5 text-[11px] font-bold text-slate-300">Positions under risk protection ({positions.length})</div>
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
                            {positions.map((pos) => (
                                <tr key={`${pos.accountId}|${pos.symbol}`} className="border-b border-slate-900 last:border-0">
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
    );
});
