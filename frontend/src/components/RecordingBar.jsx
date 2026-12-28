import { useEffect, useState } from 'react';
import { apiGet, apiPost } from '../lib/api';
import { useKeptState } from '../lib/keptState';

const istTime = (ms) => new Date(ms).toLocaleTimeString('en-IN', { hour12: false, timeZone: 'Asia/Kolkata' });

/** Recording mode: choose a recording and play it. The Algo 1 and Algo 2 tabs then run on its prices. */
export function RecordingBar({ session, brokerMode }) {
    const [files, setFiles] = useState([]);
    const [chosen, setChosen] = useKeptState('chosenRecording', '');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');

    const loadFiles = () => {
        apiGet('/api/recorder/status')
            .then((res) => setFiles(res.files || []))
            .catch((err) => setError(err.message));
    };
    useEffect(loadFiles, []);

    const send = async (path, body = {}) => {
        setBusy(true);
        setError('');
        try {
            await apiPost(`/api/recording/${path}`, body);
        } catch (err) {
            setError(err.message);
        } finally {
            setBusy(false);
        }
    };

    const name = chosen || session?.name || '';
    const length = session ? Math.max(1, session.until - session.from) : 1;
    const done = session ? Math.min(100, Math.max(0, ((session.now - session.from) / length) * 100)) : 0;

    return (
        <section className="space-y-2 rounded-xl border border-cyan-500/30 bg-cyan-500/5 px-4 py-2.5 text-xs text-cyan-100" aria-label="Recording">
            <div className="flex flex-wrap items-center gap-2">
                <span className="font-bold text-cyan-300">⏺ Recording</span>
                <select
                    value={name}
                    onChange={(event) => setChosen(event.target.value)}
                    onFocus={loadFiles} // a recording may have been made since
                    disabled={busy}
                    aria-label="Choose a recording"
                    className="max-w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                >
                    <option value="">Choose a recording…</option>
                    {files.map((file) => (
                        <option key={file.name} value={file.name}>
                            {file.date} {file.time || ''} · {file.contracts.join(' + ')}
                        </option>
                    ))}
                </select>
                <button type="button" disabled={busy || !name} onClick={() => void send('open', { name })} className="btn-secondary px-2.5 py-1">
                    Open
                </button>

                {session && (
                    <>
                        <button
                            type="button"
                            disabled={busy || session.ended}
                            onClick={() => void send('control', { action: session.playing ? 'pause' : 'play' })}
                            className="btn bg-cyan-400 px-3 py-1 text-slate-950 hover:bg-cyan-300"
                        >
                            {session.playing ? '⏸ Pause' : '▶ Play'}
                        </button>
                        <button type="button" disabled={busy} onClick={() => void send('restart')} className="btn-secondary px-2.5 py-1" title="Trades are cleared, your conditions stay">
                            ⏮ From the start
                        </button>
                        <div className="segmented" role="group" aria-label="Speed">
                            {session.speeds.map((speed) => (
                                <button
                                    key={speed}
                                    type="button"
                                    onClick={() => void send('control', { speed })}
                                    aria-pressed={session.speed === speed}
                                    className={`segmented-item px-2 py-1 ${session.speed === speed ? 'bg-cyan-400 text-slate-950 hover:text-slate-950' : ''}`}
                                >
                                    {speed}x
                                </button>
                            ))}
                        </div>
                        <span className="font-mono text-slate-200">
                            {session.day} {istTime(session.now)} / {istTime(session.until)} IST{session.ended ? ' · finished' : ''}
                        </span>
                    </>
                )}
            </div>
            {session && (
                <div className="h-1 overflow-hidden rounded bg-slate-800">
                    <div className="h-full bg-cyan-400" style={{ width: `${done}%` }} />
                </div>
            )}
            <p className="text-[11px] text-slate-400">
                {session
                    ? 'Orders here are pretend. Your conditions are a copy: changes here do not change your Paper or Real rules, and they are gone when you leave Recording.'
                    : 'Open a recording, set your conditions in Algo 1 or Algo 2, switch the algo on and press Play.'}
                {' '}{brokerMode === 'LIVE' ? 'Real' : 'Paper'} trading goes on in the background.
            </p>
            {error && <p role="alert" className="font-semibold text-rose-300">{error}</p>}
        </section>
    );
}
