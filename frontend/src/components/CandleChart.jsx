import { createChart, LineStyle } from 'lightweight-charts';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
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
    hma,
    obv,
    obvSignal,
    psar,
    rsi,
    sameBar,
    sma,
    stochastic,
    stochRsi,
    supertrend,
    tema,
    volumeBars,
    vwap
} from '../lib/indicators';
import { autoBoxSize, PRICE_CHART_TYPES, priceChartBars } from '../../../shared/indicators/chartTypes.js';
import { candleColor, candleDirection } from '../../../shared/indicators/candleColor.js';
import { NumberField } from './NumberField';

const INTERVALS = [
    { label: '1m', value: 'ONE_MINUTE' },
    { label: '2m', value: 'TWO_MINUTE' },
    { label: '3m', value: 'THREE_MINUTE' },
    { label: '5m', value: 'FIVE_MINUTE' },
    { label: '10m', value: 'TEN_MINUTE' },
    { label: '15m', value: 'FIFTEEN_MINUTE' },
    { label: '30m', value: 'THIRTY_MINUTE' },
    { label: '1h', value: 'ONE_HOUR' },
    { label: '1D', value: 'ONE_DAY' }
];

const CHART_TYPES = [
    { id: 'candle', label: 'Candle' },
    { id: 'bar', label: 'OHLC' },
    { id: 'heikin', label: 'Heikin' },
    { id: 'renko', label: 'Renko' },
    { id: 'linebreak', label: 'Line Break' },
    { id: 'pnf', label: 'Point & Figure' },
    { id: 'line', label: 'Line' },
    { id: 'area', label: 'Area' },
    { id: 'baseline', label: 'Baseline' },
    { id: 'histogram', label: 'Histogram' },
    { id: 'mountain', label: 'Mountain' },
    { id: 'step', label: 'Step Line' }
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
    { id: 'obv', label: 'OBV' },
    { id: 'hma', label: 'Hull MA' },
    { id: 'tema', label: 'Triple EMA' },
    { id: 'psar', label: 'Parabolic SAR' },
    { id: 'stochRsi', label: 'Stoch RSI' }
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
    obv: false,
    hma: false,
    tema: false,
    psar: false,
    stochRsi: false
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
    stMult: 3,
    rsiOverbought: 70,
    rsiOversold: 30,
    obvSignal: 20,
    hma: 9,
    tema: 9,
    psarStart: 0.02,
    psarIncrement: 0.02,
    psarMax: 0.2,
    srsiRsi: 14,
    srsiStoch: 14,
    srsiK: 3,
    srsiD: 3,
    srsiOverbought: 80,
    srsiOversold: 20,
    stochOverbought: 80,
    stochOversold: 20,
    ichTenkan: 9,
    ichKijun: 26,
    ichSenkou: 52,
    ichDisplacement: 26,
    // Renko / Line Break / Point & Figure (box size 0 = automatic)
    renkoBox: 0,
    lbLines: 3,
    pnfBox: 0,
    pnfReversal: 3
};

const INDICATOR_PARAM_FIELDS = {
    sma: [{ key: 'sma', label: 'SMA Period', min: 1 }],
    ema: [{ key: 'ema', label: 'EMA Period', min: 1 }],
    bb: [{ key: 'bbPeriod', label: 'Period', min: 1 }, { key: 'bbMult', label: 'Standard Deviation', min: 0.1, step: 0.1 }],
    rsi: [{ key: 'rsi', label: 'RSI Period', min: 1 }, { key: 'rsiOverbought', label: 'Overbought', min: 50 }, { key: 'rsiOversold', label: 'Oversold', min: 1 }],
    macd: [{ key: 'macdFast', label: 'Fast Period', min: 1 }, { key: 'macdSlow', label: 'Slow Period', min: 1 }, { key: 'macdSignal', label: 'Signal Period', min: 1 }],
    stoch: [
        { key: 'stochK', label: 'K Period', min: 1 },
        { key: 'stochD', label: 'D Period', min: 1 },
        { key: 'stochOverbought', label: 'Overbought', min: 50 },
        { key: 'stochOversold', label: 'Oversold', min: 1 }
    ],
    ichimoku: [
        { key: 'ichTenkan', label: 'Conversion (Tenkan)', min: 1 },
        { key: 'ichKijun', label: 'Base (Kijun)', min: 1 },
        { key: 'ichSenkou', label: 'Leading Span B', min: 1 },
        { key: 'ichDisplacement', label: 'Displacement', min: 1 }
    ],
    atr: [{ key: 'atr', label: 'ATR Period', min: 1 }],
    supertrend: [{ key: 'stPeriod', label: 'ATR Period', min: 1 }, { key: 'stMult', label: 'Multiplier', min: 0.1, step: 0.1 }],
    obv: [{ key: 'obvSignal', label: 'Signal EMA Period', min: 1 }],
    hma: [{ key: 'hma', label: 'Length', min: 1 }],
    tema: [{ key: 'tema', label: 'Length', min: 1 }],
    psar: [
        { key: 'psarStart', label: 'Start', min: 0.001, step: 0.001 },
        { key: 'psarIncrement', label: 'Increment', min: 0.001, step: 0.001 },
        { key: 'psarMax', label: 'Maximum', min: 0.001, step: 0.01 }
    ],
    stochRsi: [
        { key: 'srsiK', label: 'K Smoothing', min: 1 },
        { key: 'srsiD', label: 'D Smoothing', min: 1 },
        { key: 'srsiRsi', label: 'RSI Length', min: 1 },
        { key: 'srsiStoch', label: 'Stochastic Length', min: 1 },
        { key: 'srsiOverbought', label: 'Overbought', min: 50 },
        { key: 'srsiOversold', label: 'Oversold', min: 1 }
    ]
};

const DEFAULT_INDICATOR_STYLES = {
    sma: '#38bdf8', ema: '#f59e0b', bb: '#a78bfa', vwap: '#e879f9',
    supertrendUp: '#22c55e', supertrendDown: '#f43f5e', rsi: '#fbbf24',
    macd: '#22d3ee', macdSignal: '#fb7185', stoch: '#67e8f9',
    atr: '#94a3b8', obv: '#a3e635', volume: '#38bdf8', ichimoku: '#fb7185',
    obvSignal: '#f97316', hma: '#f472b6', tema: '#2dd4bf', psarUp: '#22c55e', psarDown: '#f43f5e',
    stochRsiK: '#c084fc', stochRsiD: '#fb923c'
};

const INDICATOR_STYLE_FIELDS = {
    volume: [{ key: 'volume', label: 'Volume Color' }],
    sma: [{ key: 'sma', label: 'SMA Color' }],
    ema: [{ key: 'ema', label: 'EMA Color' }],
    bb: [{ key: 'bb', label: 'Band Color' }],
    vwap: [{ key: 'vwap', label: 'VWAP Color' }],
    supertrend: [{ key: 'supertrendUp', label: 'Up Color' }, { key: 'supertrendDown', label: 'Down Color' }],
    ichimoku: [{ key: 'ichimoku', label: 'Ichimoku Color' }],
    rsi: [{ key: 'rsi', label: 'RSI Color' }],
    macd: [{ key: 'macd', label: 'MACD Line' }, { key: 'macdSignal', label: 'Signal Line' }],
    stoch: [{ key: 'stoch', label: 'Stochastic K' }],
    atr: [{ key: 'atr', label: 'ATR Color' }],
    obv: [{ key: 'obv', label: 'OBV Color' }, { key: 'obvSignal', label: 'Signal Line' }],
    hma: [{ key: 'hma', label: 'Hull MA Color' }],
    tema: [{ key: 'tema', label: 'TEMA Color' }],
    psar: [{ key: 'psarUp', label: 'Below Price (Up)' }, { key: 'psarDown', label: 'Above Price (Down)' }],
    stochRsi: [{ key: 'stochRsiK', label: '%K Line' }, { key: 'stochRsiD', label: '%D Line' }]
};

// Colours of the automation's slow SMA / EMA line (same as its indicator settings defaults).
const SLOW_LINE_COLORS = { sma: '#818cf8', ema: '#fb7185' };

function loadPrefs() {
    try {
        const raw = localStorage.getItem(PREF_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        const chartType = CHART_TYPES.some((item) => item.id === parsed.chartType) ? parsed.chartType : 'candle';
        return {
            chartType,
            enabled: { ...DEFAULT_ENABLED, ...(parsed.enabled || {}) },
            params: { ...DEFAULT_PARAMS, ...(parsed.params || {}) },
            styles: { ...DEFAULT_INDICATOR_STYLES, ...(parsed.styles || {}) }
        };
    } catch {
        return null;
    }
}

function CandleChartView({
    candles = [],
    liveCandle = null,
    interval = 'ONE_MINUTE',
    onIntervalChange,
    feedState = null,
    symbol = '',
    notice = '',
    // Optional trade marks: [{ time (UTC sec), position: 'belowBar'|'aboveBar', color, shape, text }]
    markers = null,
    // Optional horizontal lines: [{ price, color, title }]
    priceLines = null,
    // When set (e.g. by an automation rule), switches the chart type to this value.
    chartTypeOverride = null,
    // When set (by an automation rule): { enabled: { supertrend: true, ... }, params: { stPeriod: 10, ... } }
    // forces those indicators on with the automation's own settings.
    indicatorOverride = null,
    // Display-only HA Hold options (never fed back into any signal/exit logic):
    // holdDisplayMode: 'REAL_WITH_SHADING' | 'PAINT_GREEN' | null
    // holdRanges: [{ startTime (UTC sec), endTime (UTC sec | null) }]
    holdDisplayMode = null,
    holdRanges = null,
    // Optional per-bar visual color overrides: { [timeSec]: 'green' | 'red' | 'grey' }
    barColorOverrides = null
}) {
    const hostRef = useRef(null);
    const chartRef = useRef(null);
    const bagRef = useRef({ price: null, priceKind: null, extras: {} });
    const fitKeyRef = useRef('');
    const syncRef = useRef({ key: '', bars: [], lastTime: 0 }); // what is drawn now
    const layoutRef = useRef('');
    const styleKeyRef = useRef('');
    const hoverFrameRef = useRef(0);

    const saved = useRef(loadPrefs()).current;

    const [chartType, setChartType] = useState(saved?.chartType || 'candle');
    const [enabledPref, setEnabled] = useState(saved?.enabled || DEFAULT_ENABLED);
    const [paramsPref, setParams] = useState(saved?.params || DEFAULT_PARAMS);
    const overrideKey = JSON.stringify(indicatorOverride || null);
    const enabled = useMemo(
        () => (indicatorOverride?.enabled ? { ...enabledPref, ...indicatorOverride.enabled } : enabledPref),
        [enabledPref, overrideKey] // eslint-disable-line react-hooks/exhaustive-deps
    );
    const params = useMemo(
        () => (indicatorOverride?.params ? { ...paramsPref, ...indicatorOverride.params } : paramsPref),
        [paramsPref, overrideKey] // eslint-disable-line react-hooks/exhaustive-deps
    );
    // Indicators and inputs an automation rule sets are shown as locked: the rule trades on
    // them, so they are edited in Automation → Indicator Settings, not here.
    const forcedOn = indicatorOverride?.enabled || {};
    const lockedParams = indicatorOverride?.params || {};
    const LOCK_HINT = 'Used by the automation rule. Change it in Automation → Indicator Settings.';
    const [indicatorStyles, setIndicatorStyles] = useState(saved?.styles || DEFAULT_INDICATOR_STYLES);
    const [chartReady, setChartReady] = useState(0);
    const [hover, setHover] = useState(null);
    const [indicatorSettingsOpen, setIndicatorSettingsOpen] = useState(false);
    const [settingsIndicator, setSettingsIndicator] = useState('supertrend');
    const [settingsTab, setSettingsTab] = useState('inputs');

    const data = useMemo(
        () => mergeLiveCandle(candles, liveCandle, INTERVAL_SECONDS[interval] || 60),
        [candles, liveCandle, interval]
    );
    const volumeAvailable = useMemo(() => hasVolume(data), [data]);
    const isPriceChart = PRICE_CHART_TYPES.includes(chartType);
    // The bars actually drawn: Heikin Ashi, Renko bricks, Line Break lines, P&F columns or the candles.
    const display = useMemo(() => {
        if (chartType === 'heikin') return heikinAshi(data);
        return priceChartBars(data, chartType, {
            renkoBoxSize: params.renkoBox,
            lineBreakLines: params.lbLines,
            pnfBoxSize: params.pnfBox,
            pnfReversal: params.pnfReversal
        }) || data;
    }, [data, chartType, params.renkoBox, params.lbLines, params.pnfBox, params.pnfReversal]);

    // On a Heikin Ashi chart the indicators read Heikin Ashi candles, exactly like the automation.
    const studies = useMemo(() => {
        // Indicators read the bars on screen (Heikin Ashi, Renko, ...), exactly like the automation.
        const src = display;
        return ({
        sma: enabled.sma ? sma(src, params.sma) : [],
        ema: enabled.ema ? ema(src, params.ema) : [],
        // Slow line, drawn when the automation crosses fast vs slow (set by its indicator settings).
        sma2: enabled.sma && Number(params.sma2) > 0 ? sma(src, params.sma2) : [],
        ema2: enabled.ema && Number(params.ema2) > 0 ? ema(src, params.ema2) : [],
        bb: enabled.bb ? bollinger(src, params.bbPeriod, params.bbMult) : null,
        vwap: enabled.vwap && volumeAvailable ? vwap(src) : [],
        supertrend: enabled.supertrend ? supertrend(src, params.stPeriod, params.stMult) : null,
        ichimoku: enabled.ichimoku ? ichimoku(src, params.ichTenkan, params.ichKijun, params.ichSenkou, params.ichDisplacement) : null,
        rsi: enabled.rsi ? rsi(src, params.rsi) : [],
        macd: enabled.macd ? macd(src, params.macdFast, params.macdSlow, params.macdSignal) : null,
        stoch: enabled.stoch ? stochastic(src, params.stochK, params.stochD) : null,
        atr: enabled.atr ? atr(src, params.atr) : [],
        obv: enabled.obv ? obv(src) : [],
        obvSignal: enabled.obv ? obvSignal(src, params.obvSignal) : [],
        hma: enabled.hma ? hma(src, params.hma) : [],
        tema: enabled.tema ? tema(src, params.tema) : [],
        psar: enabled.psar ? psar(src, params.psarStart, params.psarIncrement, params.psarMax) : [],
        stochRsi: enabled.stochRsi
            ? stochRsi(src, { rsiPeriod: params.srsiRsi, stochPeriod: params.srsiStoch, kSmoothing: params.srsiK, dSmoothing: params.srsiD })
            : null,
        volume: enabled.volume ? volumeBars(isPriceChart ? src : data) : []
        });
    }, [data, display, isPriceChart, enabled, params, volumeAvailable, chartType]);

    useEffect(() => {
        // Only the user's own choices are remembered, never an automation override.
        if (indicatorOverride) return;
        localStorage.setItem(PREF_KEY, JSON.stringify({ chartType, enabled: enabledPref, params: paramsPref, styles: indicatorStyles }));
    }, [chartType, enabledPref, paramsPref, indicatorStyles]); // eslint-disable-line react-hooks/exhaustive-deps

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
                secondsVisible: false,
                rightOffset: 5,
                barSpacing: 8,
                minBarSpacing: 2,
                shiftVisibleRangeOnNewBar: true,
                tickMarkFormatter: tickFormatterFor(interval)
            },
            kineticScroll: { mouse: true, touch: true },
            handleScroll: { vertTouchDrag: false },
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
            if (hoverFrameRef.current) cancelAnimationFrame(hoverFrameRef.current);
            hoverFrameRef.current = requestAnimationFrame(() => {
                hoverFrameRef.current = 0;
                const priceSeries = bagRef.current.price;
                if (!param?.time || !priceSeries) {
                    setHover((prev) => (prev === null ? prev : null));
                    return;
                }
                const bar = param.seriesData.get(priceSeries);
                if (!bar) {
                    setHover((prev) => (prev === null ? prev : null));
                    return;
                }
                setHover({ time: param.time, bar });
            });
        });

        const resizeObserver = new ResizeObserver((entries) => {
            const width = entries[0]?.contentRect?.width || 0;
            if (width > 0) chart.applyOptions({ width });
        });
        resizeObserver.observe(hostRef.current);
        setChartReady((value) => value + 1);

        return () => {
            if (hoverFrameRef.current) cancelAnimationFrame(hoverFrameRef.current);
            resizeObserver.disconnect();
            chart.remove();
            chartRef.current = null;
            bagRef.current = { price: null, priceKind: null, extras: {} };
            fitKeyRef.current = '';
            syncRef.current = { key: '', bars: [], lastTime: 0 };
            layoutRef.current = '';
            styleKeyRef.current = '';
        };
    }, []);

    useEffect(() => {
        const chart = chartRef.current;
        if (!chart || !chartReady) return;

        const bag = bagRef.current;
        const kind = chartType === 'heikin' || chartType === 'candle' || isPriceChart ? 'candle' : chartType;
        // Each bar is coloured by the shared rule the automation trades on: green only when
        // close > open, red only when close < open, grey for a doji (the library alone would
        // draw a doji green).
        const inHold = (timeSec) => Array.isArray(holdRanges) && holdRanges.some(
            (r) => Number.isFinite(Number(r?.startTime))
                && Number(timeSec) >= Number(r.startTime)
                && (r.endTime == null || Number(timeSec) <= Number(r.endTime))
        );
        const pricePoints = kind === 'candle' || kind === 'bar'
            ? display.map((item) => {
                const override = barColorOverrides ? barColorOverrides[item.time] : null;
                const hex = { green: '#10b981', red: '#ef4444', grey: '#64748b' }[override];
                if (hex) {
                    return {
                        time: item.time,
                        open: item.open,
                        high: item.high,
                        low: item.low,
                        close: item.close,
                        color: hex,
                        ...(kind === 'candle' ? { wickColor: hex, borderColor: hex } : {})
                    };
                }
                const trueDir = candleDirection(item) || 'neutral';
                const baseColor = candleColor(item);
                const paintGreen = holdDisplayMode === 'PAINT_GREEN' && inHold(item.time);
                const bodyColor = paintGreen ? '#10b981' : baseColor;
                const borderColor = paintGreen && trueDir === 'red' ? '#ef4444' : bodyColor;
                const wickColor = paintGreen && trueDir === 'red' ? '#ef4444' : bodyColor;
                return {
                    time: item.time,
                    open: item.open,
                    high: item.high,
                    low: item.low,
                    close: item.close,
                    color: bodyColor,
                    ...(kind === 'candle' ? { wickColor, borderColor } : {})
                };
            })
            : data.map((item) => ({ time: item.time, value: item.close }));

        if (!bag.price || bag.priceKind !== kind) {
            if (bag.price) chart.removeSeries(bag.price);
            bag.price = createPriceSeries(chart, kind, data[0]?.close ?? 0);
            bag.priceKind = kind;
        }
        const holdRangesKey = JSON.stringify(holdRanges || []);
        const overrideKeyStr = barColorOverrides ? Object.keys(barColorOverrides).length : 0;
        const structureKey = `${symbol}|${interval}|${chartType}|${data[0]?.time || 0}|${studyKey(enabled, params)}|${holdDisplayMode || ''}|${holdRangesKey}|${overrideKeyStr}`;
        // Patch only the last bar when at most one bar was added (Renko can add several at once), and no bar
        // before it changed: the server can replace a closed candle later on.
        const lastTime = display[display.length - 1]?.time || 0;
        const drawn = syncRef.current.bars;
        const canLivePatch = !barColorOverrides
            && syncRef.current.key === structureKey
            && bag.priceKind === kind
            && display.length > 0
            && drawn.length > 0
            && display.length >= drawn.length
            && display.length - drawn.length <= 1
            && lastTime >= syncRef.current.lastTime
            && display.slice(0, -1).every((bar, i) => sameBar(bar, drawn[i]));
        if (kind === 'baseline' && data[0] && !canLivePatch) {
            bag.price.applyOptions({ baseValue: { type: 'price', price: data[0].close } });
        }
        safeApplySeries(bag.price, pricePoints, canLivePatch);

        const wanted = new Map();
        if (holdDisplayMode === 'REAL_WITH_SHADING' && Array.isArray(holdRanges) && holdRanges.length > 0 && display.length > 0) {
            wanted.set('holdShade', {
                type: 'hist',
                options: {
                    priceScaleId: 'holdShade',
                    priceLineVisible: false,
                    lastValueVisible: false
                },
                data: display.map((item) => {
                    const shaded = inHold(item.time);
                    return {
                        time: item.time,
                        value: shaded ? 1 : 0,
                        color: shaded ? 'rgba(16, 185, 129, 0.14)' : 'rgba(0, 0, 0, 0)'
                    };
                })
            });
        }
        if (enabled.sma) wanted.set('sma', lineSpec(indicatorStyles.sma, studies.sma));
        if (enabled.ema) wanted.set('ema', lineSpec(indicatorStyles.ema, studies.ema));
        if (studies.sma2.length) wanted.set('sma2', lineSpec(SLOW_LINE_COLORS.sma, studies.sma2));
        if (studies.ema2.length) wanted.set('ema2', lineSpec(SLOW_LINE_COLORS.ema, studies.ema2));
        if (enabled.bb && studies.bb) {
            wanted.set('bbU', lineSpec(indicatorStyles.bb, studies.bb.upper));
            wanted.set('bbM', lineSpec(indicatorStyles.bb, studies.bb.middle, LineStyle.Dashed));
            wanted.set('bbL', lineSpec(indicatorStyles.bb, studies.bb.lower));
        }
        if (enabled.vwap) wanted.set('vwap', lineSpec(indicatorStyles.vwap, studies.vwap));
        if (enabled.supertrend && studies.supertrend) {
            const stPoints = studies.supertrend.map((pt) => (
                Number.isFinite(pt.value)
                    ? {
                        time: pt.time,
                        value: pt.value,
                        color: pt.trend === 1 ? indicatorStyles.supertrendUp : indicatorStyles.supertrendDown
                    }
                    : { time: pt.time }
            ));
            wanted.set('supertrend', lineSpec(indicatorStyles.supertrendUp, stPoints));
        }
        if (enabled.hma) wanted.set('hma', lineSpec(indicatorStyles.hma, studies.hma));
        if (enabled.tema) wanted.set('tema', lineSpec(indicatorStyles.tema, studies.tema));
        if (enabled.psar) {
            // Dots only (no connecting line), coloured by side of price.
            wanted.set('psar', {
                type: 'line',
                options: {
                    color: indicatorStyles.psarUp,
                    lineVisible: false,
                    pointMarkersVisible: true,
                    pointMarkersRadius: 2,
                    priceLineVisible: false,
                    lastValueVisible: false,
                    crosshairMarkerVisible: false
                },
                data: studies.psar.map((pt) => ({
                    time: pt.time,
                    value: pt.value,
                    color: pt.trend === 1 ? indicatorStyles.psarUp : indicatorStyles.psarDown
                }))
            });
        }
        if (enabled.ichimoku && studies.ichimoku) {
            wanted.set('tenkan', lineSpec(indicatorStyles.ichimoku, studies.ichimoku.tenkan, LineStyle.Solid, 1));
            wanted.set('kijun', lineSpec(indicatorStyles.ichimoku, studies.ichimoku.kijun, LineStyle.Solid, 1));
            wanted.set('spanA', lineSpec(indicatorStyles.ichimoku, studies.ichimoku.spanA, LineStyle.Solid, 1));
            wanted.set('spanB', lineSpec(indicatorStyles.ichimoku, studies.ichimoku.spanB, LineStyle.Solid, 1));
            wanted.set('chikou', lineSpec(indicatorStyles.ichimoku, studies.ichimoku.chikou, LineStyle.Dashed, 1));
        }

        const showVolume = Boolean(enabled.volume && volumeAvailable);
        const panes = [];
        if (showVolume) panes.push('volume');
        if (enabled.rsi) panes.push('rsi');
        if (enabled.macd) panes.push('macd');
        if (enabled.stoch) panes.push('stoch');
        if (enabled.atr) panes.push('atr');
        if (enabled.obv) panes.push('obv');
        if (enabled.stochRsi) panes.push('stochRsi');

        if (showVolume) {
            wanted.set('volume', {
                type: 'hist',
                options: { color: indicatorStyles.volume, priceScaleId: 'volume', priceLineVisible: false, lastValueVisible: false },
                data: studies.volume
            });
        }
        if (enabled.rsi) {
            wanted.set('rsi', {
                type: 'line',
                options: { color: indicatorStyles.rsi, lineWidth: 2, priceScaleId: 'rsi', priceLineVisible: false },
                data: studies.rsi,
                guides: [params.rsiOversold, params.rsiOverbought]
            });
        }
        if (enabled.macd && studies.macd) {
            wanted.set('macdHist', { type: 'hist', options: { color: indicatorStyles.macd, priceScaleId: 'macd', priceLineVisible: false, lastValueVisible: false }, data: studies.macd.histogram });
            wanted.set('macd', { type: 'line', options: { color: indicatorStyles.macd, lineWidth: 2, priceScaleId: 'macd', priceLineVisible: false, lastValueVisible: false }, data: studies.macd.line });
            wanted.set('macdSig', { type: 'line', options: { color: indicatorStyles.macdSignal, lineWidth: 1, priceScaleId: 'macd', priceLineVisible: false, lastValueVisible: false }, data: studies.macd.signal });
        }
        if (enabled.stoch && studies.stoch) {
            wanted.set('stochK', { type: 'line', options: { color: indicatorStyles.stoch, lineWidth: 2, priceScaleId: 'stoch', priceLineVisible: false, lastValueVisible: false }, data: studies.stoch.k, guides: [params.stochOversold, params.stochOverbought] });
            wanted.set('stochD', { type: 'line', options: { color: '#f9a8d4', lineWidth: 1, priceScaleId: 'stoch', priceLineVisible: false, lastValueVisible: false }, data: studies.stoch.d });
        }
        if (enabled.atr) {
            wanted.set('atr', {
                type: 'line',
                options: { color: indicatorStyles.atr, lineWidth: 2, priceScaleId: 'atr', priceLineVisible: false },
                data: studies.atr
            });
        }
        if (enabled.obv) {
            wanted.set('obv', {
                type: 'line',
                options: { color: indicatorStyles.obv, lineWidth: 2, priceScaleId: 'obv', priceLineVisible: false },
                data: studies.obv
            });
            wanted.set('obvSignal', {
                type: 'line',
                options: { color: indicatorStyles.obvSignal, lineWidth: 1, priceScaleId: 'obv', priceLineVisible: false, lastValueVisible: false },
                data: studies.obvSignal
            });
        }
        if (enabled.stochRsi && studies.stochRsi) {
            wanted.set('stochRsiK', {
                type: 'line',
                options: { color: indicatorStyles.stochRsiK, lineWidth: 2, priceScaleId: 'stochRsi', priceLineVisible: false },
                data: studies.stochRsi.k,
                guides: [params.srsiOversold, params.srsiOverbought]
            });
            wanted.set('stochRsiD', {
                type: 'line',
                options: { color: indicatorStyles.stochRsiD, lineWidth: 1, priceScaleId: 'stochRsi', priceLineVisible: false, lastValueVisible: false },
                data: studies.stochRsi.d
            });
        }

        for (const key of Object.keys(bag.extras)) {
            if (!wanted.has(key)) {
                chart.removeSeries(bag.extras[key]);
                delete bag.extras[key];
            }
        }

        const currentStyleKey = JSON.stringify(indicatorStyles);
        const stylesChanged = styleKeyRef.current !== currentStyleKey;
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
            } else if (stylesChanged) {
                bag.extras[key].applyOptions(spec.options);
            }
            safeApplySeries(bag.extras[key], spec.data, canLivePatch && !created && !stylesChanged);
        }
        if (bag.extras.holdShade) {
            bag.extras.holdShade.priceScale().applyOptions({
                scaleMargins: { top: 0, bottom: 0 },
                visible: false
            });
        }
        styleKeyRef.current = currentStyleKey;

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

        syncRef.current = { key: structureKey, bars: display, lastTime };
        // Re-zoom on a new symbol / timeframe, or when switching to or from a brick chart (bar count changes).
        const fitKey = `${symbol}|${interval}|${isPriceChart ? chartType : 'time'}|${data[0]?.time || 0}`;
        if (display.length && fitKeyRef.current !== fitKey) {
            chart.timeScale().applyOptions({ tickMarkFormatter: tickFormatterFor(interval) });
            showLatestBars(chart, display.length, interval);
            fitKeyRef.current = fitKey;
        }
    }, [chartReady, chartType, data, display, isPriceChart, enabled, studies, symbol, interval, indicatorStyles, holdDisplayMode, holdRanges, barColorOverrides]); // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => {
        if (chartTypeOverride && CHART_TYPES.some((item) => item.id === chartTypeOverride)) {
            setChartType(chartTypeOverride);
        }
    }, [chartTypeOverride]);

    // Trade markers (Initial entry / Final exit arrows). Snapped onto actual bar timestamps
    // and re-applied whenever the price series or bar range updates.
    const markersKey = JSON.stringify(markers || []);
    const firstBarTime = display[0]?.time || 0;
    const lastBarTime = display[display.length - 1]?.time || 0;
    useEffect(() => {
        const series = bagRef.current.price;
        if (!series || typeof series.setMarkers !== 'function') return;
        const snapTime = (rawTime) => {
            if (!display.length) return rawTime;
            if (rawTime <= display[0].time) return display[0].time;
            if (rawTime >= display[display.length - 1].time) return display[display.length - 1].time;
            let lo = 0;
            let hi = display.length - 1;
            while (lo <= hi) {
                const mid = (lo + hi) >> 1;
                if (display[mid].time === rawTime) return display[mid].time;
                if (display[mid].time < rawTime) lo = mid + 1;
                else hi = mid - 1;
            }
            return display[Math.max(0, hi)].time;
        };
        const list = (markers || [])
            .filter((m) => Number.isFinite(m?.time))
            .map((m) => ({
                ...m,
                time: snapTime(Number(m.time)),
                size: m.size ?? 1.4
            }))
            .sort((a, b) => a.time - b.time);
        try {
            series.setMarkers(list);
        } catch (error) {
            console.error('Chart markers update failed', error);
        }
    }, [markersKey, chartReady, chartType, firstBarTime, lastBarTime, display.length, symbol, interval]); // eslint-disable-line react-hooks/exhaustive-deps

    // Horizontal price lines (e.g. Initial entry, Final exit, SL, CTC, Profit Lock).
    const priceLinesKey = JSON.stringify(priceLines || []);
    useEffect(() => {
        const series = bagRef.current.price;
        if (!series || typeof series.createPriceLine !== 'function') return undefined;
        const created = [];
        for (const line of priceLines || []) {
            if (!(Number(line?.price) > 0)) continue;
            const style = line.lineStyle === 'solid'
                ? LineStyle.Solid
                : line.lineStyle === 'dotted'
                    ? LineStyle.Dotted
                    : LineStyle.Dashed;
            try {
                created.push(series.createPriceLine({
                    price: Number(line.price),
                    color: line.color || '#22d3ee',
                    lineWidth: Number(line.lineWidth) || 1,
                    lineStyle: style,
                    axisLabelVisible: true,
                    title: line.title || ''
                }));
            } catch {
                // series was replaced mid-update; the next run re-creates the line
            }
        }
        return () => {
            // The chart is gone already (another view was opened), and its lines with it.
            if (bagRef.current.price !== series) return;
            for (const pl of created) {
                try { series.removePriceLine(pl); } catch { /* series already removed */ }
            }
        };
    }, [priceLinesKey, chartReady, chartType, firstBarTime, lastBarTime, symbol]); // eslint-disable-line react-hooks/exhaustive-deps

    const feedStatus = useMemo(() => {
        const state = feedState?.state || 'DISCONNECTED';
        switch (state) {
            case 'LIVE':
                return { text: 'LIVE FEED', bg: 'bg-emerald-500/20 text-emerald-400 border-emerald-500/30' };
            case 'RECORDING':
                return { text: 'RECORDING', bg: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/30' };
            case 'RECORDING_PAUSED':
                return { text: 'RECORDING PAUSED', bg: 'bg-slate-500/20 text-slate-300 border-slate-500/30' };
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
        studies.sma2.length ? `SMA slow ${fmt(lastValue(studies.sma2))}` : null,
        studies.ema2.length ? `EMA slow ${fmt(lastValue(studies.ema2))}` : null,
        enabled.bb ? `BB ${fmt(lastValue(studies.bb?.middle))}` : null,
        enabled.vwap ? `VWAP ${volumeAvailable ? fmt(lastValue(studies.vwap)) : 'no vol'}` : null,
        enabled.rsi ? `RSI ${fmt(lastValue(studies.rsi))}` : null,
        enabled.macd ? `MACD ${fmt(lastValue(studies.macd?.line))}` : null,
        enabled.stoch ? `Stoch ${fmt(lastValue(studies.stoch?.k))}` : null,
        enabled.atr ? `ATR ${fmt(lastValue(studies.atr))}` : null,
        enabled.obv ? `OBV ${fmt(lastValue(studies.obv))}` : null,
        enabled.hma ? `HMA ${fmt(lastValue(studies.hma))}` : null,
        enabled.tema ? `TEMA ${fmt(lastValue(studies.tema))}` : null,
        enabled.psar ? `SAR ${fmt(lastValue(studies.psar))}` : null,
        enabled.stochRsi ? `StochRSI ${fmt(lastValue(studies.stochRsi?.k))}` : null,
        enabled.ichimoku ? `Tenkan ${fmt(lastValue(studies.ichimoku?.tenkan))}` : null
    ].filter(Boolean);

    const chartNotice = notice || '';
    // Loading / timeframe switch / broker retry: something is still on its way.
    const isLoadingNotice = /^(loading|updating)|retrying|fetching|refreshing/i.test(chartNotice);
    const latestBar = display[display.length - 1] || null;
    const activeReadoutText = hover
        ? formatHover(hover, chartType, holdDisplayMode, holdRanges)
        : (latestBar ? formatHover({ time: latestBar.time, bar: latestBar }, chartType, holdDisplayMode, holdRanges) : '');

    const openIndicatorSettings = (id) => {
        setSettingsIndicator(id);
        setSettingsTab('inputs');
        setIndicatorSettingsOpen(true);
    };

    useEffect(() => {
        if (!indicatorSettingsOpen) return undefined;
        const onKey = (event) => {
            if (event.key === 'Escape') setIndicatorSettingsOpen(false);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [indicatorSettingsOpen]);

    const handleFitChart = () => {
        const chart = chartRef.current;
        if (chart && display.length > 0) showLatestBars(chart, display.length, interval);
    };

    return (
        <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-2.5">
                <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-sm font-bold tracking-tight text-slate-100">{symbol || 'Chart'}</span>
                    <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-bold ${feedStatus.bg}`}>
                        {feedStatus.text}
                    </span>
                    {lastUpdatedText && <span className="hidden text-[10px] text-slate-500 sm:inline">Last tick {lastUpdatedText}</span>}
                </div>
                {onIntervalChange && (
                    <div className="segmented scroll-x max-w-full" role="group" aria-label="Timeframe">
                        {INTERVALS.map((item) => (
                            <button
                                key={item.value}
                                type="button"
                                onClick={() => onIntervalChange(item.value)}
                                aria-pressed={interval === item.value}
                                className={`shrink-0 rounded-md px-2.5 py-1 text-[11px] font-bold ${
                                    interval === item.value
                                        ? 'bg-cyan-400 text-slate-950 shadow-sm shadow-cyan-500/30'
                                        : 'text-slate-400 hover:bg-slate-800 hover:text-slate-100'
                                }`}
                            >
                                {item.label}
                            </button>
                        ))}
                    </div>
                )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="segmented scroll-x max-w-full" role="group" aria-label="Chart type">
                    {CHART_TYPES.map((item) => (
                        <button
                            key={item.id}
                            type="button"
                            onClick={() => setChartType(item.id)}
                            aria-pressed={chartType === item.id}
                            className={`shrink-0 rounded-md px-2 py-1 text-[11px] font-semibold ${
                                chartType === item.id
                                    ? 'bg-slate-100 text-slate-950'
                                    : 'text-slate-400 hover:bg-slate-800 hover:text-slate-100'
                            }`}
                        >
                            {item.label}
                        </button>
                    ))}
                </div>
                {isPriceChart && (
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                        {(chartType === 'renko'
                            ? [{ key: 'renkoBox', label: 'Box size', step: 0.05, min: 0, auto: true }]
                            : chartType === 'linebreak'
                                ? [{ key: 'lbLines', label: 'Lines', step: 1, min: 1, max: 10 }]
                                : [{ key: 'pnfBox', label: 'Box size', step: 0.05, min: 0, auto: true }, { key: 'pnfReversal', label: 'Reversal (boxes)', step: 1, min: 1, max: 10 }]
                        ).map((field) => {
                            const locked = indicatorOverride?.params && field.key in indicatorOverride.params;
                            return (
                                <label key={field.key} className="flex items-center gap-1" title={locked ? 'Set in the automation rule' : undefined}>
                                    {field.label}
                                    <input
                                        type="number"
                                        min={field.min}
                                        max={field.max}
                                        step={field.step}
                                        value={params[field.key]}
                                        disabled={locked}
                                        onChange={(event) => {
                                            const next = Number(event.target.value);
                                            if (event.target.value !== '' && Number.isFinite(next) && next >= field.min) setParams((current) => ({ ...current, [field.key]: next }));
                                        }}
                                        className="w-20 rounded border border-slate-700 bg-slate-950 px-1.5 py-0.5 text-right text-slate-100 disabled:opacity-60"
                                    />
                                    {field.auto && Number(params[field.key]) === 0 && data.length > 0 && (
                                        <span className="text-slate-500">auto ≈ {autoBoxSize(data)}</span>
                                    )}
                                </label>
                            );
                        })}
                    </div>
                )}
                <div className="flex flex-wrap items-center gap-1">
                    <button
                        type="button"
                        onClick={() => setEnabled(Object.fromEntries(INDICATORS.map((item) => [item.id, true])))}
                        className="btn-ghost px-2 py-1 text-[11px] text-cyan-300"
                    >
                        All
                    </button>
                    <button type="button" onClick={() => setEnabled(DEFAULT_ENABLED)} className="btn-ghost px-2 py-1 text-[11px]">
                        Reset
                    </button>
                    <button
                        type="button"
                        onClick={() => openIndicatorSettings('supertrend')}
                        className="btn border border-cyan-500/30 bg-cyan-500/10 px-2 py-1 text-[11px] text-cyan-300 hover:bg-cyan-500/20"
                    >
                        ⚙ Indicators
                    </button>
                    <button
                        type="button"
                        onClick={handleFitChart}
                        className="btn-secondary px-2 py-1 text-[11px]"
                        title="Reset zoom & jump to latest candle"
                    >
                        ⤢ Fit
                    </button>
                </div>
            </div>

            <div className="flex flex-wrap gap-1">
                {INDICATORS.map((item) => (
                    <div
                        key={item.id}
                        className={`flex items-center rounded-full border transition-colors ${enabled[item.id] ? 'border-cyan-500/40 bg-cyan-500/15' : 'border-slate-800 bg-slate-900/80 hover:border-slate-700'}`}
                    >
                        <button
                            type="button"
                            onClick={() => setEnabled((current) => ({ ...current, [item.id]: !current[item.id] }))}
                            aria-pressed={Boolean(enabled[item.id])}
                            disabled={Boolean(forcedOn[item.id])}
                            title={forcedOn[item.id] ? LOCK_HINT : undefined}
                            className={`rounded-l-full py-0.5 pl-2.5 pr-1.5 text-[10px] font-bold disabled:cursor-not-allowed ${enabled[item.id] ? 'text-cyan-200' : 'text-slate-500 hover:text-slate-300'}`}
                        >
                            {forcedOn[item.id] ? `🔒 ${item.label}` : item.label}
                        </button>
                        <button
                            type="button"
                            onClick={() => openIndicatorSettings(item.id)}
                            className="rounded-r-full py-0.5 pl-1 pr-2 text-[11px] text-slate-500 hover:text-cyan-300"
                            title={`Configure ${item.label}`}
                            aria-label={`Configure ${item.label}`}
                        >
                            ⚙
                        </button>
                    </div>
                ))}
            </div>

            {chartNotice && data.length > 0 && (
                <p className="flex items-center gap-2 rounded-lg border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200">
                    <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-amber-400" aria-hidden="true" />
                    {chartNotice}
                </p>
            )}

            {(activeReadoutText || readouts.length > 0) && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800/80 bg-slate-950/60 px-2.5 py-1.5 font-mono text-[11px] text-slate-300">
                    <span className="text-slate-200">{activeReadoutText}</span>
                    {readouts.length > 0 && (
                        <span className="flex flex-wrap gap-2 text-cyan-300">
                            {readouts.map((r) => <span key={r}>{r}</span>)}
                        </span>
                    )}
                </div>
            )}

            <div className="relative w-full overflow-hidden rounded-xl border border-slate-800/80">
                <div ref={hostRef} className="w-full" />
                {data.length === 0 && (
                    <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-slate-950/85 text-xs text-slate-400">
                        {isLoadingNotice ? (
                            <span className="h-5 w-5 animate-spin rounded-full border-2 border-cyan-400/30 border-t-cyan-400" aria-hidden="true" />
                        ) : (
                            <span className="text-2xl opacity-40" aria-hidden="true">📈</span>
                        )}
                        <span className="max-w-xs text-center">
                            {!symbol
                                ? 'Select a symbol to view its chart'
                                : chartNotice || 'No candle data for this range — market may be closed'}
                        </span>
                    </div>
                )}
            </div>

            {indicatorSettingsOpen && (
                <div className="fixed inset-0 z-[90] flex items-end justify-center bg-slate-950/75 p-0 backdrop-blur-sm sm:items-center sm:p-4">
                    <div className="w-full max-w-md rounded-t-2xl border border-slate-700 bg-slate-950 shadow-2xl sm:rounded-2xl">
                        <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
                            <h2 className="text-base font-bold text-slate-100">
                                {INDICATORS.find((item) => item.id === settingsIndicator)?.label || 'Indicator'} Settings
                            </h2>
                            <button type="button" onClick={() => setIndicatorSettingsOpen(false)} className="rounded-lg px-2 py-1 text-lg text-slate-400 hover:bg-slate-800 hover:text-white">×</button>
                        </div>

                        <div className="flex border-b border-slate-800 px-4">
                            {[
                                ['inputs', 'Inputs'],
                                ['style', 'Style'],
                                ['visibility', 'Visibility']
                            ].map(([id, label]) => (
                                <button
                                    key={id}
                                    type="button"
                                    onClick={() => setSettingsTab(id)}
                                    className={`border-b-2 px-3 py-2 text-xs font-bold transition-colors ${
                                        settingsTab === id
                                            ? 'border-cyan-400 text-cyan-300'
                                            : 'border-transparent text-slate-400 hover:text-slate-200'
                                    }`}
                                >
                                    {label}
                                </button>
                            ))}
                        </div>

                        <div className="max-h-[55vh] overflow-y-auto p-4">
                            {settingsTab === 'inputs' && (
                                <div className="space-y-3">
                                    {(INDICATOR_PARAM_FIELDS[settingsIndicator] || []).length > 0 ? (
                                        <>
                                            {(INDICATOR_PARAM_FIELDS[settingsIndicator] || []).some((field) => field.key in lockedParams) && (
                                                <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
                                                    🔒 {LOCK_HINT}
                                                </p>
                                            )}
                                            {(INDICATOR_PARAM_FIELDS[settingsIndicator] || []).map((field) => (
                                                <label key={field.key} className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-sm text-slate-300">
                                                    <span>{field.label}</span>
                                                    <NumberField
                                                        min={field.min ?? 1}
                                                        max={field.max}
                                                        step={field.step || '1'}
                                                        integer={!field.step || Number(field.step) === 1}
                                                        value={params[field.key]}
                                                        disabled={field.key in lockedParams}
                                                        title={field.key in lockedParams ? LOCK_HINT : undefined}
                                                        onChange={(next) => setParams((current) => ({ ...current, [field.key]: next }))}
                                                        className="w-24 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-right text-slate-100 outline-none focus:border-cyan-500 disabled:cursor-not-allowed disabled:opacity-60"
                                                    />
                                                </label>
                                            ))}
                                        </>
                                    ) : (
                                        <div className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-4 text-sm text-slate-400">
                                            This indicator has no adjustable periods.
                                        </div>
                                    )}
                                </div>
                            )}

                            {settingsTab === 'style' && (
                                <div className="space-y-3">
                                    {(INDICATOR_STYLE_FIELDS[settingsIndicator] || []).map((field) => (
                                        <label key={field.key} className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-sm text-slate-300">
                                            <span>{field.label}</span>
                                            <input
                                                type="color"
                                                value={indicatorStyles[field.key] || '#38bdf8'}
                                                onChange={(event) => setIndicatorStyles((current) => ({ ...current, [field.key]: event.target.value }))
                                                }
                                                className="h-9 w-16 cursor-pointer rounded border border-slate-700 bg-slate-950"
                                            />
                                        </label>
                                    ))}
                                </div>
                            )}

                            {settingsTab === 'visibility' && (
                                <label className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-900 px-3 py-3 text-sm text-slate-300">
                                    <div>
                                        <div className="font-semibold">Show on chart</div>
                                        <div className="mt-0.5 text-xs text-slate-500">
                                            {forcedOn[settingsIndicator] ? LOCK_HINT : 'Enable or disable this indicator'}
                                        </div>
                                    </div>
                                    <input
                                        type="checkbox"
                                        disabled={Boolean(forcedOn[settingsIndicator])}
                                        checked={Boolean(enabled[settingsIndicator])}
                                        onChange={(event) => setEnabled((current) => ({ ...current, [settingsIndicator]: event.target.checked }))
                                        }
                                        className="h-5 w-5 accent-cyan-500"
                                    />
                                </label>
                            )}
                        </div>

                        <div className="flex items-center justify-between border-t border-slate-800 px-4 py-3">
                            <button
                                type="button"
                                onClick={() => {
                                    setParams((current) => ({ ...current, ...DEFAULT_PARAMS }));
                                    setIndicatorStyles((current) => ({ ...current, ...DEFAULT_INDICATOR_STYLES }));
                                }}
                                className="rounded-lg px-3 py-2 text-xs font-semibold text-slate-400 hover:bg-slate-800"
                            >
                                Reset All
                            </button>
                            <button
                                type="button"
                                onClick={() => setIndicatorSettingsOpen(false)}
                                className="rounded-lg bg-cyan-500 px-5 py-2 text-sm font-bold text-slate-950 hover:bg-cyan-400"
                            >
                                OK
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}

// Parents re-render on every broadcast tick of any symbol; skip the chart's
// render unless one of its own props actually changed.
export const CandleChart = memo(CandleChartView);

function tickFormatterFor(interval) {
    return (time) => {
        const d = new Date(Number(time) * 1000);
        if (interval === 'ONE_DAY') {
            return d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short' });
        }
        return d.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });
    };
}

/** Scroll so the latest bars fill the view with a little room on the right. */
function showLatestBars(chart, length, interval) {
    const last = length - 1;
    const visibleBars = interval === 'ONE_DAY' ? 160 : interval === 'ONE_HOUR' ? 90 : 120;
    chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, last - visibleBars), to: last + 5 });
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
            priceFormat: { type: 'price', precision: 2, minMove: 0.05 },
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
    if (kind === 'histogram') {
        return chart.addHistogramSeries({ color: '#22d3ee', priceFormat: { type: 'price', precision: 2, minMove: 0.01 } });
    }
    if (kind === 'mountain') {
        return chart.addAreaSeries({ lineColor: '#22d3ee', topColor: 'rgba(34,211,238,0.45)', bottomColor: 'rgba(34,211,238,0.06)', lineType: 1 });
    }
    if (kind === 'step') {
        return chart.addLineSeries({ color: '#22d3ee', lineWidth: 2, lineType: 2 });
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

function fmt(value) {
    return Number.isFinite(value) ? value.toFixed(2) : '--';
}

function formatHover(hover, chartType, holdDisplayMode = null, holdRanges = null) {
    if (!hover?.bar) return '';
    const when = new Date(Number(hover.time) * 1000).toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        hour12: false
    });
    const bar = hover.bar;
    if (Number.isFinite(bar.open)) {
        const tag = { heikin: 'HA', renko: 'Renko', linebreak: 'Line Break', pnf: 'P&F' }[chartType] || 'OHLC';
        const trueDir = candleDirection(bar) || 'neutral';
        const inHold = Array.isArray(holdRanges) && holdRanges.some(
            (r) => Number.isFinite(Number(r?.startTime))
                && Number(hover.time) >= Number(r.startTime)
                && (r.endTime == null || Number(hover.time) <= Number(r.endTime))
        );
        const holdNote = inHold
            ? (holdDisplayMode === 'PAINT_GREEN'
                ? `  [HOLD · True HA: ${trueDir.toUpperCase()}${trueDir === 'red' ? ' (painted green)' : ''}]`
                : `  [HOLD · True HA: ${trueDir.toUpperCase()}]`)
            : '';
        return `${when}  ${tag} ${fmt(bar.open)} / ${fmt(bar.high)} / ${fmt(bar.low)} / ${fmt(bar.close)}${holdNote}`;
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
