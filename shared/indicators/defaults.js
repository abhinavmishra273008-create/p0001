export const INDICATOR_SOURCES = ['close', 'open', 'high', 'low', 'hl2', 'hlc3', 'ohlc4'];
export const INDICATOR_TIMEFRAMES = ['SAME', 'ONE_MINUTE', 'THREE_MINUTE', 'FIVE_MINUTE', 'FIFTEEN_MINUTE', 'ONE_HOUR', 'ONE_DAY'];
export const LINE_STYLES = ['solid', 'dashed', 'dotted'];

export const INDICATOR_BOUNDS = {
    period: { min: 2, max: 400, integer: true },
    multiplier: { min: 0.1, max: 20, integer: false },
    stdDevMult: { min: 0.1, max: 10, integer: false },
    overbought: { min: 50, max: 99, integer: false },
    oversold: { min: 1, max: 50, integer: false },
    displacement: { min: 1, max: 100, integer: true }
};

export const DEFAULT_INDICATOR_SETTINGS = {
    useLiveCandle: false,
    activePreset: 'Default',
    volume: {
        enabled: true,
        timeframe: 'SAME',
        source: 'close',
        color: '#10b981',
        lineStyle: 'solid'
    },
    sma: {
        enabled: false,
        timeframe: 'SAME',
        source: 'close',
        color: '#38bdf8',
        lineStyle: 'solid',
        lines: [
            { id: 'sma1', label: 'SMA Fast', period: 20, color: '#38bdf8', enabled: true },
            { id: 'sma2', label: 'SMA Slow', period: 50, color: '#818cf8', enabled: false }
        ]
    },
    ema: {
        enabled: false,
        timeframe: 'SAME',
        source: 'close',
        color: '#f59e0b',
        lineStyle: 'solid',
        lines: [
            { id: 'ema1', label: 'EMA Fast', period: 21, color: '#f59e0b', enabled: true },
            { id: 'ema2', label: 'EMA Slow', period: 50, color: '#fb7185', enabled: false }
        ]
    },
    bb: {
        enabled: false,
        timeframe: 'SAME',
        source: 'close',
        color: '#a78bfa',
        lineStyle: 'solid',
        period: 20,
        stdDevMult: 2,
        maType: 'SMA'
    },
    vwap: {
        enabled: false,
        timeframe: 'SAME',
        source: 'hlc3',
        color: '#e879f9',
        lineStyle: 'solid',
        sessionResetTime: '09:15',
        showBands: false,
        bandMult1: 1,
        bandMult2: 2
    },
    supertrend: {
        enabled: false,
        timeframe: 'SAME',
        source: 'hl2',
        color: '#22c55e',
        lineStyle: 'solid',
        atrPeriod: 10,
        multiplier: 3
    },
    ichimoku: {
        enabled: false,
        timeframe: 'SAME',
        source: 'close',
        color: '#38bdf8',
        lineStyle: 'solid',
        tenkanPeriod: 9,
        kijunPeriod: 26,
        senkouPeriod: 52,
        displacement: 26
    },
    rsi: {
        enabled: false,
        timeframe: 'SAME',
        source: 'close',
        color: '#fbbf24',
        lineStyle: 'solid',
        period: 14,
        overbought: 70,
        oversold: 30
    },
    macd: {
        enabled: false,
        timeframe: 'SAME',
        source: 'close',
        color: '#22d3ee',
        lineStyle: 'solid',
        fastPeriod: 12,
        slowPeriod: 26,
        signalPeriod: 9
    },
    stoch: {
        enabled: false,
        timeframe: 'SAME',
        source: 'close',
        color: '#67e8f9',
        lineStyle: 'solid',
        kPeriod: 14,
        dPeriod: 3,
        overbought: 80,
        oversold: 20
    },
    atr: {
        enabled: false,
        timeframe: 'SAME',
        source: 'close',
        color: '#94a3b8',
        lineStyle: 'solid',
        period: 14
    },
    obv: {
        enabled: false,
        timeframe: 'SAME',
        source: 'close',
        color: '#a3e635',
        lineStyle: 'solid'
    }
};

export function cloneDefaultIndicatorSettings() {
    return JSON.parse(JSON.stringify(DEFAULT_INDICATOR_SETTINGS));
}

function clampNum(val, { min, max, integer }, fallback, warnings, path) {
    const n = Number(val);
    if (!Number.isFinite(n) || n < min || n > max) {
        warnings.push(`${path} invalid (${val}); reverted to ${fallback}`);
        return fallback;
    }
    return integer ? Math.round(n) : n;
}

function validateCommon(raw, def, warnings, key) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
        enabled: typeof src.enabled === 'boolean' ? src.enabled : def.enabled,
        timeframe: INDICATOR_TIMEFRAMES.includes(src.timeframe) ? src.timeframe : def.timeframe,
        source: INDICATOR_SOURCES.includes(src.source) ? src.source : def.source,
        color: typeof src.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(src.color) ? src.color : def.color,
        lineStyle: LINE_STYLES.includes(src.lineStyle) ? src.lineStyle : def.lineStyle
    };
}

/**
 * Validates and sanitizes indicator settings, falling back safely to defaults on any invalid/missing field.
 */
export function sanitizeIndicatorSettings(input) {
    const defaults = cloneDefaultIndicatorSettings();
    const warnings = [];
    if (!input || typeof input !== 'object') {
        if (input !== undefined && input !== null) {
            warnings.push('Indicator settings object was invalid; reverted to defaults.');
        }
        return { settings: defaults, warnings };
    }

    const out = {
        useLiveCandle: typeof input.useLiveCandle === 'boolean' ? input.useLiveCandle : defaults.useLiveCandle,
        activePreset: typeof input.activePreset === 'string' && input.activePreset.trim() ? input.activePreset.trim() : defaults.activePreset
    };

    out.volume = validateCommon(input.volume, defaults.volume, warnings, 'volume');
    out.obv = validateCommon(input.obv, defaults.obv, warnings, 'obv');

    // Multi-line SMA & EMA
    for (const maKey of ['sma', 'ema']) {
        const def = defaults[maKey];
        const raw = input[maKey] || {};
        const common = validateCommon(raw, def, warnings, maKey);
        const rawLines = Array.isArray(raw.lines) && raw.lines.length > 0 ? raw.lines.slice(0, 6) : def.lines;
        const lines = rawLines.map((line, idx) => {
            const defLine = def.lines[idx] || def.lines[0];
            return {
                id: typeof line?.id === 'string' && line.id ? line.id : `${maKey}${idx + 1}`,
                label: typeof line?.label === 'string' && line.label ? line.label : `${maKey.toUpperCase()} ${idx + 1}`,
                period: clampNum(line?.period, INDICATOR_BOUNDS.period, defLine.period, warnings, `${maKey}.lines[${idx}].period`),
                color: typeof line?.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(line.color) ? line.color : defLine.color,
                enabled: typeof line?.enabled === 'boolean' ? line.enabled : defLine.enabled
            };
        });
        out[maKey] = { ...common, lines };
    }

    // Bollinger Bands
    {
        const def = defaults.bb;
        const raw = input.bb || {};
        out.bb = {
            ...validateCommon(raw, def, warnings, 'bb'),
            period: clampNum(raw.period, INDICATOR_BOUNDS.period, def.period, warnings, 'bb.period'),
            stdDevMult: clampNum(raw.stdDevMult, INDICATOR_BOUNDS.stdDevMult, def.stdDevMult, warnings, 'bb.stdDevMult'),
            maType: raw.maType === 'EMA' ? 'EMA' : 'SMA'
        };
    }

    // VWAP
    {
        const def = defaults.vwap;
        const raw = input.vwap || {};
        const resetValid = typeof raw.sessionResetTime === 'string' && /^\d{2}:\d{2}$/.test(raw.sessionResetTime);
        out.vwap = {
            ...validateCommon(raw, def, warnings, 'vwap'),
            sessionResetTime: resetValid ? raw.sessionResetTime : def.sessionResetTime,
            showBands: typeof raw.showBands === 'boolean' ? raw.showBands : def.showBands,
            bandMult1: clampNum(raw.bandMult1 ?? def.bandMult1, INDICATOR_BOUNDS.stdDevMult, def.bandMult1, warnings, 'vwap.bandMult1'),
            bandMult2: clampNum(raw.bandMult2 ?? def.bandMult2, INDICATOR_BOUNDS.stdDevMult, def.bandMult2, warnings, 'vwap.bandMult2')
        };
    }

    // Supertrend
    {
        const def = defaults.supertrend;
        const raw = input.supertrend || {};
        out.supertrend = {
            ...validateCommon(raw, def, warnings, 'supertrend'),
            atrPeriod: clampNum(raw.atrPeriod, INDICATOR_BOUNDS.period, def.atrPeriod, warnings, 'supertrend.atrPeriod'),
            multiplier: clampNum(raw.multiplier, INDICATOR_BOUNDS.multiplier, def.multiplier, warnings, 'supertrend.multiplier')
        };
    }

    // Ichimoku
    {
        const def = defaults.ichimoku;
        const raw = input.ichimoku || {};
        out.ichimoku = {
            ...validateCommon(raw, def, warnings, 'ichimoku'),
            tenkanPeriod: clampNum(raw.tenkanPeriod, INDICATOR_BOUNDS.period, def.tenkanPeriod, warnings, 'ichimoku.tenkanPeriod'),
            kijunPeriod: clampNum(raw.kijunPeriod, INDICATOR_BOUNDS.period, def.kijunPeriod, warnings, 'ichimoku.kijunPeriod'),
            senkouPeriod: clampNum(raw.senkouPeriod, INDICATOR_BOUNDS.period, def.senkouPeriod, warnings, 'ichimoku.senkouPeriod'),
            displacement: clampNum(raw.displacement, INDICATOR_BOUNDS.displacement, def.displacement, warnings, 'ichimoku.displacement')
        };
    }

    // RSI
    {
        const def = defaults.rsi;
        const raw = input.rsi || {};
        out.rsi = {
            ...validateCommon(raw, def, warnings, 'rsi'),
            period: clampNum(raw.period, INDICATOR_BOUNDS.period, def.period, warnings, 'rsi.period'),
            overbought: clampNum(raw.overbought, INDICATOR_BOUNDS.overbought, def.overbought, warnings, 'rsi.overbought'),
            oversold: clampNum(raw.oversold, INDICATOR_BOUNDS.oversold, def.oversold, warnings, 'rsi.oversold')
        };
    }

    // MACD
    {
        const def = defaults.macd;
        const raw = input.macd || {};
        out.macd = {
            ...validateCommon(raw, def, warnings, 'macd'),
            fastPeriod: clampNum(raw.fastPeriod, INDICATOR_BOUNDS.period, def.fastPeriod, warnings, 'macd.fastPeriod'),
            slowPeriod: clampNum(raw.slowPeriod, INDICATOR_BOUNDS.period, def.slowPeriod, warnings, 'macd.slowPeriod'),
            signalPeriod: clampNum(raw.signalPeriod, INDICATOR_BOUNDS.period, def.signalPeriod, warnings, 'macd.signalPeriod')
        };
    }

    // Stochastic
    {
        const def = defaults.stoch;
        const raw = input.stoch || {};
        out.stoch = {
            ...validateCommon(raw, def, warnings, 'stoch'),
            kPeriod: clampNum(raw.kPeriod, INDICATOR_BOUNDS.period, def.kPeriod, warnings, 'stoch.kPeriod'),
            dPeriod: clampNum(raw.dPeriod, INDICATOR_BOUNDS.period, def.dPeriod, warnings, 'stoch.dPeriod'),
            overbought: clampNum(raw.overbought, INDICATOR_BOUNDS.overbought, def.overbought, warnings, 'stoch.overbought'),
            oversold: clampNum(raw.oversold, INDICATOR_BOUNDS.oversold, def.oversold, warnings, 'stoch.oversold')
        };
    }

    // ATR
    {
        const def = defaults.atr;
        const raw = input.atr || {};
        out.atr = {
            ...validateCommon(raw, def, warnings, 'atr'),
            period: clampNum(raw.period, INDICATOR_BOUNDS.period, def.period, warnings, 'atr.period')
        };
    }

    return { settings: out, warnings };
}
