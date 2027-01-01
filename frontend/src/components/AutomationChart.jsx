import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { CandleChart } from './CandleChart';
import { useLiveCandles } from '../hooks/useLiveCandles';
import { bucketTime } from '../lib/indicators';
import { useKeep, useRestored } from '../lib/keptState';
import { sameSymbol } from '../lib/symbols';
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
    ALGO_EXIT_TRIGGER: 'Exit rule',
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
        waitForPast: true,
        subscribeChart,
        unsubscribeChart,
        addCandleListener
    });

    const position = instrument?.position || null;
    const ltp = ltpOf(symbolTick) || Number(liveCandle?.close || candles[candles.length - 1]?.close || 0);

    const symbolTrades = useMemo(
        () => trades.filter((t) => sameSymbol(t.symbol, symbol)),
        [trades, symbol]
    );
    const roundTrips = useMemo(() => pairRoundTrips(symbolTrades), [symbolTrades]);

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
                    ) : roundTrips.length > 0 ? (
                        <span className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 font-semibold text-amber-300">
                            COMPLETED ({roundTrips.length})
                        </span>
                    ) : (
                        <span className="text-slate-500">No trade yet</span>
                    )}
                </div>
            </div>

            <CandleChart
                keepBarsOnResize
                candles={candles}
                liveCandle={liveCandle}
                interval={candleInterval}
                onIntervalChange={onIntervalChange}
                feedState={feedState}
                symbol={symbol}
                notice={notice}
                markers={markers}
                chartTypeOverride={chartType}
                indicatorOverride={indicatorOverride}
            />
        </div>
    );
});

/** Every buy and sell of Algo 1 today, on whatever contract, the newest first. */
export function TradeHistory({ trades = [], activeEntries = {}, ticks = {} }) {
    const trips = useMemo(() => {
        const logged = new Set(trades.map((t) => t.tradeId));
        // A trade of an earlier day that is still open is not in the list of today.
        const older = Object.values(activeEntries)
            .filter((entry) => entry?.symbol && !logged.has(entry.tradeId))
            .map((entry) => ({ ...entry, price: entry.entryPrice, time: entry.enteredAt }));
        return pairRoundTrips([...older, ...trades]);
    }, [trades, activeEntries]);

    return (
        <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/60 p-3">
            <h3 className="text-xs font-bold text-slate-200">Trade History — today ({trips.length})</h3>
            {trips.length === 0 ? (
                <p className="text-[11px] text-slate-500">No trade yet.</p>
            ) : (
                <div className="max-h-72 overflow-auto">
                    <table className="w-full text-[11px]">
                        <thead>
                            <tr className="text-left text-slate-500">
                                <th className="py-1 pr-2 font-semibold">#</th>
                                <th className="py-1 pr-2 font-semibold">Contract</th>
                                <th className="py-1 pr-2 font-semibold">Qty</th>
                                <th className="py-1 pr-2 font-semibold text-emerald-400">▲ Entry</th>
                                <th className="py-1 pr-2 font-semibold text-rose-400">▼ Exit</th>
                                <th className="py-1 pr-2 font-semibold">Exit Reason</th>
                                <th className="py-1 text-right font-semibold">Net P&amp;L</th>
                            </tr>
                        </thead>
                        <tbody>
                            {trips.map(({ entry, exit }, idx) => {
                                const { symbol } = entry || exit;
                                const quantity = Number(entry?.quantity || exit?.quantity || 0);
                                const ltp = exit ? 0 : ltpOf(ticks?.[symbol]);
                                const open = ltp > 0 && entry?.price > 0 ? (ltp - entry.price) * quantity : null;
                                const pnl = exit ? netPnlOf(exit) : open;
                                return (
                                    <tr key={`${entry?.tradeId || exit?.tradeId || ''}-${idx}`} className="border-t border-slate-800 text-slate-300">
                                        <td className="py-1 pr-2 text-slate-500">{idx + 1}</td>
                                        <td className="py-1 pr-2 font-semibold">{symbol}</td>
                                        <td className="py-1 pr-2 font-mono">{quantity}</td>
                                        <td className="py-1 pr-2 font-mono">{entry ? <Fill fill={entry} /> : '—'}</td>
                                        <td className="py-1 pr-2 font-mono">
                                            {exit ? <Fill fill={exit} /> : <span className="font-sans font-semibold text-emerald-400">OPEN</span>}
                                        </td>
                                        <td className="py-1 pr-2 text-slate-400">{exit ? exitReasonText(exit.reason) : '—'}</td>
                                        <td className={`py-1 text-right font-mono font-semibold ${pnl == null ? 'text-slate-500' : pnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                                            {pnl == null ? '—' : `${pnl >= 0 ? '+' : ''}₹${pnl.toFixed(2)}`}
                                            {pnl != null && !exit && <span className="block font-sans text-[10px] font-normal text-slate-500">before charges</span>}
                                        </td>
                                    </tr>
                                );
                            }).reverse()}
                        </tbody>
                    </table>
                </div>
            )}
        </div>
    );
}

function Fill({ fill }) {
    const price = Number(fill.price);
    return (
        <>
            {formatTime(fill.time)} {price > 0 ? `@ ₹${price.toFixed(2)}` : '(price not known)'}
            <LtpNote show={fill.filledAtLtp} />
        </>
    );
}

/**
 * Live chart of the exact option strike(s) (Call CE, Put PE, or Both CE+PE side-by-side)
 * or direct stock/IPO chosen in Automation, with a green arrow at
 * every entry and a red one at every exit.
 */
export function AutomationChart({
    instruments = [],
    defaultInterval = 'ONE_MINUTE',
    chartType = null,
    indicatorOverride = null,
    trades = [],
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
                    : 'Select a symbol or an option strike (Call / Put / Both) below to view its exact live graph.'}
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
                {visibleInstruments.map((inst, index) => (
                    <SingleStrikeChartPane
                        key={index} // the next contract or graph is drawn in the same chart, so nothing is taken down and built again
                        instrument={inst}
                        candleInterval={candleInterval}
                        onIntervalChange={setCandleInterval}
                        chartType={chartType}
                        indicatorOverride={indicatorOverride}
                        trades={trades}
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
                    <span><span className="font-bold text-emerald-400">▲</span> entry</span>
                    <span><span className="font-bold text-rose-400">▼</span> exit</span>
                </div>
                <span className="text-slate-500">Timeframe tabs change only this chart. The rule runs on the timeframe chosen in its settings.</span>
            </div>
        </div>
    );
}
