import { createChart, LineStyle } from 'lightweight-charts';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
    atr,
    bollinger,
    ema,
    hasVolume,
    heikinAshi,
    ichimoku,
    INTERVAL_SECONDS,
    lastValue,
    macd,
    mergeLiveCandle,
    obv,
    rsi,
    sma,
    stochastic,
    supertrend,
    volumeBars,
    vwap
} from '../lib/indicators';

const INTERVALS = [
    { label: '1m', value: 'ONE_MINUTE' },
    { label: '5m', value: 'FIVE_MINUTE' },
    { label: '15m', value: 'FIFTEEN_MINUTE' },
    { label: '1h', value: 'ONE_HOUR' },
    { label: '1D', value: 'ONE_DAY' }
];

const CHART_TYPES = [
    { id: 'candle', label: 'Candle' },
    { id: 'bar', label: 'OHLC' },
    { id: 'heikin', label: 'Heikin' },
    { id: 'line', label: 'Line' },
    { id: 'area', label: 'Area' },
    { id: 'baseline', label: 'Baseline' }
];

const INDICATORS = [
    { id: 'volume', label: 'Volume' },
    { id: 'sma', label: 'SMA' },
    { id: 'ema', label: 'EMA' },
    { id: 'bb', label: 'Bollinger' },
    { id: 'vwap', label: 'VWAP' },
    { id: 'supertrend', label: 'Supertrend' },
    { id: 'ichimoku', label: 'Ichimoku' },
    { id: 'rsi', label: 'RSI' },
    { id: 'macd', label: 'MACD' },
    { id: 'stoch', label: 'Stochastic' },
    { id: 'atr', label: 'ATR' },
    { id: 'obv', label: 'OBV' }
];

const PREF_KEY = 'angel-chart-studio-v1';

const DEFAULT_ENABLED = {
    volume: true,
    sma: false,
    ema: false,
    bb: false,
    vwap: false,
    supertrend: false,
    ichimoku: false,
    rsi: false,
    macd: false,
    stoch: false,
    atr: false,
    obv: false
};

const DEFAULT_PARAMS = {
    sma: 20,
    ema: 21,
    bbPeriod: 20,
    bbMult: 2,
    rsi: 14,
    macdFast: 12,
    macdSlow: 26,
    macdSignal: 9,
    stochK: 14,
    stochD: 3,
    atr: 14,
    stPeriod: 10,
    stMult: 3
};

function loadPrefs() {
    try {
        const raw = localStorage.getItem(PREF_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        const chartType = CHART_TYPES.some((item) => item.id === parsed.chartType) ? parsed.chartType : 'candle';
        return {
            chartType,
            enabled: { ...DEFAULT_ENABLED, ...(parsed.enabled || {}) },
            params: { ...DEFAULT_PARAMS, ...(parsed.params || {}) }
        };
    } catch {
        return null;
    }
}

export function CandleChart({
    candles = [],
    liveCandle = null,
    interval = 'ONE_MINUTE',
    onIntervalChange,
    feedState = null,
    symbol = '',
    notice = ''
}) {
    const hostRef = useRef(null);
    const chartRef = useRef(null);
    const bagRef = useRef({ price: null, priceKind: null, extras: {} });
    const fitKeyRef = useRef('');
    const syncRef = useRef({ key: '', length: 0, lastTime: 0 });
    const layoutRef = useRef('');

    const saved = useRef(loadPrefs()).current;

    const [chartType, setChartType] = useState(saved?.chartType || 'candle');
    const [enabled, setEnabled] = useState(saved?.enabled || DEFAULT_ENABLED);
    const [params, setParams] = useState(saved?.params || DEFAULT_PARAMS);
    const [chartReady, setChartReady] = useState(0);
    const [hover, setHover] = useState(null);

    const data = useMemo(
        () => mergeLiveCandle(candles, liveCandle, INTERVAL_SECONDS[interval] || 60),
        [candles, liveCandle, interval]
    );
    const volumeAvailable = useMemo(() => hasVolume(data), [data]);

    const studies = useMemo(() => ({
        sma: enabled.sma ? sma(data, params.sma) : [],
        ema: enabled.ema ? ema(data, params.ema) : [],
        bb: enabled.bb ? bollinger(data, params.bbPeriod, params.bbMult) : null,
        vwap: enabled.vwap && volumeAvailable ? vwap(data) : [],
        supertrend: enabled.supertrend ? supertrend(data, params.stPeriod, params.stMult) : null,
        ichimoku: enabled.ichimoku ? ichimoku(data) : null,
        rsi: enabled.rsi ? rsi(data, params.rsi) : [],
        macd: enabled.macd ? macd(data, params.macdFast, params.macdSlow, params.macdSignal) : null,
        stoch: enabled.stoch ? stochastic(data, params.stochK, params.stochD) : null,
        atr: enabled.atr ? atr(data, params.atr) : [],
        obv: enabled.obv ? obv(data) : [],
        volume: enabled.volume ? volumeBars(data) : []
    }), [data, enabled, params, volumeAvailable]);

    useEffect(() => {
        localStorage.setItem(PREF_KEY, JSON.stringify({ chartType, enabled, params }));
    }, [chartType, enabled, params]);

    useEffect(() => {
        if (!hostRef.current) return undefined;

        const chart = createChart(hostRef.current, {
            height: 420,
            layout: {
                textColor: '#cbd5e1',
                background: { color: '#020617' },
                attributionLogo: false
            },
            grid: {
                vertLines: { color: '#1e293b' },
                horzLines: { color: '#1e293b' }
            },
            timeScale: {
                borderColor: '#334155',
                timeVisible: true,
                secondsVisible: false
            },
            rightPriceScale: { borderColor: '#334155' },
            crosshair: {
                vertLine: { color: '#38bdf8', width: 1, style: LineStyle.Dashed },
                horzLine: { color: '#38bdf8', width: 1, style: LineStyle.Dashed }
            },
            localization: {
                timeFormatter: (time) => new Date(time * 1000).toLocaleString('en-IN', {
                    timeZone: 'Asia/Kolkata',
                    hour12: false
                })
            }
        });

        chartRef.current = chart;
        chart.subscribeCrosshairMove((param) => {
            const priceSeries = bagRef.current.price;
            if (!param?.time || !priceSeries) {
                setHover(null);
                return;
            }
            const bar = param.seriesData.get(priceSeries);
            if (!bar) {
                setHover(null);
                return;
            }
            setHover({ time: param.time, bar });
        });

        const resizeObserver = new ResizeObserver((entries) => {
            const width = entries[0]?.contentRect?.width || 0;
            if (width > 0) chart.applyOptions({ width });
        });
        resizeObserver.observe(hostRef.current);
        setChartReady((value) => value + 1);

        return () => {
            resizeObserver.disconnect();
            chart.remove();
            chartRef.current = null;
            bagRef.current = { price: null, priceKind: null, extras: {} };
            fitKeyRef.current = '';
            syncRef.current = { key: '', length: 0, lastTime: 0 };
            layoutRef.current = '';
        };
    }, []);

    useEffect(() => {
        const chart = chartRef.current;
        if (!chart || !chartReady) return;

        const bag = bagRef.current;
        const kind = chartType === 'heikin' || chartType === 'candle' ? 'candle' : chartType;
        const display = chartType === 'heikin' ? heikinAshi(data) : data;
        const pricePoints = kind === 'candle' || kind === 'bar'
            ? display.map((item) => ({
                time: item.time,
                open: item.open,
                high: item.high,
                low: item.low,
                close: item.close
            }))
            : data.map((item) => ({ time: item.time, value: item.close }));

        if (!bag.price || bag.priceKind !== kind) {
            if (bag.price) chart.removeSeries(bag.price);
            bag.price = createPriceSeries(chart, kind, data[0]?.close ?? 0);
            bag.priceKind = kind;
        }
        const structureKey = `${symbol}|${interval}|${chartType}|${data[0]?.time || 0}|${studyKey(enabled, params)}`;
        const lastTime = data[data.length - 1]?.time || 0;
        const canLivePatch = syncRef.current.key === structureKey
            && bag.priceKind === kind
            && data.length > 0
            && syncRef.current.length > 0
            && data.length >= syncRef.current.length
            && data.length - syncRef.current.length <= 1
            && lastTime >= syncRef.current.lastTime;
        if (kind === 'baseline' && data[0] && !canLivePatch) {
            bag.price.applyOptions({ baseValue: { type: 'price', price: data[0].close } });
        }
        safeApplySeries(bag.price, pricePoints, canLivePatch);

        const wanted = new Map();
        if (enabled.sma) wanted.set('sma', lineSpec('#38bdf8', studies.sma));
        if (enabled.ema) wanted.set('ema', lineSpec('#f59e0b', studies.ema));
        if (enabled.bb && studies.bb) {
            wanted.set('bbU', lineSpec('#a78bfa', studies.bb.upper));
            wanted.set('bbM', lineSpec('#c4b5fd', studies.bb.middle, LineStyle.Dashed));
            wanted.set('bbL', lineSpec('#a78bfa', studies.bb.lower));
        }
        if (enabled.vwap) wanted.set('vwap', lineSpec('#e879f9', studies.vwap));
        if (enabled.supertrend && studies.supertrend) {
            wanted.set('stUp', lineSpec('#22c55e', studies.supertrend.up));
            wanted.set('stDn', lineSpec('#f43f5e', studies.supertrend.down));
        }
        if (enabled.ichimoku && studies.ichimoku) {
            wanted.set('tenkan', lineSpec('#fb7185', studies.ichimoku.tenkan, LineStyle.Solid, 1));
            wanted.set('kijun', lineSpec('#38bdf8', studies.ichimoku.kijun, LineStyle.Solid, 1));
            wanted.set('spanA', lineSpec('#34d399', studies.ichimoku.spanA, LineStyle.Solid, 1));
            wanted.set('spanB', lineSpec('#f87171', studies.ichimoku.spanB, LineStyle.Solid, 1));
            wanted.set('chikou', lineSpec('#facc15', studies.ichimoku.chikou, LineStyle.Dashed, 1));
        }

        const panes = [];
        if (enabled.volume) panes.push('volume');
        if (enabled.rsi) panes.push('rsi');
        if (enabled.macd) panes.push('macd');
        if (enabled.stoch) panes.push('stoch');
        if (enabled.atr) panes.push('atr');
        if (enabled.obv) panes.push('obv');

        if (enabled.volume) {
            wanted.set('volume', {
                type: 'hist',
                options: { priceScaleId: 'volume', priceLineVisible: false, lastValueVisible: false },
                data: studies.volume
            });
        }
        if (enabled.rsi) {
            wanted.set('rsi', {
                type: 'line',
                options: { color: '#fbbf24', lineWidth: 2, priceScaleId: 'rsi', priceLineVisible: false },
                data: studies.rsi,
                guides: [30, 70]
            });
        }
        if (enabled.macd && studies.macd) {
            wanted.set('macdHist', { type: 'hist', options: { priceScaleId: 'macd', priceLineVisible: false, lastValueVisible: false }, data: studies.macd.histogram });
            wanted.set('macd', { type: 'line', options: { color: '#22d3ee', lineWidth: 2, priceScaleId: 'macd', priceLineVisible: false, lastValueVisible: false }, data: studies.macd.line });
            wanted.set('macdSig', { type: 'line', options: { color: '#fb7185', lineWidth: 1, priceScaleId: 'macd', priceLineVisible: false, lastValueVisible: false }, data: studies.macd.signal });
        }
        if (enabled.stoch && studies.stoch) {
            wanted.set('stochK', { type: 'line', options: { color: '#67e8f9', lineWidth: 2, priceScaleId: 'stoch', priceLineVisible: false, lastValueVisible: false }, data: studies.stoch.k });
            wanted.set('stochD', { type: 'line', options: { color: '#f9a8d4', lineWidth: 1, priceScaleId: 'stoch', priceLineVisible: false, lastValueVisible: false }, data: studies.stoch.d });
        }
        if (enabled.atr) {
            wanted.set('atr', {
                type: 'line',
                options: { color: '#94a3b8', lineWidth: 2, priceScaleId: 'atr', priceLineVisible: false },
                data: studies.atr
            });
        }
        if (enabled.obv) {
            wanted.set('obv', {
                type: 'line',
                options: { color: '#a3e635', lineWidth: 2, priceScaleId: 'obv', priceLineVisible: false },
                data: studies.obv
            });
        }

        for (const key of Object.keys(bag.extras)) {
            if (!wanted.has(key)) {
                chart.removeSeries(bag.extras[key]);
                delete bag.extras[key];
            }
        }

        for (const [key, spec] of wanted) {
            const created = !bag.extras[key];
            if (created) {
                bag.extras[key] = spec.type === 'hist'
                    ? chart.addHistogramSeries(spec.options)
                    : chart.addLineSeries(spec.options);
                if (spec.guides) {
                    for (const price of spec.guides) {
                        bag.extras[key].createPriceLine({
                            price,
                            color: '#475569',
                            lineWidth: 1,
                            lineStyle: LineStyle.Dotted,
                            axisLabelVisible: false,
                            title: ''
                        });
                    }
                }
            }
            safeApplySeries(bag.extras[key], spec.data, canLivePatch && !created);
        }

        const layoutKey = panes.join('|');
        if (layoutRef.current !== layoutKey) {
            const paneHeight = panes.length > 3 ? 0.11 : 0.14;
            const bottomMargin = Math.min(0.7, panes.length * paneHeight);
            chart.priceScale('right').applyOptions({
                scaleMargins: { top: 0.06, bottom: bottomMargin }
            });
            panes.forEach((id, index) => {
                const bottom = (panes.length - 1 - index) * paneHeight;
                const top = Math.min(0.9, Math.max(0.02, 1 - bottom - paneHeight + 0.02));
                chart.priceScale(id).applyOptions({
                    scaleMargins: {
                        top: top + bottom < 0.98 ? top : 0.02,
                        bottom: Math.min(bottom + 0.01, 0.9)
                    }
                });
            });
            chart.applyOptions({ height: 380 + (panes.length * 78) });
            layoutRef.current = layoutKey;
        }

        syncRef.current = { key: structureKey, length: data.length, lastTime };
        const fitKey = `${symbol}|${interval}|${data[0]?.time || 0}`;
        if (data.length && fitKeyRef.current !== fitKey) {
            chart.timeScale().fitContent();
            fitKeyRef.current = fitKey;
        }
    }, [chartReady, chartType, data, enabled, studies, symbol, interval]);

    const feedStatus = useMemo(() => {
        const state = feedState?.state || 'DISCONNECTED';
        switch (state) {
            case 'LIVE':
                return { text: 'LIVE FEED', bg: 'bg-emerald-500/20 text-emerald-400 border-emerald-500/30' };
            case 'STALE':
                return { text: 'FEED STALE (>10s)', bg: 'bg-amber-500/20 text-amber-300 border-amber-500/30' };
            case 'RECONNECTING':
                return { text: 'RECONNECTING...', bg: 'bg-yellow-500/20 text-yellow-300 border-yellow-500/30' };
            case 'DEGRADED':
                return { text: 'DEGRADED', bg: 'bg-orange-500/20 text-orange-300 border-orange-500/30' };
            case 'CONNECTING':
                return { text: 'CONNECTING...', bg: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/30' };
            default:
                return { text: 'FEED OFFLINE', bg: 'bg-rose-500/20 text-rose-300 border-rose-500/30' };
        }
    }, [feedState?.state]);

    const lastUpdatedText = useMemo(() => {
        if (!feedState?.lastTickTime) return null;
        return new Date(feedState.lastTickTime).toLocaleTimeString('en-IN', { hour12: false });
    }, [feedState?.lastTickTime]);

    const readouts = [
        enabled.sma ? `SMA ${fmt(lastValue(studies.sma))}` : null,
        enabled.ema ? `EMA ${fmt(lastValue(studies.ema))}` : null,
        enabled.bb ? `BB ${fmt(lastValue(studies.bb?.middle))}` : null,
        enabled.vwap ? `VWAP ${volumeAvailable ? fmt(lastValue(studies.vwap)) : 'no vol'}` : null,
        enabled.rsi ? `RSI ${fmt(lastValue(studies.rsi))}` : null,
        enabled.macd ? `MACD ${fmt(lastValue(studies.macd?.line))}` : null,
        enabled.stoch ? `Stoch ${fmt(lastValue(studies.stoch?.k))}` : null,
        enabled.atr ? `ATR ${fmt(lastValue(studies.atr))}` : null,
        enabled.obv ? `OBV ${fmt(lastValue(studies.obv))}` : null,
        enabled.ichimoku ? `Tenkan ${fmt(lastValue(studies.ichimoku?.tenkan))}` : null
    ].filter(Boolean);

    const flatOnly = data.length > 0 && data.every((bar) => bar.high - bar.low < 0.05 && Math.abs(bar.close - bar.open) < 0.05);
    const chartNotice = notice || (flatOnly ? 'Sirf last price hai. Historical OHLC candles abhi chart par nahi aaye.' : '');

    return (
        <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2">
                <div className="flex items-center gap-2">
                    <span className="text-xs font-bold text-slate-300">{symbol || 'Chart'}</span>
                    <span className={`rounded-full border px-2 py-0.5 text-[10px] font-bold ${feedStatus.bg}`}>
                        {feedStatus.text}
                    </span>
                    {lastUpdatedText && <span className="text-[10px] text-slate-500">Last tick: {lastUpdatedText}</span>}
                </div>
                {onIntervalChange && (
                    <div className="flex gap-1">
                        {INTERVALS.map((item) => (
                            <button
                                key={item.value}
                                type="button"
                                onClick={() => onIntervalChange(item.value)}
                                className={`rounded px-2.5 py-0.5 text-[11px] font-bold ${
                                    interval === item.value
                                        ? 'bg-cyan-500 text-slate-950'
                                        : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                                }`}
                            >
                                {item.label}
                            </button>
                        ))}
                    </div>
                )}
            </div>

            <div className="flex flex-wrap items-center gap-1">
                {CHART_TYPES.map((item) => (
                    <button
                        key={item.id}
                        type="button"
                        onClick={() => setChartType(item.id)}
                        className={`rounded px-2 py-0.5 text-[11px] font-semibold ${
                            chartType === item.id
                                ? 'bg-slate-100 text-slate-950'
                                : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                        }`}
                    >
                        {item.label}
                    </button>
                ))}
                <span className="mx-1 text-slate-700">|</span>
                <button
                    type="button"
                    onClick={() => setEnabled(Object.fromEntries(INDICATORS.map((item) => [item.id, true])))}
                    className="rounded bg-slate-800 px-2 py-0.5 text-[11px] text-cyan-300"
                >
                    All
                </button>
                <button
                    type="button"
                    onClick={() => setEnabled(DEFAULT_ENABLED)}
                    className="rounded bg-slate-800 px-2 py-0.5 text-[11px] text-slate-400"
                >
                    Reset
                </button>
            </div>

            <div className="flex flex-wrap gap-1">
                {INDICATORS.map((item) => (
                    <button
                        key={item.id}
                        type="button"
                        onClick={() => setEnabled((current) => ({ ...current, [item.id]: !current[item.id] }))}
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-bold ${
                            enabled[item.id]
                                ? 'border-cyan-500/40 bg-cyan-500/15 text-cyan-200'
                                : 'border-slate-700 bg-slate-900 text-slate-500'
                        }`}
                    >
                        {item.label}
                    </button>
                ))}
            </div>

            <details className="text-[10px] text-slate-400">
                <summary className="cursor-pointer select-none text-slate-500">Periods — overlays price scale pe, oscillators alag pane pe</summary>
                <div className="mt-2 flex flex-wrap gap-2">
                    <Num label="SMA" value={params.sma} onChange={(value) => setParams((current) => ({ ...current, sma: value }))} />
                    <Num label="EMA" value={params.ema} onChange={(value) => setParams((current) => ({ ...current, ema: value }))} />
                    <Num label="BB" value={params.bbPeriod} onChange={(value) => setParams((current) => ({ ...current, bbPeriod: value }))} />
                    <Num label="BB x" value={params.bbMult} step="0.1" onChange={(value) => setParams((current) => ({ ...current, bbMult: value }))} />
                    <Num label="RSI" value={params.rsi} onChange={(value) => setParams((current) => ({ ...current, rsi: value }))} />
                    <Num label="MACD f" value={params.macdFast} onChange={(value) => setParams((current) => ({ ...current, macdFast: value }))} />
                    <Num label="MACD s" value={params.macdSlow} onChange={(value) => setParams((current) => ({ ...current, macdSlow: value }))} />
                    <Num label="Sig" value={params.macdSignal} onChange={(value) => setParams((current) => ({ ...current, macdSignal: value }))} />
                    <Num label="Stoch" value={params.stochK} onChange={(value) => setParams((current) => ({ ...current, stochK: value }))} />
                    <Num label="ATR" value={params.atr} onChange={(value) => setParams((current) => ({ ...current, atr: value }))} />
                    <Num label="ST" value={params.stPeriod} onChange={(value) => setParams((current) => ({ ...current, stPeriod: value }))} />
                    <Num label="ST x" value={params.stMult} step="0.1" onChange={(value) => setParams((current) => ({ ...current, stMult: value }))} />
                </div>
            </details>

            <div className="flex min-h-4 flex-wrap gap-x-3 text-[10px] text-slate-400">
                <span className="text-slate-200">{formatHover(hover, chartType) || `${data.length} bars`}</span>
                {readouts.map((item) => <span key={item}>{item}</span>)}
                {enabled.vwap && !volumeAvailable && <span className="text-amber-300">VWAP ke liye volume chahiye</span>}
            </div>

            {chartNotice && (
                <p className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-200">{chartNotice}</p>
            )}

            <div className="relative w-full">
                <div ref={hostRef} className="w-full" />
                {data.length === 0 && (
                    <div className="absolute inset-0 flex items-center justify-center bg-slate-950/80 text-xs text-slate-400">
                        No candle data available for this range / market closed
                    </div>
                )}
            </div>
        </div>
    );
}

function lineSpec(color, points, lineStyle = LineStyle.Solid, lineWidth = 2) {
    return {
        type: 'line',
        options: {
            color,
            lineWidth,
            lineStyle,
            priceLineVisible: false,
            lastValueVisible: false
        },
        data: points
    };
}

function createPriceSeries(chart, kind, basePrice) {
    if (kind === 'candle') {
        return chart.addCandlestickSeries({
            upColor: '#10b981',
            downColor: '#ef4444',
            borderVisible: false,
            wickUpColor: '#10b981',
            wickDownColor: '#ef4444',
            priceLineVisible: true,
            lastValueVisible: true,
            autoscaleInfoProvider: (original) => {
                const info = original();
                if (!info?.priceRange) return info;
                const min = info.priceRange.minValue;
                const max = info.priceRange.maxValue;
                const span = Math.max(max - min, Math.max(2, Math.abs(min) * 0.004));
                const mid = (min + max) / 2;
                return {
                    ...info,
                    priceRange: { minValue: mid - span / 2, maxValue: mid + span / 2 }
                };
            }
        });
    }
    if (kind === 'bar') {
        return chart.addBarSeries({ upColor: '#10b981', downColor: '#ef4444' });
    }
    if (kind === 'area') {
        return chart.addAreaSeries({
            lineColor: '#22d3ee',
            topColor: 'rgba(34,211,238,0.35)',
            bottomColor: 'rgba(34,211,238,0.02)'
        });
    }
    if (kind === 'baseline') {
        return chart.addBaselineSeries({
            baseValue: { type: 'price', price: basePrice },
            topLineColor: '#10b981',
            topFillColor: 'rgba(16,185,129,0.28)',
            topFillColor2: 'rgba(16,185,129,0.02)',
            bottomLineColor: '#ef4444',
            bottomFillColor1: 'rgba(239,68,68,0.02)',
            bottomFillColor2: 'rgba(239,68,68,0.28)'
        });
    }
    return chart.addLineSeries({ color: '#22d3ee', lineWidth: 2 });
}

function safeSetData(series, points) {
    try {
        series.setData(points || []);
    } catch (error) {
        console.error('Chart series update failed', error);
    }
}

function Num({ label, value, onChange, step = '1' }) {
    return (
        <label className="flex items-center gap-1 rounded bg-slate-900 px-1.5 py-1">
            <span>{label}</span>
            <input
                type="number"
                min="2"
                step={step}
                value={value}
                onChange={(event) => onChange(Number(event.target.value))}
                className="w-12 bg-transparent text-slate-200 outline-none"
            />
        </label>
    );
}

function fmt(value) {
    return Number.isFinite(value) ? value.toFixed(2) : '--';
}

function formatHover(hover, chartType) {
    if (!hover?.bar) return '';
    const when = new Date(Number(hover.time) * 1000).toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        hour12: false
    });
    const bar = hover.bar;
    if (Number.isFinite(bar.open)) {
        const tag = chartType === 'heikin' ? 'HA' : 'OHLC';
        return `${when}  ${tag} ${fmt(bar.open)} / ${fmt(bar.high)} / ${fmt(bar.low)} / ${fmt(bar.close)}`;
    }
    return `${when}  ${fmt(bar.value ?? bar.close)}`;
}

function studyKey(enabled, params) {
    return `${INDICATORS.map((item) => (enabled[item.id] ? '1' : '0')).join('')}|${Object.values(params).join(',')}`;
}

function safeApplySeries(series, points, patch) {
    const rows = points || [];
    if (!series) return;
    if (!patch || rows.length === 0) {
        safeSetData(series, rows);
        return;
    }
    try {
        series.update(rows[rows.length - 1]);
    } catch {
        safeSetData(series, rows);
    }
}
