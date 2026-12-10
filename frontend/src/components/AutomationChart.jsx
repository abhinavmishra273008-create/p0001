import { useEffect, useRef, useState } from 'react';
import { CandleChart } from './CandleChart';
import { INTERVAL_SECONDS, applyTickToBar, bucketTime, mergeLiveCandle, sanitizeCandles } from '../lib/indicators';

const sameSymbol = (left, right) => String(left || '').toUpperCase() === String(right || '').toUpperCase();

const sameBar = (prev, next) => Boolean(prev && next)
    && prev.time === next.time
    && prev.open === next.open
    && prev.high === next.high
    && prev.low === next.low
    && prev.close === next.close;

const EXIT_REASON_TEXT = {
    SL_HIT: 'SL',
    CTC_EXIT: 'CTC',
    PROFIT_LOCK_EXIT: 'Profit lock',
    UNIVERSAL_EXIT: 'Universal exit',
    MAX_LOSS: 'Max loss',
    MAX_PROFIT: 'Max profit',
    MANUAL_RISK_EXIT: 'Manual exit',
    SQUARE_OFF: 'Square-off',
    POSITION_CLOSED: 'Closed'
};

export const exitReasonText = (reason) => {
    const key = String(reason || '').toUpperCase();
    if (EXIT_REASON_TEXT[key]) return EXIT_REASON_TEXT[key];
    if (key.includes('SQUARE')) return 'Square-off';
    if (key.includes('SL')) return 'SL';
    if (key.includes('CANDLE') || key.includes('RED')) return 'Candle exit';
    if (key.includes('INDICATOR')) return 'Indicator exit';
    return key ? key.replace(/_/g, ' ').toLowerCase() : 'Exit';
};

/**
 * Lines for an open position: entry, the live stop (SL or the CTC stop once active),
 * the CTC activation level and the profit-lock levels, from the risk engine's state.
 */
function riskLevels(position, risk, symbol) {
    const riskPos = (risk?.positions || []).find((p) => sameSymbol(p.symbol, symbol)) || null;
    const settings = risk?.settings || {};
    const entry = Number(riskPos?.entryPrice || position.entryPrice || 0);
    if (!(entry > 0)) return [];
    const dir = String(riskPos?.side || 'BUY').toUpperCase() === 'SELL' ? -1 : 1;
    const qty = Number(riskPos?.quantity || position.quantity || 0);
    const lines = [{ price: entry, color: '#10b981', title: 'Entry' }];

    const stop = Number(riskPos?.stopLoss);
    if (Number.isFinite(stop) && stop > 0) {
        lines.push(riskPos?.ctcArmed
            ? { price: stop, color: '#f59e0b', title: 'CTC stop' }
            : { price: stop, color: '#f43f5e', title: 'SL' });
    }
    if (settings.ctc_enabled && !riskPos?.ctcArmed && Number(settings.ctc_trigger_points) > 0) {
        lines.push({ price: entry + dir * Number(settings.ctc_trigger_points), color: '#22d3ee', title: 'CTC activates' });
    }
    if (settings.pl_enabled && qty > 0) {
        if (!riskPos?.profitLockArmed && Number(settings.pl_trigger_amount) > 0) {
            lines.push({ price: entry + dir * (Number(settings.pl_trigger_amount) / qty), color: '#a78bfa', title: 'Profit lock arms' });
        } else if (riskPos?.profitLockArmed) {
            lines.push({ price: entry + dir * (Number(settings.pl_lock_amount || 0) / qty), color: '#a78bfa', title: 'Profit lock exit' });
        }
    }
    return lines.map((line) => ({ ...line, price: Number(Number(line.price).toFixed(2)) }));
}

const formatTime = (ms) => new Date(ms).toLocaleTimeString('en-IN', { hour12: false, timeZone: 'Asia/Kolkata' });

const ltpOf = (ticks, symbol) => {
    const entry = ticks?.[symbol];
    const ltp = Number(entry?.tick?.ltp ?? entry?.ltp);
    return Number.isFinite(ltp) && ltp > 0 ? ltp : 0;
};

/**
 * Live chart of whatever an automation rule trades: the option leg(s) or the direct
 * symbol, plus the underlying spot for option rules. The chart timeframe here is for
 * viewing only; it never changes how the rule trades.
 *
 * instruments: [{ key, label, symbol, token, exchange, position? }]
 *   position: { quantity, entryPrice } when the rule currently holds this instrument.
 */
export function AutomationChart({
    instruments = [],
    defaultInterval = 'ONE_MINUTE',
    chartType = null,
    trades = [],
    risk = null,
    feedState = null,
    ticks = {},
    subscribeChart,
    unsubscribeChart,
    addCandleListener
}) {
    const [selectedKey, setSelectedKey] = useState(instruments[0]?.key || '');
    const [candleInterval, setCandleInterval] = useState(defaultInterval);
    const [candles, setCandles] = useState([]);
    const [liveCandle, setLiveCandle] = useState(null);
    const [notice, setNotice] = useState('');
    const prevSymbolRef = useRef(null);

    // Keep the selection valid when the rule (and so the instrument list) changes.
    const keysSignature = instruments.map((item) => `${item.key}:${item.symbol}`).join('|');
    useEffect(() => {
        if (!instruments.some((item) => item.key === selectedKey)) {
            setSelectedKey(instruments[0]?.key || '');
        }
    }, [keysSignature]); // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => {
        setCandleInterval(defaultInterval);
    }, [defaultInterval]);

    const active = instruments.find((item) => item.key === selectedKey) || instruments[0] || null;
    const symbol = active?.symbol || '';

    useEffect(() => {
        if (!symbol || !subscribeChart || !addCandleListener) {
            prevSymbolRef.current = null;
            setCandles([]);
            setLiveCandle(null);
            setNotice('');
            return undefined;
        }

        const isSameSymbol = sameSymbol(prevSymbolRef.current, symbol);
        prevSymbolRef.current = symbol;

        subscribeChart(symbol, candleInterval, {
            exchange: active?.exchange || undefined,
            symboltoken: active?.token || undefined
        });
        if (!isSameSymbol) {
            setCandles([]);
            setLiveCandle(null);
            setNotice('Loading candles…');
        } else {
            setNotice('Updating timeframe…');
        }

        let alive = true;
        const pending = { current: null };
        let paintFrame = 0;

        const removeListener = addCandleListener((event) => {
            if (!sameSymbol(event.symbol, symbol) || event.interval !== candleInterval) return;

            if (event.type === 'candle:update' || event.type === 'candle:final' || event.type === 'chart:update') {
                setNotice('');
                if (event.type === 'candle:final') {
                    setCandles((prev) => mergeLiveCandle(prev, event.candle, INTERVAL_SECONDS[candleInterval] || 60));
                }
                pending.current = event.candle;
                if (paintFrame) return;
                paintFrame = requestAnimationFrame(() => {
                    paintFrame = 0;
                    const next = pending.current;
                    pending.current = null;
                    if (next) setLiveCandle((prev) => (sameBar(prev, next) ? prev : next));
                });
            } else if (event.type === 'chart:init' || event.type === 'chart:reconciled') {
                if (!alive) return;
                if (Array.isArray(event.candles) && event.candles.length > 0) {
                    setCandles(sanitizeCandles(event.candles));
                    setLiveCandle(null);
                    setNotice(event.stale ? (event.message || '') : '');
                } else {
                    const ltp = ltpOf(ticks, symbol);
                    if (ltp > 0) {
                        setLiveCandle((prev) => prev || applyTickToBar(null, ltp, bucketTime(Date.now(), candleInterval)));
                    }
                    setNotice(event.message || '');
                }
            }
        });

        return () => {
            alive = false;
            if (paintFrame) cancelAnimationFrame(paintFrame);
            unsubscribeChart?.(symbol, candleInterval);
            removeListener();
        };
    }, [symbol, active?.token, active?.exchange, candleInterval, subscribeChart, unsubscribeChart, addCandleListener]); // eslint-disable-line react-hooks/exhaustive-deps

    if (instruments.length === 0) {
        return (
            <div className="rounded-lg border border-slate-800 bg-slate-950/50 px-3 py-6 text-center text-xs text-slate-400">
                Pick a symbol or an option strike below to see its live chart here.
            </div>
        );
    }

    const position = active?.position || null;
    const ltp = ltpOf(ticks, symbol) || Number(liveCandle?.close || 0);
    const pnl = position && ltp > 0 ? (ltp - Number(position.entryPrice || 0)) * Number(position.quantity || 0) : null;

    // Today's automated trades on the instrument being shown.
    const symbolTrades = trades.filter((t) => sameSymbol(t.symbol, symbol));
    const markers = symbolTrades.map((t) => {
        const isEntry = t.side === 'BUY' && t.reason === 'ENTRY';
        return {
            time: bucketTime(t.time, candleInterval),
            position: isEntry ? 'belowBar' : 'aboveBar',
            color: isEntry ? '#10b981' : '#f43f5e',
            shape: isEntry ? 'arrowUp' : 'arrowDown',
            text: isEntry
                ? `IN ${Number(t.price || 0).toFixed(2)}`
                : `OUT ${Number(t.price || 0).toFixed(2)} (${exitReasonText(t.reason)})`
        };
    });
    const priceLines = position ? riskLevels(position, risk, symbol) : [];

    // Pair entries with their exits for the small trade list under the chart.
    const roundTrips = [];
    for (const t of symbolTrades) {
        if (t.reason === 'ENTRY') {
            roundTrips.push({ entry: t, exit: null });
        } else {
            const open = [...roundTrips].reverse().find((r) => !r.exit);
            if (open) open.exit = t;
            else roundTrips.push({ entry: null, exit: t });
        }
    }

    return (
        <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/50 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                    <span className="mr-1 text-xs font-bold text-slate-300">Automated Chart</span>
                    {instruments.map((item) => (
                        <button
                            key={item.key}
                            type="button"
                            onClick={() => setSelectedKey(item.key)}
                            className={`rounded px-2 py-1 text-[11px] font-semibold ${
                                item.key === active?.key ? 'bg-cyan-500 text-slate-950' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                            }`}
                        >
                            {item.label}
                            {item.position && <span className="ml-1 inline-block h-1.5 w-1.5 rounded-full bg-emerald-400 align-middle" title="Position open" />}
                        </button>
                    ))}
                </div>
                <div className="flex flex-wrap items-center gap-3 text-[11px]">
                    {ltp > 0 && <span className="text-slate-400">LTP <strong className="text-slate-100">₹{ltp.toFixed(2)}</strong></span>}
                    {position ? (
                        <>
                            <span className="text-slate-400">
                                Holding <strong className="text-slate-100">{position.quantity}</strong> @ ₹{Number(position.entryPrice || 0).toFixed(2)}
                            </span>
                            {pnl !== null && (
                                <span className={`font-bold ${pnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                                    P&amp;L {pnl >= 0 ? '+' : ''}₹{pnl.toFixed(2)}
                                </span>
                            )}
                        </>
                    ) : (
                        <span className="text-slate-500">No open automated position</span>
                    )}
                </div>
            </div>
            <CandleChart
                candles={candles}
                liveCandle={liveCandle}
                interval={candleInterval}
                onIntervalChange={setCandleInterval}
                feedState={feedState}
                symbol={symbol}
                notice={notice}
                markers={markers}
                priceLines={priceLines}
                chartTypeOverride={chartType}
            />
            <div className="flex flex-wrap items-center gap-3 text-[10px] text-slate-500">
                <span><span className="font-bold text-emerald-400">▲ IN</span> = automated entry</span>
                <span><span className="font-bold text-rose-400">▼ OUT</span> = exit (reason in brackets)</span>
                <span>Dashed lines (open trade): <span className="text-emerald-400">Entry</span> · <span className="text-rose-400">SL</span> · <span className="text-cyan-300">CTC activates</span> · <span className="text-amber-300">CTC stop</span> · <span className="text-violet-300">Profit lock</span></span>
            </div>
            {roundTrips.length > 0 && (
                <div className="overflow-x-auto">
                    <table className="w-full text-[11px]">
                        <thead>
                            <tr className="text-left text-slate-500">
                                <th className="py-1 pr-2 font-semibold">#</th>
                                <th className="py-1 pr-2 font-semibold">In</th>
                                <th className="py-1 pr-2 font-semibold">Out</th>
                                <th className="py-1 pr-2 font-semibold">Reason</th>
                                <th className="py-1 text-right font-semibold">P&amp;L</th>
                            </tr>
                        </thead>
                        <tbody>
                            {roundTrips.map((trip, idx) => {
                                const qty = Number(trip.entry?.quantity || trip.exit?.quantity || 0);
                                const tripPnl = trip.entry && trip.exit
                                    ? (Number(trip.exit.price) - Number(trip.entry.price)) * qty
                                    : trip.entry && position && ltp > 0
                                        ? (ltp - Number(trip.entry.price)) * qty
                                        : null;
                                return (
                                    <tr key={`${trip.entry?.time || ''}-${trip.exit?.time || ''}-${idx}`} className="border-t border-slate-800 text-slate-300">
                                        <td className="py-1 pr-2 text-slate-500">{idx + 1}</td>
                                        <td className="py-1 pr-2">
                                            {trip.entry ? `${formatTime(trip.entry.time)} @ ₹${Number(trip.entry.price).toFixed(2)}` : '—'}
                                        </td>
                                        <td className="py-1 pr-2">
                                            {trip.exit ? `${formatTime(trip.exit.time)} @ ₹${Number(trip.exit.price).toFixed(2)}` : <span className="text-emerald-400">open</span>}
                                        </td>
                                        <td className="py-1 pr-2 text-slate-400">{trip.exit ? exitReasonText(trip.exit.reason) : '—'}</td>
                                        <td className={`py-1 text-right font-semibold ${tripPnl == null ? 'text-slate-500' : tripPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                                            {tripPnl == null ? '—' : `${tripPnl >= 0 ? '+' : ''}₹${tripPnl.toFixed(2)}`}
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            )}
            <p className="text-[10px] text-slate-500">Changing the timeframe here only changes the view; it does not change how the rule trades.</p>
        </div>
    );
}
