import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { useApi } from '../lib/apiContext';
import { useKeep, useRestored } from '../lib/keptState';
import { NumberField } from './NumberField';

// Settings the automation uses when an entry/exit rule is "Configured Indicator Signal".
// They are shared by every rule (stored server-side), and the chart's own indicator
// settings are separate (they only change what is drawn).
const FIELDS = {
    sma: {
        title: 'SMA',
        fields: [
            { label: 'Fast period', path: ['lines', 0, 'period'], min: 1 },
            { label: 'Slow period', path: ['lines', 1, 'period'], min: 1 },
            { label: 'Use slow line (else price vs fast)', path: ['lines', 1, 'enabled'], type: 'checkbox' }
        ]
    },
    ema: {
        title: 'EMA',
        fields: [
            { label: 'Fast period', path: ['lines', 0, 'period'], min: 1 },
            { label: 'Slow period', path: ['lines', 1, 'period'], min: 1 },
            { label: 'Use slow line (else price vs fast)', path: ['lines', 1, 'enabled'], type: 'checkbox' }
        ]
    },
    supertrend: {
        title: 'Supertrend',
        fields: [
            { label: 'ATR period', path: ['atrPeriod'], min: 1 },
            { label: 'Multiplier', path: ['multiplier'], min: 0.1, step: 0.1 }
        ]
    },
    rsi: {
        title: 'Relative Strength Index (RSI)',
        fields: [
            { label: 'Length', path: ['period'], min: 1 },
            { label: 'Overbought', path: ['overbought'], min: 50, max: 99 },
            { label: 'Oversold', path: ['oversold'], min: 1, max: 50 }
        ]
    },
    macd: {
        title: 'MACD',
        fields: [
            { label: 'Fast length', path: ['fastPeriod'], min: 1 },
            { label: 'Slow length', path: ['slowPeriod'], min: 1 },
            { label: 'Signal length', path: ['signalPeriod'], min: 1 }
        ]
    },
    hma: {
        title: 'Hull Moving Average',
        fields: [{ label: 'Length', path: ['period'], min: 1 }]
    },
    tema: {
        title: 'Triple EMA (TEMA)',
        fields: [{ label: 'Length', path: ['period'], min: 1 }]
    },
    obv: {
        title: 'On Balance Volume',
        note: 'Needs traded volume: works on option/futures/stock candles, not on index spot candles.',
        fields: [{ label: 'Signal EMA length', path: ['signalPeriod'], min: 1 }]
    },
    stochRsi: {
        title: 'Stochastic RSI',
        fields: [
            { label: 'K smoothing', path: ['kSmoothing'], min: 1, max: 50 },
            { label: 'D smoothing', path: ['dSmoothing'], min: 1, max: 50 },
            { label: 'RSI length', path: ['rsiPeriod'], min: 1 },
            { label: 'Stochastic length', path: ['stochPeriod'], min: 1 },
            { label: 'Overbought', path: ['overbought'], min: 50, max: 99 },
            { label: 'Oversold', path: ['oversold'], min: 1, max: 50 }
        ]
    },
    bb: {
        title: 'Bollinger Bands',
        fields: [
            { label: 'Length', path: ['period'], min: 1 },
            { label: 'Std deviation', path: ['stdDevMult'], min: 0.1, max: 10, step: 0.1 }
        ]
    },
    vwap: {
        title: 'VWAP',
        note: 'Resets every trading day and needs traded volume (not index spot candles). No inputs to set.',
        fields: []
    },
    ichimoku: {
        title: 'Ichimoku Cloud',
        fields: [
            { label: 'Conversion (Tenkan)', path: ['tenkanPeriod'], min: 1 },
            { label: 'Base (Kijun)', path: ['kijunPeriod'], min: 1 },
            { label: 'Leading Span B', path: ['senkouPeriod'], min: 1 },
            { label: 'Displacement', path: ['displacement'], min: 1, max: 100 }
        ]
    },
    stoch: {
        title: 'Stochastic',
        fields: [
            { label: '%K length', path: ['kPeriod'], min: 1 },
            { label: '%D smoothing', path: ['dPeriod'], min: 1 },
            { label: 'Overbought', path: ['overbought'], min: 50, max: 99 },
            { label: 'Oversold', path: ['oversold'], min: 1, max: 50 }
        ]
    },
    atr: {
        title: 'ATR (Average True Range)',
        note: 'Filter only: trades only when ATR is at least the minimum (in price points). 0 = any.',
        fields: [
            { label: 'Length', path: ['period'], min: 1 },
            { label: 'Minimum ATR (points)', path: ['minValue'], min: 0, step: 0.05 }
        ]
    },
    volume: {
        title: 'Volume',
        note: 'Filter only: the last completed candle\'s volume must be above its average. Needs traded volume.',
        fields: [{ label: 'Average length', path: ['avgPeriod'], min: 1 }]
    },
    psar: {
        title: 'Parabolic SAR',
        fields: [
            { label: 'Start', path: ['start'], min: 0.001, max: 1, step: 0.001 },
            { label: 'Increment', path: ['increment'], min: 0.001, max: 1, step: 0.001 },
            { label: 'Maximum', path: ['maximum'], min: 0.001, max: 1, step: 0.01 }
        ]
    }
};

// Indicators a rule can require before entering ("Trade only when ...").
export const FILTER_OPTIONS = [
    { value: 'supertrend', label: 'Supertrend', bull: 'green (uptrend)', bear: 'red (downtrend)' },
    { value: 'psar', label: 'Parabolic SAR', bull: 'dots below price', bear: 'dots above price' },
    { value: 'hma', label: 'Hull MA', bull: 'price above HMA', bear: 'price below HMA' },
    { value: 'tema', label: 'Triple EMA', bull: 'price above TEMA', bear: 'price below TEMA' },
    { value: 'ema', label: 'EMA', bull: 'fast above slow (or price above EMA)', bear: 'fast below slow (or price below EMA)' },
    { value: 'sma', label: 'SMA', bull: 'fast above slow (or price above SMA)', bear: 'fast below slow (or price below SMA)' },
    { value: 'rsi', label: 'RSI', bull: 'RSI above 50', bear: 'RSI below 50' },
    { value: 'macd', label: 'MACD', bull: 'MACD above signal', bear: 'MACD below signal' },
    { value: 'stochRsi', label: 'Stochastic RSI', bull: '%K above %D', bear: '%K below %D' },
    { value: 'obv', label: 'On Balance Volume', bull: 'OBV above its signal', bear: 'OBV below its signal' },
    { value: 'bb', label: 'Bollinger Bands', bull: 'price above middle band', bear: 'price below middle band' },
    { value: 'vwap', label: 'VWAP', bull: 'price above VWAP', bear: 'price below VWAP' },
    { value: 'ichimoku', label: 'Ichimoku Cloud', bull: 'price above the cloud', bear: 'price below the cloud' },
    { value: 'stoch', label: 'Stochastic', bull: '%K above %D', bear: '%K below %D' },
    { value: 'atr', label: 'ATR (volatility)', bull: 'ATR at least the minimum', bear: 'ATR at least the minimum' },
    { value: 'volume', label: 'Volume', bull: 'last candle volume above average', bear: 'last candle volume above average' }
];

/**
 * Period of the slow MA line when the automation crosses fast vs slow, else 0 (price vs fast).
 * Mirrors the backend: the slow line counts only when enabled and different from the fast one.
 */
function slowLinePeriod(cfg, fastDefault) {
    const lines = Array.isArray(cfg?.lines) ? cfg.lines : [];
    const fast = Number(lines[0]?.period || fastDefault);
    const slow = Number(lines[1]?.period || 50);
    return lines[1]?.enabled && slow !== fast ? slow : 0;
}

/** Chart override that draws `keys` with the automation's settings (same values the rule trades on). */
export function chartOverrideFromSettings(keys, s = {}) {
    if (!keys?.length) return null;
    const enabled = {};
    const params = {};
    for (const key of keys) {
        enabled[key] = true;
        if (key === 'supertrend') Object.assign(params, { stPeriod: s.supertrend?.atrPeriod ?? 10, stMult: s.supertrend?.multiplier ?? 3 });
        if (key === 'psar') Object.assign(params, { psarStart: s.psar?.start ?? 0.02, psarIncrement: s.psar?.increment ?? 0.02, psarMax: s.psar?.maximum ?? 0.2 });
        if (key === 'hma') params.hma = s.hma?.period ?? 9;
        if (key === 'tema') params.tema = s.tema?.period ?? 9;
        if (key === 'ema') Object.assign(params, { ema: s.ema?.lines?.[0]?.period ?? 21, ema2: slowLinePeriod(s.ema, 21) });
        if (key === 'sma') Object.assign(params, { sma: s.sma?.lines?.[0]?.period ?? 20, sma2: slowLinePeriod(s.sma, 20) });
        if (key === 'rsi') Object.assign(params, { rsi: s.rsi?.period ?? 14, rsiOverbought: s.rsi?.overbought ?? 70, rsiOversold: s.rsi?.oversold ?? 30 });
        if (key === 'macd') Object.assign(params, { macdFast: s.macd?.fastPeriod ?? 12, macdSlow: s.macd?.slowPeriod ?? 26, macdSignal: s.macd?.signalPeriod ?? 9 });
        if (key === 'obv') params.obvSignal = s.obv?.signalPeriod ?? 20;
        if (key === 'bb') Object.assign(params, { bbPeriod: s.bb?.period ?? 20, bbMult: s.bb?.stdDevMult ?? 2 });
        if (key === 'stoch') {
            Object.assign(params, {
                stochK: s.stoch?.kPeriod ?? 14,
                stochD: s.stoch?.dPeriod ?? 3,
                stochOverbought: s.stoch?.overbought ?? 80,
                stochOversold: s.stoch?.oversold ?? 20
            });
        }
        if (key === 'ichimoku') {
            Object.assign(params, {
                ichTenkan: s.ichimoku?.tenkanPeriod ?? 9,
                ichKijun: s.ichimoku?.kijunPeriod ?? 26,
                ichSenkou: s.ichimoku?.senkouPeriod ?? 52,
                ichDisplacement: s.ichimoku?.displacement ?? 26
            });
        }
        if (key === 'atr') params.atr = s.atr?.period ?? 14;
        if (key === 'stochRsi') {
            Object.assign(params, {
                srsiRsi: s.stochRsi?.rsiPeriod ?? 14,
                srsiStoch: s.stochRsi?.stochPeriod ?? 14,
                srsiK: s.stochRsi?.kSmoothing ?? 3,
                srsiD: s.stochRsi?.dSmoothing ?? 3,
                srsiOverbought: s.stochRsi?.overbought ?? 80,
                srsiOversold: s.stochRsi?.oversold ?? 20
            });
        }
    }
    return { enabled, params };
}

export function indicatorKeyForCondition(condition) {
    const c = String(condition || '').toUpperCase();
    if (c.startsWith('SMA_')) return 'sma';
    if (c.startsWith('EMA_')) return 'ema';
    if (c.startsWith('SUPERTREND_')) return 'supertrend';
    if (c.startsWith('RSI_')) return 'rsi';
    if (c.startsWith('MACD_')) return 'macd';
    if (c.startsWith('HMA_')) return 'hma';
    if (c.startsWith('TEMA_')) return 'tema';
    if (c.startsWith('OBV_')) return 'obv';
    if (c.startsWith('STOCHRSI_')) return 'stochRsi';
    if (c.startsWith('PSAR_')) return 'psar';
    if (c.startsWith('BB_')) return 'bb';
    if (c.startsWith('VWAP_')) return 'vwap';
    if (c.startsWith('ICHIMOKU_')) return 'ichimoku';
    if (c.startsWith('STOCH_')) return 'stoch';
    return null;
}

function getAt(obj, path) {
    return path.reduce((acc, key) => (acc == null ? acc : acc[key]), obj);
}

function setAt(obj, path, value) {
    const [head, ...rest] = path;
    const copy = Array.isArray(obj) ? [...obj] : { ...(obj || {}) };
    copy[head] = rest.length ? setAt(copy[head] ?? (typeof rest[0] === 'number' ? [] : {}), rest, value) : value;
    return copy;
}

/**
 * Editor for the indicator inputs the automation trades on. The parent's "Save Rule" calls
 * `ref.current.saveIfDirty()`, so edits here are never lost by saving only the rule.
 */
export const IndicatorSettingsEditor = forwardRef(function IndicatorSettingsEditor(
    { conditions = [], indicators = [], onSaved = null },
    ref
) {
    const { apiGet, apiPut } = useApi();
    const keys = useMemo(
        () => [...new Set([...conditions.map(indicatorKeyForCondition), ...indicators].filter(Boolean))],
        [conditions.join('|'), indicators.join('|')] // eslint-disable-line react-hooks/exhaustive-deps
    );
    // Edits that are not saved yet are still there after a refresh.
    const unsaved = useRestored('indicatorSettings');
    const [settings, setSettings] = useState(unsaved || null);
    const [dirty, setDirty] = useState(Boolean(unsaved));
    useKeep('indicatorSettings', dirty ? settings : null);
    const [message, setMessage] = useState(null);
    const [saving, setSaving] = useState(false);
    const dirtyRef = useRef(Boolean(unsaved));
    const settingsRef = useRef(null);
    settingsRef.current = settings;

    const markDirty = (value) => {
        dirtyRef.current = value;
        setDirty(value);
    };

    useEffect(() => {
        let active = true;
        apiGet('/api/indicators/settings')
            .then((res) => { if (active && !dirtyRef.current) setSettings(res?.data || {}); })
            .catch((error) => { if (active) setMessage({ type: 'error', text: error.message || 'Could not load indicator settings' }); });
        return () => { active = false; };
    }, []);

    const update = (key, path, value) => {
        setSettings((current) => ({ ...current, [key]: setAt(current?.[key], path, value) }));
        markDirty(true);
        setMessage(null);
    };

    const save = async ({ rethrow = false } = {}) => {
        const current = settingsRef.current;
        if (!current) return null;
        setSaving(true);
        try {
            // Re-read so indicators changed elsewhere are not overwritten (risk rules are
            // stored separately and never touched by this save).
            const latest = (await apiGet('/api/indicators/settings'))?.data || {};
            const merged = { ...latest };
            for (const key of keys) merged[key] = { ...(latest[key] || {}), ...(current[key] || {}) };
            merged.useLiveCandle = Boolean(current.useLiveCandle);
            const res = await apiPut('/api/indicators/settings', {
                settings: merged,
                summary: `Automation indicator settings: ${keys.join(', ')}`
            });
            const saved = res?.data || merged;
            setSettings(saved);
            onSaved?.(saved);
            markDirty(false);
            const warnings = (res?.warnings || []).filter((w) => !String(w).startsWith('risk.'));
            setMessage(warnings.length
                ? { type: 'warn', text: `Saved. Some values were out of range and reset: ${warnings.join('; ')}` }
                : { type: 'ok', text: 'Saved. The automation uses these values from the next candle.' });
            return saved;
        } catch (error) {
            setMessage({ type: 'error', text: error.message || 'Save failed' });
            if (rethrow) throw new Error(`Indicator settings not saved: ${error.message || 'save failed'}`);
            return null;
        } finally {
            setSaving(false);
        }
    };

    useImperativeHandle(ref, () => ({
        isDirty: () => Boolean(dirtyRef.current && keys.length),
        saveIfDirty: () => (dirtyRef.current && keys.length ? save({ rethrow: true }) : Promise.resolve(null))
    }));

    if (!keys.length) return null;

    return (
        <div className="space-y-3 rounded-lg border border-slate-800 bg-slate-950/50 p-3">
            <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-bold text-slate-300">
                    Indicator Settings (used by the automation)
                    {dirty && <span className="ml-2 font-normal text-amber-300">unsaved: "Save Rule" saves these too</span>}
                </h3>
                <button
                    type="button"
                    onClick={() => save()}
                    disabled={!dirty || saving || !settings}
                    className="rounded border border-cyan-500/40 px-3 py-1 text-[11px] font-semibold text-cyan-300 transition enabled:hover:bg-cyan-500/10 disabled:opacity-40"
                >
                    {saving ? 'Saving…' : 'Save settings'}
                </button>
            </div>
            {!settings && !message && <p className="text-[11px] text-slate-500">Loading…</p>}
            {settings && (
                <div className="space-y-1 rounded border border-slate-800 bg-slate-900/60 p-2">
                    <label className="flex items-center gap-2 text-[11px] font-semibold text-slate-300">
                        <input
                            type="checkbox"
                            checked={Boolean(settings.useLiveCandle)}
                            onChange={(event) => {
                                setSettings((current) => ({ ...current, useLiveCandle: event.target.checked }));
                                markDirty(true);
                                setMessage(null);
                            }}
                        />
                        Act on the live (forming) candle
                    </label>
                    <p className="text-[10px] text-slate-500">
                        {settings.useLiveCandle
                            ? 'On: the signal fires the moment the chart shows it, even mid-candle (it can still undo before the candle closes).'
                            : 'Off: the signal is checked only when the candle closes. A cross the chart shows mid-candle that undoes before the close is not traded.'}
                    </p>
                </div>
            )}
            {settings && keys.map((key) => {
                const spec = FIELDS[key];
                return (
                    <div key={key} className="space-y-2">
                        <p className="text-[11px] font-semibold text-slate-400">{spec.title}</p>
                        {spec.note && <p className="text-[10px] text-amber-300/80">{spec.note}</p>}
                        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                            {spec.fields.map((field) => {
                                const value = getAt(settings[key], field.path);
                                if (field.type === 'checkbox') {
                                    return (
                                        <label key={field.label} className="col-span-2 flex items-center gap-2 text-[11px] text-slate-400 sm:col-span-3">
                                            <input
                                                type="checkbox"
                                                checked={Boolean(value)}
                                                onChange={(event) => update(key, field.path, event.target.checked)}
                                            />
                                            {field.label}
                                        </label>
                                    );
                                }
                                return (
                                    <label key={field.label} className="block text-[11px] text-slate-400">{field.label}
                                        <NumberField
                                            min={field.min}
                                            max={field.max}
                                            step={field.step || 1}
                                            integer={!field.step}
                                            value={value}
                                            onChange={(next) => update(key, field.path, next)}
                                            className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                                        />
                                    </label>
                                );
                            })}
                        </div>
                    </div>
                );
            })}
            {message && (
                <p className={`text-[11px] ${message.type === 'error' ? 'text-rose-300' : message.type === 'warn' ? 'text-amber-300' : 'text-emerald-300'}`}>
                    {message.text}
                </p>
            )}
        </div>
    );
});
