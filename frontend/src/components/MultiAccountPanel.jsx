import { useEffect, useState } from 'react';
import { apiDelete, apiGet, apiPost } from '../lib/api';
import { formatSignedInr, toneText } from '../lib/priceTone';

export function MultiAccountPanel({ selectedSymbol = '' }) {
    const [accounts, setAccounts] = useState([]);
    const [signalStatus, setSignalStatus] = useState({ stopAll: false, recentExecutions: [] });
    const [form, setForm] = useState({ label: '', apiKey: '', clientCode: '', pin: '', totpSecret: '', quantity: 1 });
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');

    const refresh = async () => {
        try {
            const [accountRes, signalRes] = await Promise.all([
                apiGet('/api/accounts'),
                apiGet('/api/signals/status')
            ]);
            setAccounts(accountRes.accounts || []);
            setSignalStatus(signalRes);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to load accounts');
        }
    };

    useEffect(() => {
        void refresh();
        const timer = setInterval(() => void refresh(), 30_000);
        return () => clearInterval(timer);
    }, []);

    const addAccount = async (event) => {
        event.preventDefault();
        setBusy(true);
        setError('');
        try {
            await apiPost('/api/accounts', form);
            setForm({ label: '', apiKey: '', clientCode: '', pin: '', totpSecret: '', quantity: 1 });
            await refresh();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to add account');
        } finally {
            setBusy(false);
        }
    };

    const updateAccount = async (id, patch) => {
        setBusy(true);
        setError('');
        try {
            await apiPost(`/api/accounts/${encodeURIComponent(id)}/settings`, patch);
            await refresh();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to update account');
        } finally {
            setBusy(false);
        }
    };

    const stopAll = async (stop) => {
        setBusy(true);
        setError('');
        try {
            const res = await apiPost('/api/trading/stop-all', { stop });
            if (res?.waiting?.length > 0) setError(`Trading is stopped. Still being sold: ${res.waiting.join(', ')}.`);
            await refresh();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'STOP ALL failed');
        } finally {
            setBusy(false);
        }
    };

    const sendSignal = async (side) => {
        if (!selectedSymbol) {
            setError('Select a symbol before sending a signal');
            return;
        }
        setBusy(true);
        setError('');
        try {
            // Signals are LIMIT-only (priced from the live LTP by the backend); MARKET is refused.
            await apiPost('/api/signals', { symbol: selectedSymbol, side, orderType: 'LIMIT', productType: 'INTRADAY' });
            await refresh();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Signal execution failed');
        } finally {
            setBusy(false);
        }
    };

    return (
        <section className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                    <h2 className="text-base font-bold text-slate-100">Multi-Account Trading</h2>
                    <p className="text-xs text-slate-400">Up to 3 Angel One accounts · paper-first safety</p>
                </div>
                <button
                    type="button"
                    onClick={() => stopAll(!signalStatus.stopAll)}
                    disabled={busy}
                    className={`rounded-lg px-4 py-2 text-xs font-bold ${signalStatus.stopAll ? 'bg-emerald-500 text-slate-950' : 'bg-rose-600 text-white hover:bg-rose-500'}`}
                >
                    {signalStatus.stopAll ? 'Resume Trading' : 'STOP ALL Trading'}
                </button>
            </div>

            {error && <div className="rounded-lg border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-300">{error}</div>}

            <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
                {accounts.map((account) => (
                    <div key={account.id} className="panel space-y-3">
                        <div className="flex items-start justify-between gap-2">
                            <div>
                                <div className="font-bold text-slate-100">{account.label}</div>
                                <div className="text-[10px] text-slate-500">{account.id}</div>
                            </div>
                            <label className="flex items-center gap-2 text-xs text-slate-300">
                                <input
                                    type="checkbox"
                                    checked={account.enabled}
                                    onChange={(event) => updateAccount(account.id, { enabled: event.target.checked })}
                                    className="accent-cyan-500"
                                />
                                Enabled
                            </label>
                        </div>
                        <div className="grid grid-cols-2 gap-2 text-xs">
                            <label className="text-slate-400">Base Lots
                                <input type="number" min="1" value={account.quantity} onChange={(event) => updateAccount(account.id, { quantity: Number(event.target.value) })} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100" />
                            </label>
                            <div className="rounded bg-slate-950 p-2"><div className="text-slate-500">Lot source</div><div className="font-bold text-slate-200">Broker master</div></div>
                        </div>
                        <div className="grid grid-cols-2 gap-2 text-xs">
                            <div className="rounded bg-slate-950 p-2"><div className="text-slate-500">Day P&amp;L</div><div className={`font-bold tabular-nums ${toneText(account.snapshot?.dayPnl)}`}>{formatSignedInr(account.snapshot?.dayPnl ?? 0)}</div></div>
                            <div className="rounded bg-slate-950 p-2"><div className="text-slate-500">Positions</div><div className="font-bold text-slate-200">{account.snapshot?.positions?.length || 0}</div></div>
                        </div>
                        {account.lastError && <div className="rounded border border-amber-500/30 bg-amber-950/30 px-2 py-1 text-[10px] text-amber-300">{account.lastError}</div>}
                        <div className="flex gap-2">
                            <button type="button" onClick={() => apiPost(`/api/accounts/${encodeURIComponent(account.id)}/connect`).then(refresh).catch((err) => setError(err.message))} className="rounded bg-cyan-500/15 px-2 py-1 text-[11px] font-bold text-cyan-300">Reconnect</button>
                            <button type="button" onClick={() => {
                                if (window.confirm(`Remove the account ${account.label}? Its login data is deleted.`)) {
                                    apiDelete(`/api/accounts/${encodeURIComponent(account.id)}`).then(refresh).catch((err) => setError(err.message));
                                }
                            }} className="rounded bg-rose-500/15 px-2 py-1 text-[11px] font-bold text-rose-300">Remove</button>
                        </div>
                        <div className="flex flex-wrap gap-2 text-xs">
                            <button type="button" onClick={() => apiPost(`/api/accounts/${encodeURIComponent(account.id)}/mode`, { mode: 'PAPER' }).then(refresh)} className={`rounded px-2 py-1 font-bold ${account.mode === 'PAPER' ? 'bg-amber-500 text-slate-950' : 'bg-slate-800 text-slate-300'}`}>PAPER</button>
                            <button type="button" onClick={() => {
                                if (window.confirm(`Switch ${account.label} to LIVE trading? Real broker orders will be placed.`)) {
                                    apiPost(`/api/accounts/${encodeURIComponent(account.id)}/mode`, { mode: 'LIVE', confirmLive: true }).then(refresh).catch((err) => setError(err.message));
                                }
                            }} className={`rounded px-2 py-1 font-bold ${account.mode === 'LIVE' ? 'bg-emerald-500 text-slate-950' : 'bg-slate-800 text-slate-300'}`}>LIVE</button>
                        </div>
                    </div>
                ))}
            </div>

            {accounts.length < 3 && (
                <form onSubmit={addAccount} className="panel grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                    {[
                        ['label', 'Account label'], ['apiKey', 'SmartAPI API key'], ['clientCode', 'Angel client code'], ['pin', 'Trading PIN'], ['totpSecret', 'TOTP secret'],
                    ].map(([key, label]) => (
                        <input
                            key={key}
                            type={key === 'pin' || key === 'totpSecret' ? 'password' : 'text'}
                            placeholder={label}
                            value={form[key]}
                            onChange={(event) => setForm((current) => ({ ...current, [key]: event.target.value }))}
                            className="rounded border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100"
                        />
                    ))}
                    <input type="number" min="1" value={form.quantity} onChange={(event) => setForm((current) => ({ ...current, quantity: Number(event.target.value) }))} className="rounded border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100" placeholder="Base lots" />
                    <button type="submit" disabled={busy} className="rounded bg-cyan-500 px-3 py-2 text-xs font-bold text-slate-950">Authorize &amp; Connect</button>
                </form>
            )}

            <div className="panel flex flex-wrap items-center justify-between gap-3">
                <div><div className="text-xs font-bold text-slate-200">Central Signal</div><div className="text-[10px] text-slate-500">Selected symbol: {selectedSymbol || 'None'}</div></div>
                <div className="flex gap-2">
                    <button type="button" onClick={() => sendSignal('BUY')} disabled={busy || signalStatus.stopAll} className="rounded bg-emerald-500 px-4 py-2 text-xs font-bold text-slate-950">BUY</button>
                    <button type="button" onClick={() => sendSignal('SELL')} disabled={busy || signalStatus.stopAll} className="rounded bg-rose-500 px-4 py-2 text-xs font-bold text-white">SELL</button>
                    <button type="button" onClick={() => sendSignal('EXIT')} disabled={busy || signalStatus.stopAll} className="rounded bg-amber-500 px-4 py-2 text-xs font-bold text-slate-950">EXIT</button>
                </div>
            </div>

            {signalStatus.recentExecutions?.length > 0 && (
                <div className="panel overflow-x-auto">
                    <table className="w-full text-left text-xs">
                        <thead><tr className="border-b border-slate-800 text-slate-400"><th className="py-2">Symbol</th><th>Side</th><th>Account</th><th>Status</th><th>Quantity</th><th>Order ID</th></tr></thead>
                        <tbody>{signalStatus.recentExecutions.flatMap((execution) => execution.results.map((result) => (
                            <tr key={`${execution.signalId}-${result.accountId}`} className="border-b border-slate-900"><td className="py-2">{execution.symbol}</td><td>{execution.side}</td><td>{result.label}</td><td className={['FILLED', 'PARTIAL', 'WAITING', 'SUBMITTED'].includes(result.status) ? 'text-emerald-400' : 'text-rose-400'}>{result.status}</td><td>{result.quantity}</td><td>{result.orderId || '-'}</td></tr>
                        )))}</tbody>
                    </table>
                </div>
            )}
        </section>
    );
}
