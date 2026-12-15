export const INDICATOR_SOURCES = ['close', 'open', 'high', 'low', 'hl2', 'hlc3', 'ohlc4'];
export const INDICATOR_TIMEFRAMES = ['SAME', 'ONE_MINUTE', 'TWO_MINUTE', 'THREE_MINUTE', 'FIVE_MINUTE', 'TEN_MINUTE', 'FIFTEEN_MINUTE', 'THIRTY_MINUTE', 'ONE_HOUR', 'ONE_DAY'];
export const LINE_STYLES = ['solid', 'dashed', 'dotted'];

export const INDICATOR_BOUNDS = {
    period: { min: 1, max: 400, integer: true },
    multiplier: { min: 0.1, max: 20, integer: false },
    stdDevMult: { min: 0.1, max: 10, integer: false },
    overbought: { min: 50, max: 99, integer: false },
    oversold: { min: 1, max: 50, integer: false },
    displacement: { min: 1, max: 100, integer: true },
    smoothing: { min: 1, max: 50, integer: true },
    sarStep: { min: 0.001, max: 1, integer: false }
};

export const DEFAULT_INDICATOR_SETTINGS = {
    useLiveCandle: false,
    activePreset: 'Default',
    volume: {
        enabled: true,
        timeframe: 'SAME',
        source: 'close',
        color: '#10b981',
        lineStyle: 'solid',
        avgPeriod: 20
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
        period: 14,
        minValue: 0
    },
    obv: {
        enabled: false,
        timeframe: 'SAME',
        source: 'close',
        color: '#a3e635',
        lineStyle: 'solid',
        signalPeriod: 20
    },
    hma: {
        enabled: false,
        timeframe: 'SAME',
        source: 'close',
        color: '#f472b6',
        lineStyle: 'solid',
        period: 9
    },
    tema: {
        enabled: false,
        timeframe: 'SAME',
        source: 'close',
        color: '#2dd4bf',
        lineStyle: 'solid',
        period: 9
    },
    psar: {
        enabled: false,
        timeframe: 'SAME',
        source: 'close',
        color: '#facc15',
        lineStyle: 'solid',
        start: 0.02,
        increment: 0.02,
        maximum: 0.2
    },
    stochRsi: {
        enabled: false,
        timeframe: 'SAME',
        source: 'close',
        color: '#c084fc',
        lineStyle: 'solid',
        rsiPeriod: 14,
        stochPeriod: 14,
        kSmoothing: 3,
        dSmoothing: 3,
        overbought: 80,
        oversold: 20
    },
    risk: {
        ctc_enabled: false,
        ctc_trigger_points: 10,
        ctc_lock_points: 0,
        sl_enabled: false,
        sl_points: 10,
        pl_enabled: false,
        pl_trigger_amount: 1000,
        pl_lock_amount: 1000,
        ue_enabled: false,
        ue_max_loss: 5000,
        ue_max_profit: 5000,
        ue_profit_mode: 'AMOUNT',
        csl_enabled: false,
        csl_max_count: 3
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

    out.volume = {
        ...validateCommon(input.volume, defaults.volume, warnings, 'volume'),
        avgPeriod: clampNum(input.volume?.avgPeriod ?? defaults.volume.avgPeriod, INDICATOR_BOUNDS.period, defaults.volume.avgPeriod, warnings, 'volume.avgPeriod')
    };
    out.obv = {
        ...validateCommon(input.obv, defaults.obv, warnings, 'obv'),
        signalPeriod: clampNum(input.obv?.signalPeriod ?? defaults.obv.signalPeriod, INDICATOR_BOUNDS.period, defaults.obv.signalPeriod, warnings, 'obv.signalPeriod')
    };

    // Hull MA and Triple EMA
    for (const key of ['hma', 'tema']) {
        const def = defaults[key];
        const raw = input[key] || {};
        out[key] = {
            ...validateCommon(raw, def, warnings, key),
            period: clampNum(raw.period ?? def.period, INDICATOR_BOUNDS.period, def.period, warnings, `${key}.period`)
        };
    }

    // Parabolic SAR
    {
        const def = defaults.psar;
        const raw = input.psar || {};
        const start = clampNum(raw.start ?? def.start, INDICATOR_BOUNDS.sarStep, def.start, warnings, 'psar.start');
        const increment = clampNum(raw.increment ?? def.increment, INDICATOR_BOUNDS.sarStep, def.increment, warnings, 'psar.increment');
        let maximum = clampNum(raw.maximum ?? def.maximum, INDICATOR_BOUNDS.sarStep, def.maximum, warnings, 'psar.maximum');
        if (maximum < start) {
            warnings.push('psar.maximum below start; raised to start');
            maximum = start;
        }
        out.psar = { ...validateCommon(raw, def, warnings, 'psar'), start, increment, maximum };
    }

    // Stochastic RSI
    {
        const def = defaults.stochRsi;
        const raw = input.stochRsi || {};
        out.stochRsi = {
            ...validateCommon(raw, def, warnings, 'stochRsi'),
            rsiPeriod: clampNum(raw.rsiPeriod ?? def.rsiPeriod, INDICATOR_BOUNDS.period, def.rsiPeriod, warnings, 'stochRsi.rsiPeriod'),
            stochPeriod: clampNum(raw.stochPeriod ?? def.stochPeriod, INDICATOR_BOUNDS.period, def.stochPeriod, warnings, 'stochRsi.stochPeriod'),
            kSmoothing: clampNum(raw.kSmoothing ?? def.kSmoothing, INDICATOR_BOUNDS.smoothing, def.kSmoothing, warnings, 'stochRsi.kSmoothing'),
            dSmoothing: clampNum(raw.dSmoothing ?? def.dSmoothing, INDICATOR_BOUNDS.smoothing, def.dSmoothing, warnings, 'stochRsi.dSmoothing'),
            overbought: clampNum(raw.overbought ?? def.overbought, INDICATOR_BOUNDS.overbought, def.overbought, warnings, 'stochRsi.overbought'),
            oversold: clampNum(raw.oversold ?? def.oversold, INDICATOR_BOUNDS.oversold, def.oversold, warnings, 'stochRsi.oversold')
        };
    }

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
            period: clampNum(raw.period, INDICATOR_BOUNDS.period, def.period, warnings, 'atr.period'),
            minValue: clampNum(raw.minValue ?? def.minValue, { min: 0, max: 1000000, integer: false }, def.minValue, warnings, 'atr.minValue')
        };
    }

    // Risk settings
    {
        const rawRisk = input.risk && typeof input.risk === 'object' ? input.risk : {};
        const defRisk = defaults.risk;
        const riskNumber = (key, fallback, allowZero = true) => {
            const n = Number(rawRisk[key]);
            if (!Number.isFinite(n) || n < 0 || (!allowZero && n <= 0)) {
                if (rawRisk[key] !== undefined) warnings.push(`risk.${key} invalid; reverted to ${fallback}`);
                return fallback;
            }
            return n;
        };
        out.risk = {
            ctc_enabled: typeof rawRisk.ctc_enabled === 'boolean' ? rawRisk.ctc_enabled : defRisk.ctc_enabled,
            ctc_trigger_points: riskNumber('ctc_trigger_points', defRisk.ctc_trigger_points, false),
            ctc_lock_points: riskNumber('ctc_lock_points', defRisk.ctc_lock_points, true),
            sl_enabled: typeof rawRisk.sl_enabled === 'boolean' ? rawRisk.sl_enabled : defRisk.sl_enabled,
            sl_points: riskNumber('sl_points', defRisk.sl_points, false),
            pl_enabled: typeof rawRisk.pl_enabled === 'boolean' ? rawRisk.pl_enabled : defRisk.pl_enabled,
            pl_trigger_amount: riskNumber('pl_trigger_amount', defRisk.pl_trigger_amount, false),
            pl_lock_amount: riskNumber('pl_lock_amount', defRisk.pl_lock_amount, true),
            ue_enabled: typeof rawRisk.ue_enabled === 'boolean' ? rawRisk.ue_enabled : defRisk.ue_enabled,
            ue_max_loss: riskNumber('ue_max_loss', defRisk.ue_max_loss, false),
            ue_max_profit: riskNumber('ue_max_profit', defRisk.ue_max_profit, true),
            ue_profit_mode: rawRisk.ue_profit_mode === 'PERCENT' ? 'PERCENT' : 'AMOUNT',
            csl_enabled: typeof rawRisk.csl_enabled === 'boolean' ? rawRisk.csl_enabled : defRisk.csl_enabled,
            csl_max_count: Math.max(1, Math.round(riskNumber('csl_max_count', defRisk.csl_max_count, false)))
        };
    }

    return { settings: out, warnings };
}
