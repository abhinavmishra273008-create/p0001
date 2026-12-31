import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { CandleChart } from './CandleChart';
import { useLiveCandles } from '../hooks/useLiveCandles';
import { bucketTime } from '../lib/indicators';
import { useKeep, useRestored } from '../lib/keptState';
import { sameSymbol } from '../lib/symbols';
import { riskPriceLines } from '../lib/tradeMarks';
import { LtpNote } from './LtpNote';

const EXIT_REASON_TEXT = {
    SL_HIT: 'SL',
    CTC_EXIT: 'CTC',
    CTC_COST_EXIT: 'CTC',
    PROFIT_LOCK_EXIT: 'Profit lock',
    UNIVERSAL_EXIT: 'Universal exit',
    STOP_ALL_EXIT: 'STOP ALL',
    UNIVERSAL_MAX_LOSS: 'Max loss',
    UNIVERSAL_MAX_PROFIT: 'Max profit',
    MAX_LOSS: 'Max loss',
    MAX_PROFIT: 'Max profit',
    MANUAL_RISK_EXIT: 'Manual exit',
    SQUARE_OFF: 'Square-off',
    SQUARE_OFF_TIME: 'Square-off',
    ALGO_EXIT_TRIGGER: 'Red candle exit',
    SPOT_FLIP_TO_PE: 'Spot red → PE',
    SPOT_FLIP_TO_CE: 'Spot green → CE',
    POSITION_CLOSED: 'Closed'
};

export const exitReasonText = (reason) => {
    const key = String(reason || '').toUpperCase();
    if (EXIT_REASON_TEXT[key]) return EXIT_REASON_TEXT[key];
    if (key.includes('SQUARE')) return 'Square-off';
    if (key.includes('SL')) return 'SL';
    if (key.includes('CTC')) return 'CTC';
    if (key.includes('PROFIT_LOCK')) return 'Profit lock';
    if (key.includes('CANDLE') || key.includes('RED') || key.includes('ALGO_EXIT')) return 'Candle exit';
    if (key.includes('INDICATOR')) return 'Indicator exit';
    return key ? key.replace(/_/g, ' ').toLowerCase() : 'Exit';
};

/**
 * Price lines for the exact strike graph:
 * - Open position: entry line + active SL / CTC / Profit Lock lines (shared with the terminal chart).
 * - Closed trade (most recent round-trip today): INITIAL (Entry) green line + FINAL (Exit) amber line.
 */
function buildPriceLines(position, lastTrip, risk, symbol) {
    if (position) return riskPriceLines(risk, symbol, position);

    // Completed trade: keep INITIAL and FINAL levels marked on the graph
    if (lastTrip?.entry || lastTrip?.exit) {
        const lines = [];
        const initialPrice = Number(lastTrip.entry?.price || 0);
        const finalPrice = Number(lastTrip.exit?.price || 0);
        if (initialPrice > 0) {
            lines.push({
                price: Number(initialPrice.toFixed(2)),
                color: '#10b981',
                lineWidth: 2,
                lineStyle: 'solid',
                title: `INITIAL ₹${initialPrice.toFixed(2)}`
            });
        }
        if (finalPrice > 0) {
            lines.push({
                price: Number(finalPrice.toFixed(2)),
                color: '#f59e0b',
                lineWidth: 2,
                lineStyle: 'dashed',
                title: `FINAL ₹${finalPrice.toFixed(2)} (${exitReasonText(lastTrip.exit?.reason)})`
            });
        }
        return lines;
    }

    return [];
}

const formatTime = (ms) => new Date(ms).toLocaleTimeString('en-IN', { hour12: false, timeZone: 'Asia/Kolkata' });

const ltpOf = (entry) => {
    const ltp = Number(entry?.tick?.ltp ?? entry?.ltp);
    return Number.isFinite(ltp) && ltp > 0 ? ltp : 0;
};

function tradeBarTimestamp(trade, candleInterval) {
    if (Number.isFinite(Number(trade?.candleTime)) && Number(trade.candleTime) > 0) {
        return bucketTime(Number(trade.candleTime) * 1000, candleInterval);
    }
    return bucketTime(Number(trade?.time) || Date.now(), candleInterval);
}

/** Buys and sells of the trade list, one row per trade. A trade that was sold in parts gets one exit at the average price. */
function pairRoundTrips(symbolTrades) {
    const trips = [];
    for (const t of symbolTrades) {
        if (!t.exitReason) {
            trips.push({ entry: t, exit: null });
            continue;
        }
        const trip = trips.find((r) => r.entry?.tradeId && r.entry.tradeId === t.tradeId);
        if (!trip) trips.push({ entry: null, exit: t });
        else trip.exit = trip.exit ? joinExits(trip.exit, t) : t;
    }
    return trips;
}

/** What a sale earned after charges, or null when its price is not known. */
const netPnlOf = (exit) => (Number.isFinite(exit?.netPnl ?? NaN) ? exit.netPnl : null);

function joinExits(a, b) {
    const quantity = a.quantity + b.quantity;
    const price = a.price > 0 && b.price > 0 ? ((a.price * a.quantity) + (b.price * b.quantity)) / quantity : null;
    const sum = (key) => (a[key] == null || b[key] == null ? null : a[key] + b[key]);
    return { ...b, quantity, filledAtLtp: Boolean(a.filledAtLtp || b.filledAtLtp), price, fillPrice: price ?? 'UNKNOWN', pnl: sum('pnl'), grossPnl: sum('grossPnl'), charges: sum('charges'), netPnl: sum('netPnl') };
}

const SingleStrikeChartPane = memo(function SingleStrikeChartPane({
    instrument,
    candleInterval,
    onIntervalChange,
    chartType,
    indicatorOverride,
    trades,
    risk,
    schedule,
    feedState,
    symbolTick,
    subscribeChart,
    unsubscribeChart,
    addCandleListener
}) {
    const symbol = instrument?.symbol || '';
    const { candles, liveCandle, notice } = useLiveCandles({
        symbol,
        interval: candleInterval,
        exchange: instrument?.exchange,
        token: instrument?.token,
        tick: symbolTick,
        fallbackLtp: ltpOf(symbolTick),
        subscribeChart,
        unsubscribeChart,
        addCandleListener
    });

    const position = instrument?.position || null;
    const ltp = ltpOf(symbolTick) || Number(liveCandle?.close || candles[candles.length - 1]?.close || 0);
    const pnl = position && ltp > 0 ? (ltp - Number(position.entryPrice || 0)) * Number(position.quantity || 0) : null;

    const symbolTrades = useMemo(
        () => trades.filter((t) => sameSymbol(t.symbol, symbol)),
        [trades, symbol]
    );
    const roundTrips = useMemo(() => pairRoundTrips(symbolTrades), [symbolTrades]);
    const latestTrip = roundTrips.length > 0 ? roundTrips[roundTrips.length - 1] : null;

    // Arrows only (no text): green up arrow at the entry bar, red down arrow at the exit bar.
    const markers = useMemo(() => {
        const out = [];
        roundTrips.forEach((trip) => {
            if (trip.entry) {
                out.push({ time: tradeBarTimestamp(trip.entry, candleInterval), position: 'belowBar', color: '#10b981', shape: 'arrowUp' });
            }
            if (trip.exit) {
                out.push({ time: tradeBarTimestamp(trip.exit, candleInterval), position: 'aboveBar', color: '#f43f5e', shape: 'arrowDown' });
            }
        });

        // If position is open without a tradeLog entry (e.g. restored open position), mark the entry bar
        if (out.length === 0 && position && Number(position.entryPrice) > 0) {
            out.push({ time: bucketTime(position.enteredAt || Date.now(), candleInterval), position: 'belowBar', color: '#10b981', shape: 'arrowUp' });
        }
        return out;
    }, [roundTrips, position, candleInterval]);

    const priceLines = useMemo(
        () => buildPriceLines(position, latestTrip, risk, symbol),
        [position, latestTrip, risk, symbol]
    );

    const optType = instrument?.optionType;
    const badgeStyle = optType === 'CE'
        ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
        : optType === 'PE'
            ? 'border-rose-500/40 bg-rose-500/15 text-rose-300'
            : 'border-cyan-500/40 bg-cyan-500/15 text-cyan-300';
    const badgeLabel = optType === 'CE'
        ? 'CALL (CE)'
        : optType === 'PE'
            ? 'PUT (PE)'
            : instrument?.key === 'SPOT'
                ? 'UNDERLYING SPOT'
                : 'DIRECT SYMBOL';

    // Determine active/latest Initial & Final summary values for this exact strike
    const summaryInitialPrice = position
        ? Number(position.entryPrice || latestTrip?.entry?.price || 0)
        : Number(latestTrip?.entry?.price || 0);
    const summaryInitialTime = latestTrip?.entry?.time
        ? formatTime(latestTrip.entry.time)
        : (position?.enteredAt ? formatTime(position.enteredAt) : null);
    const summaryFinalPrice = !position && latestTrip?.exit ? Number(latestTrip.exit.price || 0) : 0;
    const summaryFinalTime = !position && latestTrip?.exit?.time ? formatTime(latestTrip.exit.time) : null;
    const summaryFinalReason = !position && latestTrip?.exit ? exitReasonText(latestTrip.exit.reason) : null;
    const summaryQty = Number(position?.quantity || latestTrip?.entry?.quantity || latestTrip?.exit?.quantity || 0);
    const summaryRefEndPrice = position ? ltp : summaryFinalPrice;
    const summaryMovePts = summaryInitialPrice > 0 && summaryRefEndPrice > 0
        ? summaryRefEndPrice - summaryInitialPrice
        : null;
    // After charges once the trade is closed; an open one has only its price move.
    const summaryNetPnl = !position && latestTrip?.exit
        ? netPnlOf(latestTrip.exit)
        : (summaryMovePts != null && summaryQty > 0 ? summaryMovePts * summaryQty : pnl);

    return (
        <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/70 p-3">
            {/* Exact Strike / Contract Header */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-2">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className={`rounded border px-2 py-0.5 text-[10px] font-extrabold ${badgeStyle}`}>
                        {badgeLabel}
                    </span>
                    <strong className="text-sm font-bold text-slate-100">{symbol}</strong>
                    {Number(instrument?.strike) > 0 && (
                        <span className="rounded bg-slate-900 border border-slate-700 px-2 py-0.5 text-[11px] font-bold text-amber-300">
                            Strike ₹{Number(instrument.strike).toLocaleString('en-IN')} {optType || ''}
                        </span>
                    )}
                    {instrument?.expiry && (
                        <span className="text-[11px] text-slate-400">Exp {instrument.expiry}</span>
                    )}
                    {instrument?.moneyness && (
                        <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-semibold text-cyan-300">
                            {instrument.moneyness}
                        </span>
                    )}
                    {instrument?.delta !== undefined && instrument?.delta !== null && (
                        <span className="text-[11px] text-slate-400">Δ {instrument.delta}</span>
                    )}
                    {instrument?.reference && (
                        <span
                            className="rounded border border-slate-600 bg-slate-800 px-1.5 py-0.5 text-[10px] font-semibold text-slate-300"
                            title="Same target delta on the other side. Shown for reference; this rule does not trade it."
                        >
                            Reference only
                        </span>
                    )}
                    {Number(instrument?.lotSize) > 1 && (
                        <span className="text-[11px] text-slate-500">Lot {instrument.lotSize}</span>
                    )}
                </div>

                <div className="flex flex-wrap items-center gap-3 text-[11px]">
                    {ltp > 0 && (
                        <span className="text-slate-400">
                            Live LTP <strong className="text-slate-100 font-mono">₹{ltp.toFixed(2)}</strong>
                        </span>
                    )}
                    {position ? (
                        <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-semibold text-emerald-300">
                            OPEN · Qty {position.quantity}
                        </span>
                    ) : latestTrip?.exit ? (
                        <span className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 font-semibold text-amber-300">
                            COMPLETED ({roundTrips.length})
                        </span>
                    ) : (
                        <span className="text-slate-500">Waiting for Initial Entry</span>
                    )}
                </div>
            </div>

            {/* Prominent INITIAL -> FINAL Automation Summary Strip */}
            <div className="grid gap-2 sm:grid-cols-3 rounded-lg border border-slate-800 bg-slate-900/60 p-2 text-[11px]">
                <div className="flex flex-col">
                    <span className="text-[10px] font-bold uppercase tracking-wide text-emerald-400">
                        ▲ Initial (Automation Entry)
                    </span>
                    {summaryInitialPrice > 0 ? (
                        <span className="mt-0.5 font-mono font-bold text-slate-100">
                            ₹{summaryInitialPrice.toFixed(2)}
                            {summaryInitialTime ? <span className="ml-1.5 font-sans font-normal text-slate-400">at {summaryInitialTime}</span> : null}
                        </span>
                    ) : (
                        <span className="mt-0.5 text-slate-400">
                            Not entered yet{schedule?.startTime ? ` (Start ${schedule.startTime} IST)` : ''}
                        </span>
                    )}
                </div>

                <div className="flex flex-col">
                    <span className="text-[10px] font-bold uppercase tracking-wide text-amber-400">
                        ▼ Final (Automation Exit)
                    </span>
                    {position ? (
                        <span className="mt-0.5 text-emerald-300 font-semibold">
                            Trade Open{ltp > 0 ? ` (Live ₹${ltp.toFixed(2)})` : ''}
                            {schedule?.squareOffTime ? <span className="ml-1 text-slate-400 font-normal">· Auto-close ≤ {schedule.squareOffTime}</span> : null}
                        </span>
                    ) : summaryFinalPrice > 0 ? (
                        <span className="mt-0.5 font-mono font-bold text-slate-100">
                            ₹{summaryFinalPrice.toFixed(2)}
                            {summaryFinalTime ? <span className="ml-1.5 font-sans font-normal text-slate-400">at {summaryFinalTime}</span> : null}
                            {summaryFinalReason ? <span className="ml-1.5 rounded bg-rose-500/20 px-1.5 py-0.5 font-sans text-[10px] text-rose-300">{summaryFinalReason}</span> : null}
                        </span>
                    ) : (
                        <span className="mt-0.5 text-slate-400">
                            Pending{schedule?.squareOffTime ? ` (Final Square-Off ${schedule.squareOffTime} IST)` : ''}
                        </span>
                    )}
                </div>

                <div className="flex flex-col sm:items-end">
                    <span className="text-[10px] font-bold uppercase tracking-wide text-slate-400">
                        Initial → Final Result
                    </span>
                    {summaryMovePts != null ? (
                        <span className={`mt-0.5 font-mono font-bold ${summaryMovePts >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                            {summaryMovePts >= 0 ? '+' : ''}{summaryMovePts.toFixed(2)} pts
                            {summaryNetPnl != null ? ` (${summaryNetPnl >= 0 ? '+' : ''}₹${summaryNetPnl.toFixed(2)})` : ''}
                        </span>
                    ) : (
                        <span className="mt-0.5 text-slate-500">—</span>
                    )}
                </div>
            </div>

            <CandleChart
                candles={candles}
                liveCandle={liveCandle}
                interval={candleInterval}
                onIntervalChange={onIntervalChange}
                feedState={feedState}
                symbol={symbol}
                notice={notice}
                markers={markers}
                priceLines={priceLines}
                chartTypeOverride={chartType}
                indicatorOverride={indicatorOverride}
            />

            {/* Round-trip Initial -> Final History Table */}
            {roundTrips.length > 0 && (
                <div className="overflow-x-auto pt-1">
                    <table className="w-full text-[11px]">
                        <thead>
                            <tr className="text-left text-slate-500">
                                <th className="py-1 pr-2 font-semibold">#</th>
                                <th className="py-1 pr-2 font-semibold text-emerald-400">Initial (Entry)</th>
                                <th className="py-1 pr-2 font-semibold text-amber-400">Final (Exit)</th>
                                <th className="py-1 pr-2 font-semibold">Move (Pts)</th>
                                <th className="py-1 pr-2 font-semibold">Exit Reason</th>
                                <th className="py-1 text-right font-semibold">Net P&amp;L</th>
                            </tr>
                        </thead>
                        <tbody>
                            {roundTrips.map((trip, idx) => {
                                const qty = Number(trip.entry?.quantity || trip.exit?.quantity || 0);
                                const entryPx = trip.entry ? Number(trip.entry.price) : null;
                                const exitPx = trip.exit ? (Number(trip.exit.price) || null) : (position && ltp > 0 ? ltp : null);
                                const movePts = entryPx != null && exitPx != null ? exitPx - entryPx : null;
                                const tripPnl = trip.exit ? netPnlOf(trip.exit) : (movePts != null && qty > 0 ? movePts * qty : null);
                                return (
                                    <tr key={`${trip.entry?.time || ''}-${trip.exit?.time || ''}-${idx}`} className="border-t border-slate-800 text-slate-300">
                                        <td className="py-1 pr-2 text-slate-500">{idx + 1}</td>
                                        <td className="py-1 pr-2 font-mono">
                                            {trip.entry ? `${formatTime(trip.entry.time)} @ ₹${Number(trip.entry.price).toFixed(2)}` : '—'}
                                            <LtpNote show={trip.entry?.filledAtLtp} />
                                        </td>
                                        <td className="py-1 pr-2 font-mono">
                                            {trip.exit
                                                ? `${formatTime(trip.exit.time)} ${exitPx ? `@ ₹${exitPx.toFixed(2)}` : '(price not known)'}`
                                                : <span className="font-sans font-semibold text-emerald-400">OPEN{ltp > 0 ? ` (₹${ltp.toFixed(2)})` : ''}</span>}
                                            <LtpNote show={trip.exit?.filledAtLtp} />
                                        </td>
                                        <td className={`py-1 pr-2 font-mono font-semibold ${movePts == null ? 'text-slate-500' : movePts >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                                            {movePts == null ? '—' : `${movePts >= 0 ? '+' : ''}${movePts.toFixed(2)}`}
                                        </td>
                                        <td className="py-1 pr-2 text-slate-400">{trip.exit ? exitReasonText(trip.exit.reason) : 'Active'}</td>
                                        <td className={`py-1 text-right font-mono font-semibold ${tripPnl == null ? 'text-slate-500' : tripPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                                            {tripPnl == null ? '—' : `${tripPnl >= 0 ? '+' : ''}₹${tripPnl.toFixed(2)}`}
                                            {tripPnl != null && !trip.exit && <span className="block font-sans text-[10px] font-normal text-slate-500">before charges</span>}
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            )}
        </div>
    );
});

/**
 * Live chart of the exact option strike(s) (Call CE, Put PE, or Both CE+PE side-by-side)
 * or direct stock/IPO chosen in Automation, with INITIAL (entry) and FINAL (exit) marked
 * directly on the candles, price scale, and round-trip log.
 */
export function AutomationChart({
    instruments = [],
    defaultInterval = 'ONE_MINUTE',
    chartType = null,
    indicatorOverride = null,
    trades = [],
    risk = null,
    schedule = null,
    resolving = false,
    feedState = null,
    ticks = {},
    subscribeChart,
    unsubscribeChart,
    addCandleListener
}) {
    const hasBothOptionLegs = useMemo(
        () => instruments.some((i) => i.key === 'CE') && instruments.some((i) => i.key === 'PE'),
        [instruments]
    );

    // The view of before a refresh, until its contracts are there again.
    const before = useRestored('automationChart');
    const wantedKeyRef = useRef(before?.key || null);
    const [selectedKey, setSelectedKey] = useState(() => (
        hasBothOptionLegs ? 'BOTH_SPLIT' : (instruments[0]?.key || '')
    ));
    const [candleInterval, setCandleInterval] = useState(before?.interval || defaultInterval);
    const prevDualRef = useRef(hasBothOptionLegs);
    const prevDefaultRef = useRef(defaultInterval);
    useKeep('automationChart', { key: wantedKeyRef.current || selectedKey, interval: candleInterval });
    const chooseKey = (key) => {
        wantedKeyRef.current = null;
        setSelectedKey(key);
    };

    const keysSignature = instruments.map((item) => `${item.key}:${item.symbol}`).join('|');
    useEffect(() => {
        const wanted = wantedKeyRef.current;
        if (wanted && (wanted === 'BOTH_SPLIT' ? hasBothOptionLegs : instruments.some((item) => item.key === wanted))) {
            chooseKey(wanted);
        } else if (hasBothOptionLegs && !prevDualRef.current) {
            setSelectedKey('BOTH_SPLIT');
        } else if (!hasBothOptionLegs && selectedKey === 'BOTH_SPLIT') {
            setSelectedKey(instruments[0]?.key || '');
        } else if (selectedKey !== 'BOTH_SPLIT' && !instruments.some((item) => item.key === selectedKey)) {
            setSelectedKey(hasBothOptionLegs ? 'BOTH_SPLIT' : (instruments[0]?.key || ''));
        }
        prevDualRef.current = hasBothOptionLegs;
    }, [keysSignature, hasBothOptionLegs]); // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => {
        if (prevDefaultRef.current === defaultInterval) return;
        prevDefaultRef.current = defaultInterval;
        setCandleInterval(defaultInterval);
    }, [defaultInterval]);

    if (instruments.length === 0) {
        return (
            <div className="rounded-lg border border-slate-800 bg-slate-950/50 px-3 py-6 text-center text-xs text-slate-400">
                {resolving
                    ? 'Resolving exact option strike contract for live automation graph…'
                    : 'Select a symbol or an option strike (Call / Put / Both) below to view its exact live graph with Initial & Final markings.'}
            </div>
        );
    }

    const visibleInstruments = selectedKey === 'BOTH_SPLIT' && hasBothOptionLegs
        ? ['CE', 'PE'].map((key) => instruments.find((item) => item.key === key))
        : [instruments.find((item) => item.key === selectedKey) || instruments[0]].filter(Boolean);

    return (
        <div className="space-y-2.5 rounded-lg border border-cyan-500/25 bg-slate-950/50 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                    <span className="mr-1 text-xs font-bold text-cyan-300">
                        Exact Chosen Strike / Instrument Graph
                    </span>
                    {hasBothOptionLegs && (
                        <button
                            type="button"
                            onClick={() => chooseKey('BOTH_SPLIT')}
                            className={`rounded px-2.5 py-1 text-[11px] font-bold ${
                                selectedKey === 'BOTH_SPLIT'
                                    ? 'bg-cyan-500 text-slate-950'
                                    : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                            }`}
                        >
                            {instruments.some((item) => item.reference)
                                ? 'CE + PE side by side (same Δ)'
                                : 'Both Call + Put (CE & PE)'}
                        </button>
                    )}
                    {instruments.map((item) => (
                        <button
                            key={item.key}
                            type="button"
                            onClick={() => chooseKey(item.key)}
                            className={`rounded px-2.5 py-1 text-[11px] font-semibold ${
                                item.key === selectedKey
                                    ? 'bg-cyan-500 text-slate-950'
                                    : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                            }`}
                        >
                            {item.label}
                            {item.position && (
                                <span
                                    className="ml-1.5 inline-block h-1.5 w-1.5 rounded-full bg-emerald-400 align-middle"
                                    title="Position open"
                                />
                            )}
                        </button>
                    ))}
                </div>
                {resolving && (
                    <span className="text-[11px] font-semibold text-cyan-300">Updating chosen strike…</span>
                )}
            </div>

            <div className={visibleInstruments.length > 1 ? 'grid gap-3 xl:grid-cols-2' : ''}>
                {visibleInstruments.map((inst) => (
                    <SingleStrikeChartPane
                        key={`${inst.key}:${inst.symbol}`}
                        instrument={inst}
                        candleInterval={candleInterval}
                        onIntervalChange={setCandleInterval}
                        chartType={chartType}
                        indicatorOverride={indicatorOverride}
                        trades={trades}
                        risk={risk}
                        schedule={schedule}
                        feedState={feedState}
                        symbolTick={ticks?.[inst.symbol] ?? null}
                        subscribeChart={subscribeChart}
                        unsubscribeChart={unsubscribeChart}
                        addCandleListener={addCandleListener}
                    />
                ))}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-400">
                <div className="flex flex-wrap items-center gap-3">
                    <span><span className="font-bold text-emerald-400">▲ INITIAL</span> = exact automated entry candle &amp; price line</span>
                    <span><span className="font-bold text-rose-400">▼ FINAL</span> = exact automated exit candle &amp; price line (with exit reason)</span>
                    <span>Risk lines (while open): <span className="text-rose-400">SL</span> · <span className="text-cyan-300">CTC activates</span> · <span className="text-amber-300">CTC stop</span> · <span className="text-violet-300">Profit lock</span></span>
                </div>
                <span className="text-slate-500">Timeframe tabs change only this chart. The rule runs on the timeframe chosen in its settings.</span>
            </div>
        </div>
    );
}
