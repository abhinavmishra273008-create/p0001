import { useEffect, useMemo, useRef, useState } from 'react';
import { apiDelete, apiGet, apiPost } from '../lib/api';
import { AutomationChart } from './AutomationChart';
import { UNDERLYING_KEY } from './OptionChain';
import { sameSymbol } from '../lib/symbols';
import { chartOverrideFromSettings, FILTER_OPTIONS, IndicatorSettingsEditor, indicatorKeyForCondition } from './IndicatorSettingsEditor';

const DEFAULT_RULE = {
    id: 'default',
    enabled: false,
    lots: 1,
    signalSource: 'CONTRACT',
    chartType: 'candle',
    symboltoken: '',
    exchange: 'NSE',
    tradingsymbol: '',
    timeframe: 'ONE_MINUTE',
    maxEntriesPerDay: 0,
    reentryDelaySec: 30,
    strikeSelection: {
        enabled: false,
        underlying: 'NIFTY',
        expiry: '',
        optionType: 'BOTH',
        mode: 'ATM_OFFSET',
        moneyness: 'ATM',
        targetDelta: 0.5,
        strikePrice: 0
    },
    schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' },
    entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0, indicatorCondition: 'SMA_CROSS_UP' },
    exitTrigger: { mode: 'CANDLE_RED_TICK_START', tickBufferPoints: 0, indicatorCondition: 'SMA_CROSS_DOWN' },
    // Every enabled filter must agree before the rule enters, e.g. Supertrend red -> no CE entry.
    entryFilters: [],
    // Renko / Line Break / Point & Figure settings (box size 0 = automatic)
    chartParams: { renkoBoxSize: 0, lineBreakLines: 3, pnfBoxSize: 0, pnfReversal: 3 }
};


const FALLBACK_UNDERLYINGS = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX'];

const INDEX_UNDERLYINGS = {
    'NIFTY 50': 'NIFTY',
    NIFTY: 'NIFTY',
    'NIFTY BANK': 'BANKNIFTY',
    BANKNIFTY: 'BANKNIFTY',
    'NIFTY FIN SERVICE': 'FINNIFTY',
    FINNIFTY: 'FINNIFTY',
    'NIFTY MID SELECT': 'MIDCPNIFTY',
    MIDCPNIFTY: 'MIDCPNIFTY',
    SENSEX: 'SENSEX'
};

/** F&O underlying for the symbol being viewed (e.g. RELIANCE-EQ -> RELIANCE), or ''. */
function underlyingFromSymbol(symbol, available) {
    const s = String(symbol || '').trim().toUpperCase();
    if (!s) return '';
    if (INDEX_UNDERLYINGS[s]) return INDEX_UNDERLYINGS[s];
    const base = s.replace(/-(EQ|BE|BZ)$/, '');
    if (available.includes(base)) return base;
    const contract = /^([A-Z&-]+?)\d{2}[A-Z]{3}/.exec(s);
    if (contract && available.includes(contract[1])) return contract[1];
    return '';
}

const STATE_TEXT = {
    WAITING_FOR_START_TIME: 'Waiting for start time',
    SCANNING_GREEN_ENTRY: 'Looking for entry',
    ENTERING: 'Entering',
    IN_POSITION: 'In position',
    EXITING: 'Exiting',
    NO_NEW_ENTRIES: 'No new entries',
    SQUARED_OFF: 'Squared off today',
    RISK_LOCKED: 'Risk locked',
    MAX_TRADES_DONE: 'Daily trade limit reached',
    DISABLED: 'Off'
};

const stateText = (state) => STATE_TEXT[state] || state || '—';

const MONEYNESS_OPTIONS = [
    'ITM5', 'ITM4', 'ITM3', 'ITM2', 'ITM1',
    'ATM',
    'OTM1', 'OTM2', 'OTM3', 'OTM4', 'OTM5'
];

const CHART_TYPE_OPTIONS = [
    { value: 'candle', label: 'Candle (Candlestick)' },
    { value: 'bar', label: 'OHLC Bars' },
    { value: 'heikin', label: 'Heikin Ashi' },
    { value: 'renko', label: 'Renko' },
    { value: 'linebreak', label: 'Line Break' },
    { value: 'pnf', label: 'Point & Figure' },
    { value: 'line', label: 'Line' },
    { value: 'area', label: 'Area' },
    { value: 'baseline', label: 'Baseline' },
    { value: 'histogram', label: 'Histogram' },
    { value: 'mountain', label: 'Mountain' },
    { value: 'step', label: 'Step Line' }
];

const ENTRY_INDICATOR_CONDITIONS = [
    { value: 'SMA_CROSS_UP', label: 'SMA Cross Up' },
    { value: 'EMA_CROSS_UP', label: 'EMA Cross Up' },
    { value: 'SUPERTREND_BUY', label: 'Supertrend Flip Bullish' },
    { value: 'RSI_OVERSOLD_CROSS_UP', label: 'RSI Crosses Above Oversold' },
    { value: 'MACD_CROSS_UP', label: 'MACD Cross Above Signal' },
    { value: 'HMA_CROSS_UP', label: 'Price Crosses Above Hull MA' },
    { value: 'TEMA_CROSS_UP', label: 'Price Crosses Above Triple EMA' },
    { value: 'OBV_CROSS_UP', label: 'OBV Crosses Above Its Signal (needs volume)' },
    { value: 'STOCHRSI_K_CROSS_UP', label: 'Stoch RSI %K Crosses Above %D' },
    { value: 'STOCHRSI_OVERSOLD_CROSS_UP', label: 'Stoch RSI %K Crosses Above Oversold' },
    { value: 'PSAR_BUY', label: 'Parabolic SAR Flips Below Price' },
    { value: 'BB_LOWER_CROSS_UP', label: 'Bollinger: Price Crosses Back Above Lower Band' },
    { value: 'BB_MIDDLE_CROSS_UP', label: 'Bollinger: Price Crosses Above Middle Band' },
    { value: 'BB_UPPER_BREAKOUT', label: 'Bollinger: Price Breaks Above Upper Band' },
    { value: 'VWAP_CROSS_UP', label: 'Price Crosses Above VWAP (needs volume)' },
    { value: 'ICHIMOKU_TK_CROSS_UP', label: 'Ichimoku: Tenkan Crosses Above Kijun' },
    { value: 'ICHIMOKU_CLOUD_BREAKOUT', label: 'Ichimoku: Price Breaks Above the Cloud' },
    { value: 'STOCH_K_CROSS_UP', label: 'Stochastic %K Crosses Above %D' },
    { value: 'STOCH_OVERSOLD_CROSS_UP', label: 'Stochastic %K Crosses Above Oversold' }
];

const EXIT_INDICATOR_CONDITIONS = [
    { value: 'SMA_CROSS_DOWN', label: 'SMA Cross Down' },
    { value: 'EMA_CROSS_DOWN', label: 'EMA Cross Down' },
    { value: 'SUPERTREND_SELL', label: 'Supertrend Flip Bearish' },
    { value: 'RSI_OVERBOUGHT_CROSS_DOWN', label: 'RSI Crosses Below Overbought' },
    { value: 'MACD_CROSS_DOWN', label: 'MACD Cross Below Signal' },
    { value: 'HMA_CROSS_DOWN', label: 'Price Crosses Below Hull MA' },
    { value: 'TEMA_CROSS_DOWN', label: 'Price Crosses Below Triple EMA' },
    { value: 'OBV_CROSS_DOWN', label: 'OBV Crosses Below Its Signal (needs volume)' },
    { value: 'STOCHRSI_K_CROSS_DOWN', label: 'Stoch RSI %K Crosses Below %D' },
    { value: 'STOCHRSI_OVERBOUGHT_CROSS_DOWN', label: 'Stoch RSI %K Crosses Below Overbought' },
    { value: 'PSAR_SELL', label: 'Parabolic SAR Flips Above Price' },
    { value: 'BB_UPPER_CROSS_DOWN', label: 'Bollinger: Price Crosses Back Below Upper Band' },
    { value: 'BB_MIDDLE_CROSS_DOWN', label: 'Bollinger: Price Crosses Below Middle Band' },
    { value: 'BB_LOWER_BREAKDOWN', label: 'Bollinger: Price Breaks Below Lower Band' },
    { value: 'VWAP_CROSS_DOWN', label: 'Price Crosses Below VWAP (needs volume)' },
    { value: 'ICHIMOKU_TK_CROSS_DOWN', label: 'Ichimoku: Tenkan Crosses Below Kijun' },
    { value: 'ICHIMOKU_CLOUD_BREAKDOWN', label: 'Ichimoku: Price Breaks Below the Cloud' },
    { value: 'STOCH_K_CROSS_DOWN', label: 'Stochastic %K Crosses Below %D' },
    { value: 'STOCH_OVERBOUGHT_CROSS_DOWN', label: 'Stochastic %K Crosses Below Overbought' }
];

const ENTRY_MODE_TEXT = {
    CANDLE_GREEN_TICK: 'green candle (live) entry',
    CANDLE_GREEN_CLOSE: 'green candle close entry',
    NOWICK_GREEN_TICK: 'no-wick green candle (live) entry',
    INDICATOR: 'indicator entry',
    IMMEDIATE: 'start-time entry'
};
const EXIT_MODE_TEXT = {
    CANDLE_RED_TICK_START: 'red candle (live) exit',
    CANDLE_RED_CLOSE: 'red candle close exit',
    NOWICK_RED_TICK: 'no-wick red candle (live) exit',
    INDICATOR: 'indicator exit',
    RISK_ONLY: 'risk/time exit'
};

/** e.g. "green candle (live) entry · red candle (live) exit" */
function modeSummary(rule) {
    const entry = ENTRY_MODE_TEXT[rule?.entryTrigger?.mode] || ENTRY_MODE_TEXT.CANDLE_GREEN_TICK;
    const exit = EXIT_MODE_TEXT[rule?.exitTrigger?.mode] || EXIT_MODE_TEXT.CANDLE_RED_TICK_START;
    return `${entry} · ${exit}`;
}

function scanningText(rule) {
    switch (rule?.entryTrigger?.mode) {
        case 'IMMEDIATE': return 'Entering at next live price (re-entry delay applies after an exit)';
        case 'CANDLE_GREEN_CLOSE': return 'Waiting for a 1-minute candle to close green';
        case 'NOWICK_GREEN_TICK': return 'Waiting for a live green candle with no wicks (open = low, close = high)';
        case 'INDICATOR': return 'Waiting for the entry indicator signal';
        default: return 'Waiting for a green 1-minute candle (enters on the live tick)';
    }
}

function holdText(rule) {
    const squareOff = `${rule?.schedule?.squareOffTime || '15:15'} square-off`;
    switch (rule?.exitTrigger?.mode) {
        case 'RISK_ONLY': return `hold until risk rules or ${squareOff}`;
        case 'CANDLE_RED_CLOSE': return `exits on a red candle close, risk rules or ${squareOff}`;
        case 'NOWICK_RED_TICK': return `exits on a live red candle with no wicks (open = high, close = low), risk rules or ${squareOff}`;
        case 'INDICATOR': return `exits on the indicator signal, risk rules or ${squareOff}`;
        default: return `exits on a red candle (live tick), risk rules or ${squareOff}`;
    }
}

function makeRuleId(prefix = 'rule') {
    const clean = String(prefix || 'rule').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'rule';
    return `${clean}-${Date.now().toString(36).slice(-4)}`;
}

function describeRule(item) {
    if (item?.strikeSelection?.enabled) {
        const s = item.strikeSelection;
        const strikePart = s.mode === 'DELTA'
            ? `Δ${s.targetDelta}`
            : (s.mode === 'EXACT_STRIKE' && s.strikePrice ? `${s.strikePrice}` : s.moneyness);
        const optLabel = s.optionType === 'BOTH' ? 'CE+PE' : s.optionType;
        return `${s.underlying} ${optLabel} (${strikePart})`;
    }
    return item?.tradingsymbol || item?.id || 'Unconfigured Rule';
}

const DEFAULT_RISK = {
    sl_enabled: false,
    sl_points: 10,
    ctc_enabled: false,
    ctc_trigger_points: 10,
    ctc_lock_points: 0,
    pl_enabled: false,
    pl_trigger_amount: 1000,
    pl_lock_amount: 500,
    ue_enabled: false,
    ue_max_loss: 5000,
    ue_max_profit: 5000,
    ue_profit_mode: 'AMOUNT',
    csl_enabled: false,
    csl_max_count: 3
};

const pts = (n) => Number(Number(n || 0).toFixed(2));
const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

/** Plain-language explanation of the 5 risk controls, with an example using the current values. */
function RiskGuide({ risk }) {
    const entry = 100;
    const qty = 75;
    const sl = pts(risk.sl_points);
    const trig = pts(risk.ctc_trigger_points);
    let lock = pts(risk.ctc_lock_points);
    if (trig > 0 && lock >= trig) lock = trig / 2;
    const plTrig = Number(risk.pl_trigger_amount || 0);
    const plLock = Number(risk.pl_lock_amount || 0);
    const profitUnit = risk.ue_profit_mode === 'PERCENT' ? `${risk.ue_max_profit}% of capital` : inr(risk.ue_max_profit);

    const items = [
        {
            title: '1. Stop Loss',
            on: risk.sl_enabled,
            what: 'Closes a trade when price moves the set number of points against your entry. This caps the loss on every single trade.',
            example: `Buy at ${entry}, SL ${sl} pts → exits if price falls to ${pts(entry - sl)} (loss ${inr(sl * qty)} on ${qty} qty). Counts as an "SL hit".`
        },
        {
            title: '2. Cost-to-Cost (CTC)',
            on: risk.ctc_enabled,
            what: 'Once the trade is in profit by "Activate at" points, the stop moves up to entry + "Move stop to" points. From then on a winning trade cannot turn into a loss. It replaces the stop loss for that trade and is not counted as an SL hit.',
            example: `Buy at ${entry}. When price reaches ${pts(entry + trig)}, the stop moves to ${pts(entry + lock)}${lock > 0 ? ` (locks ${inr(lock * qty)})` : ' (exact cost, no loss)'}. If price then falls back to ${pts(entry + lock)}, the trade exits.`
        },
        {
            title: '3. Profit Lock (₹ per trade)',
            on: risk.pl_enabled,
            what: 'Watches the rupee profit of each open trade. When it reaches "Trigger ₹" the lock arms; if the profit then drops back to "Lock ₹" or below, the trade exits and keeps that profit. Keep Lock lower than Trigger.',
            example: `Trigger ${inr(plTrig)}, Lock ${inr(plLock)}: profit touches ${inr(plTrig)} → armed; if it falls to ${inr(plLock)} the trade closes with about ${inr(plLock)} profit.`
        },
        {
            title: '4. Universal Exit (whole day)',
            on: risk.ue_enabled,
            what: "Watches the day's total P&L across all positions. When it reaches the max loss or the max profit, every open position is closed and trading stops for the rest of the day.",
            example: `Day P&L ≤ -${inr(risk.ue_max_loss)} or ≥ ${profitUnit} → exit everything and halt. Use "Unlock" to trade again the same day.`
        },
        {
            title: '5. Max SL Hits',
            on: risk.csl_enabled,
            what: 'Counts stop-loss exits in a row. When the count reaches the limit, no new trades are taken for the rest of the day. Open trades stay protected. A profit-lock exit resets the count; CTC exits do not change it.',
            example: `Limit ${risk.csl_max_count}: after ${risk.csl_max_count} SL hits in a row, automation stops entering until tomorrow (or "Unlock").`
        }
    ];

    return (
        <details className="rounded border border-slate-800 bg-slate-950/60 p-2.5">
            <summary className="cursor-pointer select-none text-[11px] font-bold text-cyan-300">
                What do these 5 risk controls do? (example with your numbers)
            </summary>
            <div className="mt-2 grid gap-2 md:grid-cols-2 lg:grid-cols-3">
                {items.map((item) => (
                    <div key={item.title} className="rounded border border-slate-800 bg-slate-900/60 p-2">
                        <div className="flex items-center justify-between gap-2">
                            <span className="font-bold text-slate-200">{item.title}</span>
                            <span className={`rounded px-1.5 py-0.5 text-[9px] font-bold ${item.on ? 'bg-emerald-500/20 text-emerald-300' : 'bg-slate-800 text-slate-500'}`}>
                                {item.on ? 'ON' : 'OFF'}
                            </span>
                        </div>
                        <p className="mt-1 text-[11px] leading-snug text-slate-400">{item.what}</p>
                        <p className="mt-1 text-[11px] leading-snug text-slate-300">{item.example}</p>
                    </div>
                ))}
                <div className="rounded border border-slate-800 bg-slate-900/60 p-2 text-[11px] leading-snug text-slate-400">
                    <span className="font-bold text-slate-200">Order they are checked on every price tick:</span> Stop Loss (or the CTC stop once active) → Cost-to-Cost → Profit Lock. Universal Exit is checked for the whole account at most once a second. The SL, CTC activation and profit-lock levels of an open automated trade are drawn on the Automated Chart.
                </div>
            </div>
        </details>
    );
}

export function AlgoAutomationPanel({
    selectedSymbol = '',
    preset = null,
    feedState = null,
    ticks = {},
    subscribeChart,
    unsubscribeChart,
    addCandleListener
}) {
    const [status, setStatus] = useState({ enabled: false, masterEnabled: false, activeRuleCount: 0, stopAll: false, ruleStates: {}, legContracts: {}, entriesToday: {}, risk: null, rules: [] });
    const [statusLoaded, setStatusLoaded] = useState(false);
    const [rule, setRule] = useState({ ...DEFAULT_RULE, tradingsymbol: selectedSymbol });
    const [riskForm, setRiskForm] = useState(DEFAULT_RISK);
    const [automationIndicatorSettings, setAutomationIndicatorSettings] = useState(null);
    const [underlyings, setUnderlyings] = useState(FALLBACK_UNDERLYINGS);
    const [underlyingQuery, setUnderlyingQuery] = useState('');
    const [expiries, setExpiries] = useState([]);
    const [suggestions, setSuggestions] = useState([]);
    const [resolvedStrike, setResolvedStrike] = useState(null);
    const [resolvedContracts, setResolvedContracts] = useState(null);
    const [resolvedSpot, setResolvedSpot] = useState(null);
    const [strikeError, setStrikeError] = useState('');
    const [resolvingStrike, setResolvingStrike] = useState(false);
    const [syncingMaster, setSyncingMaster] = useState(false);
    const [busy, setBusy] = useState(false);
    const [riskBusy, setRiskBusy] = useState(false);
    const [error, setError] = useState('');
    const [savedMsg, setSavedMsg] = useState('');
    const dirtyRef = useRef(false);
    const riskDirtyRef = useRef(false);
    const initializedRef = useRef(false);
    const appliedPresetRef = useRef(0);

    const applyStoredRule = (stored) => {
        if (!stored) return;
        setRule({
            ...DEFAULT_RULE,
            ...stored,
            strikeSelection: { ...DEFAULT_RULE.strikeSelection, ...(stored.strikeSelection || {}) },
            schedule: { ...DEFAULT_RULE.schedule, ...(stored.schedule || {}) },
            entryTrigger: { ...DEFAULT_RULE.entryTrigger, ...(stored.entryTrigger || {}) },
            exitTrigger: { ...DEFAULT_RULE.exitTrigger, ...(stored.exitTrigger || {}) }
        });
    };

    const loadUnderlyings = async () => {
        try {
            const res = await apiGet('/api/options/underlyings');
            if (res?.ok && Array.isArray(res.data) && res.data.length > 0) {
                setUnderlyings(res.data.map((u) => String(u).trim().toUpperCase()).filter(Boolean));
            }
        } catch {
            // Keep fallback list
        }
    };

    const refresh = async (forceSyncRuleId = null) => {
        try {
            const nextStatus = await apiGet('/api/algo/status');
            setStatus(nextStatus);
            setStatusLoaded(true);
            if (!riskDirtyRef.current && nextStatus?.risk?.settings) {
                setRiskForm((prev) => ({ ...prev, ...nextStatus.risk.settings }));
            }
            const rulesList = Array.isArray(nextStatus.rules) ? nextStatus.rules : [];
            if (forceSyncRuleId) {
                const match = rulesList.find((item) => item.id === forceSyncRuleId);
                if (match) {
                    applyStoredRule(match);
                    initializedRef.current = true;
                    dirtyRef.current = false;
                }
            } else if (!initializedRef.current && !dirtyRef.current && rulesList.length > 0) {
                const stored = rulesList.find((item) => item.enabled) || rulesList[0];
                applyStoredRule(stored);
                initializedRef.current = true;
                dirtyRef.current = false;
            }
        } catch {
            // Keep last known status visible.
        }
    };

    useEffect(() => {
        void loadUnderlyings();
        void refresh();
        const timer = setInterval(() => void refresh(null), 3000);
        return () => clearInterval(timer);
    }, []);

    // Instant real-time sync of Initial/Final trade markers & leg states over WebSocket
    useEffect(() => {
        if (!addCandleListener) return undefined;
        return addCandleListener((event) => {
            if (event?.type !== 'algo:status') return;
            setStatus((prev) => ({
                ...prev,
                enabled: event.enabled ?? prev.enabled,
                masterEnabled: event.masterEnabled ?? prev.masterEnabled,
                activeRuleCount: event.activeRuleCount ?? prev.activeRuleCount,
                stopAll: event.stopAll ?? prev.stopAll,
                ruleStates: event.ruleStates || prev.ruleStates,
                legContracts: event.legContracts || prev.legContracts,
                spotInstruments: event.spotInstruments || prev.spotInstruments,
                entriesToday: event.entriesToday || prev.entriesToday,
                tradeLog: Array.isArray(event.tradeLog) ? event.tradeLog : prev.tradeLog,
                activeEntries: event.activeEntries || prev.activeEntries,
                risk: event.risk || prev.risk
            }));
        });
    }, [addCandleListener]);

    // Apply incoming preset from Option Chain or Trading Panel ("⚡ Automate")
    useEffect(() => {
        // Wait for the saved rules: a preset applied against an empty list
        // would reuse the id 'default' and overwrite an existing rule.
        if (!preset?.key || !statusLoaded || appliedPresetRef.current === preset.key) return;
        appliedPresetRef.current = preset.key;
        dirtyRef.current = true;
        initializedRef.current = true;
        setError('');
        setSavedMsg('');

        const rulesList = Array.isArray(status.rules) ? status.rules : [];
        if (preset.mode === 'OPTION') {
            const targetOptionType = preset.optionType || 'BOTH';
            const existing = rulesList.find((r) => (
                r.strikeSelection?.enabled
                && r.strikeSelection.underlying === preset.underlying
                && r.strikeSelection.optionType === targetOptionType
            ));
            if (existing) {
                applyStoredRule({
                    ...existing,
                    tradingsymbol: preset.symbol || existing.tradingsymbol,
                    symboltoken: preset.token || existing.symboltoken,
                    exchange: preset.exchange || existing.exchange || 'NFO',
                    strikeSelection: {
                        ...existing.strikeSelection,
                        enabled: true,
                        underlying: preset.underlying,
                        expiry: preset.expiry || existing.strikeSelection.expiry || '',
                        optionType: targetOptionType,
                        ...(preset.strikePrice ? { mode: 'EXACT_STRIKE', strikePrice: Number(preset.strikePrice) } : {})
                    }
                });
            } else {
                const useId = rulesList.length === 0 ? 'default' : makeRuleId(`${preset.underlying}-${targetOptionType.toLowerCase()}`);
                setRule({
                    ...DEFAULT_RULE,
                    id: useId,
                    tradingsymbol: preset.symbol || '',
                    symboltoken: preset.token || '',
                    exchange: preset.exchange || 'NFO',
                    strikeSelection: {
                        ...DEFAULT_RULE.strikeSelection,
                        enabled: true,
                        underlying: preset.underlying || 'NIFTY',
                        expiry: preset.expiry || '',
                        optionType: targetOptionType,
                        mode: preset.strikePrice ? 'EXACT_STRIKE' : 'ATM_OFFSET',
                        strikePrice: Number(preset.strikePrice || 0),
                        moneyness: 'ATM'
                    }
                });
            }
        } else if (preset.tradingsymbol) {
            const sym = String(preset.tradingsymbol).toUpperCase();
            const existing = rulesList.find((r) => !r.strikeSelection?.enabled && r.tradingsymbol === sym);
            if (existing) {
                applyStoredRule(existing);
            } else {
                const useId = rulesList.length === 0 ? 'default' : makeRuleId(sym);
                setRule({
                    ...DEFAULT_RULE,
                    id: useId,
                    tradingsymbol: sym,
                    symboltoken: '',
                    strikeSelection: { ...DEFAULT_RULE.strikeSelection, enabled: false }
                });
            }
        }
    }, [preset, statusLoaded, status.rules]);

    useEffect(() => {
        if (selectedSymbol && !dirtyRef.current && !rule.tradingsymbol && !rule.strikeSelection?.enabled) {
            setRule((current) => ({ ...current, tradingsymbol: selectedSymbol }));
        }
    }, [selectedSymbol, rule.tradingsymbol, rule.strikeSelection?.enabled]);

    // Load available expiries for selected F&O underlying
    useEffect(() => {
        const target = rule.strikeSelection?.underlying;
        if (!rule.strikeSelection?.enabled || !target) {
            setExpiries([]);
            return undefined;
        }
        let active = true;
        void apiGet(`/api/options/expiries?underlying=${encodeURIComponent(target)}`).then((res) => {
            if (!active) return;
            const list = Array.isArray(res?.data) ? res.data : [];
            setExpiries(list);
        }).catch(() => {
            if (active) setExpiries([]);
        });
        return () => { active = false; };
    }, [rule.strikeSelection?.enabled, rule.strikeSelection?.underlying]);

    useEffect(() => {
        if (rule.strikeSelection?.enabled) {
            setSuggestions([]);
            return undefined;
        }
        const query = rule.tradingsymbol.trim();
        if (!dirtyRef.current || query.length < 2) {
            setSuggestions([]);
            return undefined;
        }
        const timer = setTimeout(async () => {
            try {
                const res = await apiGet(`/api/instruments/search?q=${encodeURIComponent(query)}`);
                setSuggestions(Array.isArray(res?.data) ? res.data.slice(0, 8) : []);
            } catch {
                setSuggestions([]);
            }
        }, 250);
        return () => clearTimeout(timer);
    }, [rule.tradingsymbol, rule.strikeSelection?.enabled]);

    const resolveStrikePreview = async (strikeSel = rule.strikeSelection) => {
        if (!strikeSel?.enabled) {
            setResolvedStrike(null);
            setResolvedContracts(null);
            setResolvedSpot(null);
            setStrikeError('');
            return;
        }
        setResolvingStrike(true);
        setStrikeError('');
        try {
            const res = await apiPost('/api/algo/resolve-strike', {
                underlying: strikeSel.underlying,
                expiry: strikeSel.expiry || undefined,
                optionType: strikeSel.optionType,
                mode: strikeSel.mode,
                moneyness: strikeSel.moneyness,
                targetDelta: Number(strikeSel.targetDelta || 0.5),
                strikePrice: Number(strikeSel.strikePrice || 0)
            });
            setResolvedStrike(res?.contract || null);
            setResolvedContracts(res?.contracts || null);
            setResolvedSpot(res?.spotInstrument || null);
        } catch (err) {
            setResolvedStrike(null);
            setResolvedContracts(null);
            setResolvedSpot(null);
            setStrikeError(err instanceof Error ? err.message : 'Unable to resolve strike');
        } finally {
            setResolvingStrike(false);
        }
    };

    useEffect(() => {
        if (!rule.strikeSelection?.enabled) {
            setResolvedStrike(null);
            setResolvedContracts(null);
            setResolvedSpot(null);
            setStrikeError('');
            return undefined;
        }
        const timer = setTimeout(() => {
            void resolveStrikePreview(rule.strikeSelection);
        }, 200);
        return () => clearTimeout(timer);
    }, [
        rule.strikeSelection?.enabled,
        rule.strikeSelection?.underlying,
        rule.strikeSelection?.expiry,
        rule.strikeSelection?.optionType,
        rule.strikeSelection?.mode,
        rule.strikeSelection?.moneyness,
        rule.strikeSelection?.targetDelta,
        rule.strikeSelection?.strikePrice
    ]);

    const riskSettings = status.risk?.settings || {};
    const maxLossRemaining = riskSettings.ue_enabled
        ? Math.max(0, Number(riskSettings.ue_max_loss || 0) - Math.abs(Math.min(0, Number(status.risk?.dayPnl || 0))))
        : null;
    const masterOn = Boolean(status.masterEnabled ?? status.enabled);
    const savedRule = (Array.isArray(status.rules) ? status.rules : []).find((item) => item.id === rule.id) || null;
    const currentState = status.ruleStates?.[rule.id] || (savedRule?.enabled && masterOn ? 'WAITING_FOR_START_TIME' : 'DISABLED');
    const ruleIsActive = Boolean(savedRule?.enabled) && masterOn && !status.stopAll;

    // The automation's indicator settings (what the rule actually trades on), for the chart.
    useEffect(() => {
        let active = true;
        apiGet('/api/indicators/settings')
            .then((res) => { if (active) setAutomationIndicatorSettings(res?.data || {}); })
            .catch(() => {});
        return () => { active = false; };
    }, []);

    const activeFilterKeys = useMemo(
        () => (rule.entryFilters || []).filter((f) => f.enabled !== false).map((f) => f.indicator),
        [rule.entryFilters]
    );

    // Like the chart type, the automation chart shows the indicators this rule uses:
    // its entry filters and its indicator entry/exit conditions.
    const chartIndicatorOverride = useMemo(() => {
        const keys = new Set(activeFilterKeys);
        if (rule.entryTrigger?.mode === 'INDICATOR') keys.add(indicatorKeyForCondition(rule.entryTrigger.indicatorCondition));
        if (rule.exitTrigger?.mode === 'INDICATOR') keys.add(indicatorKeyForCondition(rule.exitTrigger.indicatorCondition));
        keys.delete(null);
        const base = chartOverrideFromSettings([...keys], automationIndicatorSettings || {}) || { enabled: {}, params: {} };
        // Renko / Line Break / P&F on the automation chart use this rule's own settings.
        const cp = { ...DEFAULT_RULE.chartParams, ...(rule.chartParams || {}) };
        return {
            enabled: base.enabled,
            params: { ...base.params, renkoBox: cp.renkoBoxSize, lbLines: cp.lineBreakLines, pnfBox: cp.pnfBoxSize, pnfReversal: cp.pnfReversal }
        };
    }, [activeFilterKeys, rule.entryTrigger, rule.exitTrigger, rule.chartParams, automationIndicatorSettings]);

    const ruleTrades = useMemo(() => {
        const all = Array.isArray(status.tradeLog) ? status.tradeLog : [];
        const byRule = all.filter((t) => t.ruleId === rule.id);
        return byRule.length > 0 || savedRule ? byRule : all;
    }, [status.tradeLog, rule.id, savedRule]);

    // Always display the exact strike contract(s) (Call CE, Put PE, or Both CE+PE) currently chosen,
    // plus any open held contract (if different from preview) and the underlying Spot.
    const chartInstruments = useMemo(() => {
        const list = [];
        const entries = status.activeEntries || {};
        const toPosition = (entry) => (
            entry ? { quantity: entry.quantity, entryPrice: entry.entryPrice, enteredAt: entry.enteredAt } : null
        );

        const addOptionLeg = (type, chosenContract, savedContract, entry) => {
            const savedMatchesUnderlying = savedRule
                && String(savedRule.strikeSelection?.underlying || '').toUpperCase()
                    === String(rule.strikeSelection?.underlying || '').toUpperCase();
            // A saved, unedited rule shows the contract the backend is trading right now
            // (it re-picks the ATM strike as the spot moves); the preview is only for edits.
            const liveContract = savedMatchesUnderlying && !dirtyRef.current ? savedContract : null;
            const contract = liveContract || chosenContract;
            const chosenSym = contract?.symbol || entry?.symbol || '';
            if (!chosenSym) return;

            const entryMatchesChosen = Boolean(entry?.symbol && sameSymbol(entry.symbol, chosenSym));
            const strikeNum = Number(contract?.strike || 0);
            const pillTitle = type === 'CE' ? 'CALL (CE)' : 'PUT (PE)';
            const pillDetail = strikeNum > 0
                ? `${rule.strikeSelection.underlying} ${strikeNum} ${type}`
                : chosenSym;

            list.push({
                key: type,
                label: `${pillTitle} · ${pillDetail}`,
                symbol: chosenSym,
                token: String(contract?.token || (entryMatchesChosen ? entry?.token : '') || ''),
                exchange: contract?.exchange || (entryMatchesChosen ? entry?.exchange : '') || 'NFO',
                optionType: type,
                strike: strikeNum || null,
                expiry: contract?.expiry || rule.strikeSelection.expiry || '',
                moneyness: contract?.moneyness || '',
                delta: contract?.delta,
                lotSize: contract?.lotSize || 1,
                underlying: rule.strikeSelection.underlying,
                position: entryMatchesChosen ? toPosition(entry) : null
            });

            if (entry?.symbol && !entryMatchesChosen) {
                list.push({
                    key: `HELD_${type}`,
                    label: `Held ${type} · ${entry.symbol}`,
                    symbol: entry.symbol,
                    token: String(entry.token || ''),
                    exchange: entry.exchange || 'NFO',
                    optionType: type,
                    position: toPosition(entry)
                });
            }
        };

        if (rule.strikeSelection?.enabled) {
            const legs = status.legContracts?.[rule.id] || {};
            if (rule.strikeSelection.optionType === 'BOTH') {
                addOptionLeg('CE', resolvedContracts?.CE, legs.CE, entries[`${rule.id}:CE`]);
                addOptionLeg('PE', resolvedContracts?.PE, legs.PE, entries[`${rule.id}:PE`]);
            } else {
                const type = rule.strikeSelection.optionType === 'PE' ? 'PE' : 'CE';
                const previewSingle = resolvedContracts?.[type]
                    || (resolvedStrike?.optionType === type ? resolvedStrike : null);
                addOptionLeg(type, previewSingle, legs[type], entries[rule.id]);
            }
            const savedSpot = status.spotInstruments?.[rule.id];
            const spot = resolvedSpot?.symbol ? resolvedSpot : savedSpot;
            if (spot?.symbol) {
                list.push({
                    key: 'SPOT',
                    label: `Spot · ${rule.strikeSelection.underlying}`,
                    symbol: spot.symbol,
                    token: String(spot.token || ''),
                    exchange: spot.exchange || 'NSE',
                    underlying: rule.strikeSelection.underlying,
                    position: null
                });
            }
        } else if (rule.tradingsymbol) {
            const entry = entries[rule.id];
            const chosenSym = rule.tradingsymbol.trim().toUpperCase();
            const entryMatches = Boolean(entry?.symbol && sameSymbol(entry.symbol, chosenSym));
            const inferredOptType = /^(?:[A-Z&-]+)\d{2}[A-Z0-9]+(CE|PE)$/.exec(chosenSym)?.[1] || null;
            list.push({
                key: 'DIRECT',
                label: chosenSym,
                symbol: chosenSym,
                token: String(rule.symboltoken || (entryMatches ? entry?.token : '') || ''),
                exchange: rule.exchange || (entryMatches ? entry?.exchange : '') || 'NSE',
                optionType: inferredOptType,
                position: entryMatches ? toPosition(entry) : null
            });
            if (entry?.symbol && !entryMatches) {
                list.push({
                    key: 'HELD_DIRECT',
                    label: `Held · ${entry.symbol}`,
                    symbol: entry.symbol,
                    token: String(entry.token || ''),
                    exchange: entry.exchange || 'NSE',
                    position: toPosition(entry)
                });
            }
        }
        return list;
    }, [
        rule.id,
        rule.tradingsymbol,
        rule.symboltoken,
        rule.exchange,
        rule.strikeSelection,
        savedRule,
        status.activeEntries,
        status.legContracts,
        status.spotInstruments,
        resolvedContracts,
        resolvedStrike,
        resolvedSpot
    ]);

    const stateLabel = useMemo(() => {
        if (status.stopAll) return 'Paused — Global Stop All is active';
        if (!savedRule) return 'Not saved yet';
        if (!masterOn) return 'Paused — Automation master is OFF';
        if (!savedRule.enabled) return 'This rule is OFF';
        const exitText = holdText(savedRule);
        if (currentState === 'WAITING_FOR_START_TIME') return `Waiting for ${savedRule.schedule?.startTime} IST`;
        if (currentState === 'NO_NEW_ENTRIES') return `No new entries after ${savedRule.schedule?.noNewEntryAfter} IST`;
        if (currentState === 'SCANNING_GREEN_ENTRY') return scanningText(savedRule);
        if (currentState === 'ENTERING') return 'Entering position';
        if (currentState === 'IN_POSITION') return `In position — ${exitText}`;
        if (currentState === 'EXITING') return 'Exiting position';
        if (currentState === 'RISK_LOCKED') {
            return status.risk?.halted
                ? `Stopped by risk: ${status.risk?.haltReason || 'halt'} — use Unlock & Resume`
                : 'Locked after manual exit — switch the rule OFF and ON to resume';
        }
        if (currentState === 'MAX_TRADES_DONE') return `Daily trade limit (${savedRule.maxEntriesPerDay}) reached`;
        if (currentState === 'SQUARED_OFF') return 'Squared off for today';
        return stateText(currentState);
    }, [status.stopAll, savedRule, masterOn, currentState, status.risk?.halted, status.risk?.haltReason]);

    const updateRuleField = (updater) => {
        dirtyRef.current = true;
        setSavedMsg('');
        setRule(updater);
    };

    const updateStrikeField = (patch) => {
        updateRuleField((current) => ({
            ...current,
            strikeSelection: {
                ...DEFAULT_RULE.strikeSelection,
                ...(current.strikeSelection || {}),
                ...patch
            }
        }));
    };

    const handleSyncInstruments = async () => {
        setSyncingMaster(true);
        setError('');
        setSavedMsg('');
        try {
            const res = await apiPost('/api/instruments/refresh', {});
            await loadUnderlyings();
            setSavedMsg(`Synced ${Number(res?.totalSymbols || 0).toLocaleString('en-IN')} symbols & ${res?.optionUnderlyings || 0} F&O underlyings (including latest IPOs).`);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to refresh instruments');
        } finally {
            setSyncingMaster(false);
        }
    };

    const saveRiskSettings = async (silent = false) => {
        setRiskBusy(true);
        if (!silent) {
            setError('');
            setSavedMsg('');
        }
        try {
            const res = await apiPost('/api/risk/settings', { risk: riskForm });
            if (res?.risk) {
                setRiskForm((prev) => ({ ...prev, ...res.risk }));
            }
            riskDirtyRef.current = false;
            if (!silent) {
                setSavedMsg('Risk management rules saved & active simultaneously on all automated/open positions');
                await refresh(null);
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to save risk settings');
            throw err;
        } finally {
            setRiskBusy(false);
        }
    };

    const updateRiskField = (key, value) => {
        riskDirtyRef.current = true;
        setSavedMsg('');
        setRiskForm((prev) => ({ ...prev, [key]: value }));
    };

    const unlockRiskHalt = async () => {
        setRiskBusy(true);
        setError('');
        setSavedMsg('');
        try {
            await apiPost('/api/risk/reset-day', {});
            setSavedMsg('Risk halt unlocked — automation & trading resumed');
            await refresh(null);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to unlock risk halt');
        } finally {
            setRiskBusy(false);
        }
    };

    const emergencyExitAll = async () => {
        setRiskBusy(true);
        setError('');
        setSavedMsg('');
        try {
            await apiPost('/api/risk/exit-all', {});
            setSavedMsg('Emergency exit dispatched for all tracked risk positions');
            await refresh(null);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to exit positions');
        } finally {
            setRiskBusy(false);
        }
    };

    const save = async (overrideEnabled = null) => {
        setBusy(true);
        setError('');
        setSavedMsg('');
        try {
            if (riskDirtyRef.current) {
                await saveRiskSettings(true);
            }
            // "Save Rule" keeps the rule's own switch; only "Save & Enable" turns it on.
            const shouldEnable = overrideEnabled !== null ? overrideEnabled : Boolean(savedRule?.enabled ?? rule.enabled);
            const payload = { ...rule, enabled: shouldEnable };
            const res = await apiPost('/api/algo/rules', payload);
            if (res?.rule) applyStoredRule(res.rule);
            dirtyRef.current = false;
            initializedRef.current = true;
            setSuggestions([]);
            setSavedMsg(`Rule & Risk synced (${describeRule(res?.rule || payload)})`);
            await refresh(res?.rule?.id || rule.id);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to save automation rule');
        } finally {
            setBusy(false);
        }
    };

    const toggleMaster = async () => {
        const nextEnabled = !masterOn;
        setBusy(true);
        setError('');
        setSavedMsg('');
        try {
            if (riskDirtyRef.current) {
                await saveRiskSettings(true);
            }
            const rulesList = Array.isArray(status.rules) ? status.rules : [];
            // Turning ON with an unsaved/edited rule on screen: save it (switched on) first.
            if (nextEnabled && (rulesList.length === 0 || dirtyRef.current)) {
                if (!rule.strikeSelection?.enabled && !rule.tradingsymbol?.trim() && !rule.symboltoken?.trim()) {
                    throw new Error('Select any stock/IPO symbol or enable Option Strike Selection before turning Automation ON.');
                }
                const saved = await apiPost('/api/algo/rules', { ...rule, enabled: true });
                if (saved?.rule) applyStoredRule(saved.rule);
                dirtyRef.current = false;
                initializedRef.current = true;
            }
            const res = await apiPost('/api/algo/master', { enabled: nextEnabled });
            if (nextEnabled) {
                const count = Number(res?.activeRuleCount || 0);
                setSavedMsg(count > 0
                    ? `Automation ON — ${count} rule(s) running. Each runs from its start time until risk rules or square-off close it.`
                    : 'Automation ON, but no rule is switched on. Switch a rule ON below.');
            } else {
                setSavedMsg('Automation OFF — no new entries. Open positions stay protected by risk rules and are squared off at the set time.');
            }
            await refresh(rule.id);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to toggle automation');
        } finally {
            setBusy(false);
        }
    };

    const toggleSingleRule = async (item) => {
        setBusy(true);
        setError('');
        setSavedMsg('');
        try {
            const res = await apiPost('/api/algo/rules', { ...item, enabled: !item.enabled });
            const label = describeRule(res?.rule || item);
            setSavedMsg(!item.enabled
                ? `${label} switched ON${masterOn ? '' : ' — turn the Automation master ON to start it'}`
                : `${label} switched OFF`);
            if (item.id === rule.id) dirtyRef.current = false;
            await refresh(item.id === rule.id ? item.id : null);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to toggle rule');
        } finally {
            setBusy(false);
        }
    };

    const resumeStopAll = async () => {
        setBusy(true);
        setError('');
        try {
            await apiPost('/api/trading/stop-all', { stop: false });
            await refresh(null);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to resume trading');
        } finally {
            setBusy(false);
        }
    };

    const removeSingleRule = async (item) => {
        const id = item.id;
        const position = Object.keys(status.activeEntries || {}).some((key) => key === id || key.startsWith(`${id}:`));
        const warning = position
            ? `Delete "${describeRule(item)}"?\n\nIt has an OPEN position. Deleting the rule stops automation managing it (risk rules still apply).`
            : `Delete "${describeRule(item)}"? This cannot be undone.`;
        if (!window.confirm(warning)) return;
        setBusy(true);
        setError('');
        try {
            await apiDelete(`/api/algo/rules/${encodeURIComponent(id)}`);
            if (rule.id === id) {
                dirtyRef.current = false;
                setRule({ ...DEFAULT_RULE, id: 'default', tradingsymbol: selectedSymbol });
            }
            await refresh(null);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to delete rule');
        } finally {
            setBusy(false);
        }
    };

    const startNewRule = () => {
        dirtyRef.current = true;
        setError('');
        setSavedMsg('');
        setRule({
            ...DEFAULT_RULE,
            id: makeRuleId('rule'),
            tradingsymbol: ''
        });
    };

    const switchToOptionMode = () => {
        if (rule.strikeSelection?.enabled) return;
        // Start from the symbol being viewed instead of always NIFTY.
        let lastUsed = '';
        try { lastUsed = String(localStorage.getItem(UNDERLYING_KEY) || '').toUpperCase(); } catch { /* no storage */ }
        const derived = underlyingFromSymbol(rule.tradingsymbol || selectedSymbol, underlyings)
            || (lastUsed && underlyings.includes(lastUsed) ? lastUsed : null);
        updateStrikeField({ enabled: true, ...(derived ? { underlying: derived, expiry: '' } : {}) });
    };

    const savedRules = Array.isArray(status.rules) ? status.rules : [];

    return (
        <section className="panel space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
                <div>
                    <h2 className="text-sm font-bold text-slate-100">Algo Automation (All Stocks, IPOs &amp; Option Chain)</h2>
                    <p className="text-[11px] text-slate-500">Multi-symbol automation for NSE/BSE stocks, newly listed IPOs, and all F&amp;O Option Chain underlyings</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        disabled={syncingMaster}
                        onClick={handleSyncInstruments}
                        className="rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 px-3 py-2 text-xs font-semibold text-cyan-300 disabled:opacity-50"
                        title="Refresh latest Angel One Scrip Master for newly listed IPOs & F&O contracts"
                    >
                        {syncingMaster ? 'Syncing...' : '↻ Sync IPOs & Symbols'}
                    </button>
                    <button
                        type="button"
                        onClick={startNewRule}
                        className="rounded-lg border border-cyan-500/40 bg-cyan-500/15 hover:bg-cyan-500/25 px-3 py-2 text-xs font-bold text-cyan-300"
                    >
                        + Add Symbol / Option Rule
                    </button>
                    <button
                        type="button"
                        disabled={busy}
                        onClick={toggleMaster}
                        title={masterOn ? 'Turn OFF: no new entries on any rule (rules keep their own ON/OFF)' : 'Turn ON: run every rule that is switched ON'}
                        className={`flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-bold disabled:opacity-50 ${masterOn ? 'bg-emerald-500 text-slate-950' : 'bg-slate-800 text-slate-300'}`}
                    >
                        <span className={`inline-block h-2 w-2 rounded-full ${masterOn ? 'bg-slate-950' : 'bg-slate-500'}`} />
                        {masterOn
                            ? `Automation ON · ${Number(status.activeRuleCount || 0)} running`
                            : 'Automation OFF'}
                    </button>
                </div>
            </div>

            {status.stopAll && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-950/30 px-3 py-2 text-xs text-amber-200">
                    <span>Global STOP ALL is active — automation places no orders until trading is resumed.</span>
                    <button
                        type="button"
                        disabled={busy}
                        onClick={() => void resumeStopAll()}
                        className="rounded bg-amber-500 px-2.5 py-1 text-[11px] font-bold text-slate-950 disabled:opacity-50"
                    >
                        Resume Trading
                    </button>
                </div>
            )}

            {error && <p className="rounded-lg border border-rose-500/30 bg-rose-950/30 px-3 py-2 text-xs text-rose-300">{error}</p>}
            {savedMsg && <p className="rounded-lg border border-emerald-500/30 bg-emerald-950/30 px-3 py-2 text-xs text-emerald-300">{savedMsg}</p>}

            {/* Active / Saved Multi-Symbol Rules List */}
            {savedRules.length > 0 && (
                <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                    <div className="flex items-center justify-between text-xs">
                        <span className="font-bold text-slate-200">Configured Automation Rules ({savedRules.length})</span>
                        <span className="text-[11px] text-slate-400">
                            {masterOn ? 'Click a rule to edit; ON/OFF switches that rule only' : 'Master is OFF — rules marked ON start when it is turned ON'}
                        </span>
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                        {savedRules.map((item) => {
                            const rState = status.ruleStates?.[item.id] || (item.enabled && masterOn ? 'WAITING_FOR_START_TIME' : 'DISABLED');
                            const isDual = Boolean(item.strikeSelection?.enabled && item.strikeSelection.optionType === 'BOTH');
                            const ceLegState = isDual ? (status.ruleStates?.[`${item.id}:CE`] || rState) : null;
                            const peLegState = isDual ? (status.ruleStates?.[`${item.id}:PE`] || rState) : null;
                            const isSelected = item.id === rule.id;
                            const trades = isDual
                                ? Number(status.entriesToday?.[`${item.id}:CE`] || 0) + Number(status.entriesToday?.[`${item.id}:PE`] || 0)
                                : Number(status.entriesToday?.[item.id] || 0);
                            const modeText = modeSummary(item);
                            const stateSummary = !item.enabled
                                ? 'Off'
                                : !masterOn
                                    ? 'Paused (master OFF)'
                                    : isDual ? `CE: ${stateText(ceLegState)} | PE: ${stateText(peLegState)}` : stateText(rState);
                            return (
                                <div
                                    key={item.id}
                                    className={`flex items-center justify-between gap-2 rounded-lg border p-2.5 text-xs ${
                                        isSelected ? 'border-cyan-500/60 bg-cyan-950/25' : 'border-slate-800 bg-slate-900/60'
                                    }`}
                                >
                                    <button
                                        type="button"
                                        onClick={() => {
                                            dirtyRef.current = false;
                                            applyStoredRule(item);
                                        }}
                                        className="min-w-0 flex-1 text-left"
                                    >
                                        <div className="truncate font-bold text-slate-100">{describeRule(item)}</div>
                                        <div className="mt-0.5 truncate text-[10px] text-slate-400">
                                            {item.lots || 1} lot(s) · {modeText} · trades today {trades}{item.maxEntriesPerDay ? `/${item.maxEntriesPerDay}` : ''}
                                        </div>
                                        <div className={`mt-0.5 truncate text-[10px] font-semibold ${item.enabled && masterOn ? 'text-cyan-300' : 'text-slate-500'}`}>
                                            {stateSummary}
                                        </div>
                                    </button>
                                    <div className="flex items-center gap-1">
                                        <button
                                            type="button"
                                            disabled={busy}
                                            onClick={() => void toggleSingleRule(item)}
                                            title={item.enabled ? 'Switch this rule OFF' : 'Switch this rule ON'}
                                            className={`rounded px-2 py-1 text-[10px] font-bold disabled:opacity-50 ${
                                                item.enabled
                                                    ? (masterOn ? 'bg-emerald-500 text-slate-950' : 'bg-emerald-900 text-emerald-300')
                                                    : 'bg-slate-800 text-slate-400'
                                            }`}
                                        >
                                            {item.enabled ? 'ON' : 'OFF'}
                                        </button>
                                        <button
                                            type="button"
                                            disabled={busy}
                                            onClick={() => void removeSingleRule(item)}
                                            className="rounded bg-slate-800 hover:bg-rose-950 px-1.5 py-1 text-[10px] text-rose-300"
                                            title="Delete rule"
                                            aria-label={`Delete rule ${describeRule(item)}`}
                                        >
                                            ✕
                                        </button>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}

            {/* Live chart of the exact chosen strike(s) / instrument with Initial & Final markings */}
            <AutomationChart
                instruments={chartInstruments}
                defaultInterval={rule.timeframe || 'ONE_MINUTE'}
                chartType={rule.chartType || 'candle'}
                indicatorOverride={chartIndicatorOverride}
                trades={ruleTrades}
                risk={status.risk}
                schedule={rule.schedule}
                resolving={resolvingStrike}
                feedState={feedState}
                ticks={ticks}
                subscribeChart={subscribeChart}
                unsubscribeChart={unsubscribeChart}
                addCandleListener={addCandleListener}
            />

            {/* Simultaneous Risk Management Engine Under Automation */}
            <div className="space-y-3 rounded-lg border border-cyan-500/30 bg-cyan-950/15 p-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-cyan-500/20 pb-2">
                    <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold text-cyan-300">Simultaneous Risk Management (Runs Live With Automation)</span>
                        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold border ${
                            status.risk?.halted
                                ? 'border-rose-500/40 bg-rose-500/20 text-rose-300'
                                : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                        }`}>
                            {status.risk?.halted ? `HALTED: ${status.risk.haltReason}` : 'ACTIVE & PROTECTING LIVE TICKS'}
                        </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                        {status.risk?.halted && (
                            <button
                                type="button"
                                disabled={riskBusy}
                                onClick={() => void unlockRiskHalt()}
                                className="rounded bg-amber-500 hover:bg-amber-400 px-2.5 py-1 text-[11px] font-bold text-slate-950 disabled:opacity-50"
                            >
                                Unlock &amp; Resume
                            </button>
                        )}
                        {(status.risk?.positions?.length || 0) > 0 && (
                            <button
                                type="button"
                                disabled={riskBusy}
                                onClick={() => void emergencyExitAll()}
                                className="rounded bg-rose-500 hover:bg-rose-400 px-2.5 py-1 text-[11px] font-bold text-slate-950 disabled:opacity-50"
                            >
                                Exit All ({status.risk.positions.length})
                            </button>
                        )}
                        <button
                            type="button"
                            disabled={riskBusy}
                            onClick={() => void saveRiskSettings(false)}
                            className="rounded bg-cyan-500 hover:bg-cyan-400 px-3 py-1 text-[11px] font-bold text-slate-950 disabled:opacity-50"
                        >
                            {riskBusy ? 'Syncing...' : 'Save & Apply Risk Rules'}
                        </button>
                    </div>
                </div>

                {/* Live Summary Metrics */}
                <div className="grid gap-2 sm:grid-cols-4">
                    <div className="rounded border border-slate-800 bg-slate-950/60 p-2">
                        <span className="text-[11px] text-slate-400">Live Day P&amp;L</span>
                        <div className={`mt-0.5 font-bold ${Number(status.risk?.dayPnl || 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                            ₹{Number(status.risk?.dayPnl || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </div>
                    </div>
                    <div className="rounded border border-slate-800 bg-slate-950/60 p-2">
                        <span className="text-[11px] text-slate-400">Max Daily Loss Remaining</span>
                        <div className="mt-0.5 font-bold text-slate-200">
                            {maxLossRemaining == null ? 'Not enabled' : `₹${maxLossRemaining.toLocaleString('en-IN')}`}
                        </div>
                    </div>
                    <div className="rounded border border-slate-800 bg-slate-950/60 p-2">
                        <span className="text-[11px] text-slate-400">Active Stop Loss / CTC</span>
                        <div className="mt-0.5 font-bold text-slate-200">
                            {riskForm.sl_enabled ? `SL ${riskForm.sl_points} pts` : 'SL Off'}
                            {' · '}
                            {riskForm.ctc_enabled
                                ? `CTC at +${riskForm.ctc_trigger_points} → stop ${Number(riskForm.ctc_lock_points || 0) > 0 ? `+${riskForm.ctc_lock_points}` : 'at cost'}`
                                : 'CTC Off'}
                        </div>
                    </div>
                    <div className="rounded border border-slate-800 bg-slate-950/60 p-2">
                        <span className="text-[11px] text-slate-400">Consecutive SL Hits</span>
                        <div className="mt-0.5 font-bold text-slate-200">
                            {Number(status.risk?.consecutiveSlHits || 0)}
                            {riskForm.csl_enabled ? ` / ${riskForm.csl_max_count} max` : ' (limit off)'}
                        </div>
                    </div>
                </div>

                {/* All 5 Risk Controls Directly Under Automation */}
                <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-5">
                    <div className="rounded border border-slate-800 bg-slate-950/70 p-2.5 space-y-1.5">
                        <label className="flex items-center gap-2 font-semibold text-slate-200">
                            <input
                                type="checkbox"
                                checked={Boolean(riskForm.sl_enabled)}
                                onChange={(e) => updateRiskField('sl_enabled', e.target.checked)}
                                className="accent-cyan-500"
                            />
                            Stop Loss (pts)
                        </label>
                        <input
                            type="number"
                            min="0"
                            step="0.5"
                            value={riskForm.sl_points ?? 0}
                            onChange={(e) => updateRiskField('sl_points', Math.max(0, Number(e.target.value) || 0))}
                            className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                        />
                    </div>

                    <div className="rounded border border-slate-800 bg-slate-950/70 p-2.5 space-y-1.5">
                        <label className="flex items-center gap-2 font-semibold text-slate-200">
                            <input
                                type="checkbox"
                                checked={Boolean(riskForm.ctc_enabled)}
                                onChange={(e) => updateRiskField('ctc_enabled', e.target.checked)}
                                className="accent-cyan-500"
                            />
                            Cost-to-Cost (pts)
                        </label>
                        <div className="grid grid-cols-2 gap-1">
                            <label className="block text-[10px] text-slate-500">Activate at +
                                <input
                                    type="number"
                                    min="0"
                                    step="0.5"
                                    title="Price must move this many points in your favour before cost-to-cost starts"
                                    value={riskForm.ctc_trigger_points ?? 0}
                                    onChange={(e) => updateRiskField('ctc_trigger_points', Math.max(0, Number(e.target.value) || 0))}
                                    className="w-full rounded border border-slate-700 bg-slate-950 px-1.5 py-1 text-slate-100"
                                />
                            </label>
                            <label className="block text-[10px] text-slate-500">Move stop to +
                                <input
                                    type="number"
                                    min="0"
                                    step="0.5"
                                    title="Where the stop moves once active: 0 = exact entry (cost), 2 = entry + 2 points"
                                    value={riskForm.ctc_lock_points ?? 0}
                                    onChange={(e) => updateRiskField('ctc_lock_points', Math.max(0, Number(e.target.value) || 0))}
                                    className="w-full rounded border border-slate-700 bg-slate-950 px-1.5 py-1 text-slate-100"
                                />
                            </label>
                        </div>
                        {Number(riskForm.ctc_lock_points || 0) >= Number(riskForm.ctc_trigger_points || 0) && Number(riskForm.ctc_trigger_points || 0) > 0 && (
                            <div className="text-[10px] text-amber-300">"Move stop to" must be below "Activate at"; it will be capped at half the trigger.</div>
                        )}
                    </div>

                    <div className="rounded border border-slate-800 bg-slate-950/70 p-2.5 space-y-1.5">
                        <label className="flex items-center gap-2 font-semibold text-slate-200">
                            <input
                                type="checkbox"
                                checked={Boolean(riskForm.pl_enabled)}
                                onChange={(e) => updateRiskField('pl_enabled', e.target.checked)}
                                className="accent-cyan-500"
                            />
                            Profit Lock (₹)
                        </label>
                        <div className="grid grid-cols-2 gap-1">
                            <input
                                type="number"
                                min="0"
                                title="Trigger Profit (₹)"
                                placeholder="Trigger"
                                value={riskForm.pl_trigger_amount ?? 0}
                                onChange={(e) => updateRiskField('pl_trigger_amount', Math.max(0, Number(e.target.value) || 0))}
                                className="w-full rounded border border-slate-700 bg-slate-950 px-1.5 py-1 text-slate-100"
                            />
                            <input
                                type="number"
                                min="0"
                                title="Lock Floor (₹)"
                                placeholder="Lock"
                                value={riskForm.pl_lock_amount ?? 0}
                                onChange={(e) => updateRiskField('pl_lock_amount', Math.max(0, Number(e.target.value) || 0))}
                                className="w-full rounded border border-slate-700 bg-slate-950 px-1.5 py-1 text-slate-100"
                            />
                        </div>
                        <div className="text-[10px] text-slate-500">Trigger ₹ / Lock ₹</div>
                    </div>

                    <div className="rounded border border-slate-800 bg-slate-950/70 p-2.5 space-y-1.5">
                        <div className="flex items-center justify-between gap-1">
                            <label className="flex items-center gap-1.5 font-semibold text-slate-200">
                                <input
                                    type="checkbox"
                                    checked={Boolean(riskForm.ue_enabled)}
                                    onChange={(e) => updateRiskField('ue_enabled', e.target.checked)}
                                    className="accent-cyan-500"
                                />
                                Universal Exit
                            </label>
                            <span className="inline-flex rounded border border-slate-700 bg-slate-900 overflow-hidden">
                                <button
                                    type="button"
                                    onClick={() => updateRiskField('ue_profit_mode', 'AMOUNT')}
                                    className={`px-1.5 py-0.5 text-[10px] font-bold ${riskForm.ue_profit_mode !== 'PERCENT' ? 'bg-cyan-500 text-slate-950' : 'text-slate-400'}`}
                                >
                                    ₹
                                </button>
                                <button
                                    type="button"
                                    onClick={() => updateRiskField('ue_profit_mode', 'PERCENT')}
                                    className={`px-1.5 py-0.5 text-[10px] font-bold ${riskForm.ue_profit_mode === 'PERCENT' ? 'bg-cyan-500 text-slate-950' : 'text-slate-400'}`}
                                >
                                    %
                                </button>
                            </span>
                        </div>
                        <div className="grid grid-cols-2 gap-1">
                            <input
                                type="number"
                                min="0"
                                title="Max Daily Loss (₹)"
                                value={riskForm.ue_max_loss ?? 0}
                                onChange={(e) => updateRiskField('ue_max_loss', Math.max(0, Number(e.target.value) || 0))}
                                className="w-full rounded border border-slate-700 bg-slate-950 px-1.5 py-1 text-slate-100"
                            />
                            <input
                                type="number"
                                min="0"
                                step={riskForm.ue_profit_mode === 'PERCENT' ? '0.1' : '1'}
                                title={`Max Daily Profit (${riskForm.ue_profit_mode === 'PERCENT' ? '%' : '₹'})`}
                                value={riskForm.ue_max_profit ?? 0}
                                onChange={(e) => updateRiskField('ue_max_profit', Math.max(0, Number(e.target.value) || 0))}
                                className="w-full rounded border border-slate-700 bg-slate-950 px-1.5 py-1 text-slate-100"
                            />
                        </div>
                        <div className="text-[10px] text-slate-500">Max Loss ₹ / Profit {riskForm.ue_profit_mode === 'PERCENT' ? '%' : '₹'}</div>
                    </div>

                    <div className="rounded border border-slate-800 bg-slate-950/70 p-2.5 space-y-1.5">
                        <label className="flex items-center gap-2 font-semibold text-slate-200">
                            <input
                                type="checkbox"
                                checked={Boolean(riskForm.csl_enabled)}
                                onChange={(e) => updateRiskField('csl_enabled', e.target.checked)}
                                className="accent-cyan-500"
                            />
                            Max SL Hits
                        </label>
                        <input
                            type="number"
                            min="1"
                            step="1"
                            value={riskForm.csl_max_count ?? 3}
                            onChange={(e) => updateRiskField('csl_max_count', Math.max(1, parseInt(e.target.value, 10) || 1))}
                            className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                        />
                    </div>
                </div>

                <RiskGuide risk={riskForm} />

                {/* Live Protected Open Positions Monitor */}
                {(status.risk?.positions?.length || 0) > 0 && (
                    <div className="overflow-x-auto rounded border border-slate-800 bg-slate-950/80 p-2">
                        <div className="mb-1.5 text-[11px] font-bold text-slate-300">
                            Live Positions Under Simultaneous Risk + Algo Protection ({status.risk.positions.length})
                        </div>
                        <table className="w-full text-left text-[11px]">
                            <thead>
                                <tr className="border-b border-slate-800 text-slate-400">
                                    <th className="py-1 pr-2">Symbol</th>
                                    <th className="py-1 pr-2">Side / Qty</th>
                                    <th className="py-1 pr-2">Entry</th>
                                    <th className="py-1 pr-2">LTP</th>
                                    <th className="py-1 pr-2">Active SL</th>
                                    <th className="py-1 pr-2">Protection</th>
                                    <th className="py-1 text-right">Live P&amp;L</th>
                                </tr>
                            </thead>
                            <tbody>
                                {status.risk.positions.map((pos) => (
                                    <tr key={pos.symbol} className="border-b border-slate-900 last:border-0">
                                        <td className="py-1 pr-2 font-bold text-slate-100">{pos.symbol}</td>
                                        <td className="py-1 pr-2 text-slate-300">{pos.side} · {pos.quantity}</td>
                                        <td className="py-1 pr-2 text-slate-300">₹{Number(pos.entryPrice || 0).toFixed(2)}</td>
                                        <td className="py-1 pr-2 text-cyan-300">₹{Number(pos.lastLtp || pos.entryPrice || 0).toFixed(2)}</td>
                                        <td className="py-1 pr-2 text-amber-300">{pos.stopLoss != null ? `₹${Number(pos.stopLoss).toFixed(2)}` : '—'}</td>
                                        <td className="py-1 pr-2">
                                            <span className="inline-flex gap-1">
                                                {pos.ctcArmed && <span className="rounded bg-cyan-500/20 px-1.5 py-0.5 text-[10px] text-cyan-300">CTC Armed</span>}
                                                {pos.profitLockArmed && <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] text-emerald-300">Profit Locked</span>}
                                                {!pos.ctcArmed && !pos.profitLockArmed && <span className="text-slate-500">Monitoring</span>}
                                            </span>
                                        </td>
                                        <td className={`py-1 text-right font-bold ${Number(pos.pnl || 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                                            ₹{Number(pos.pnl || 0).toFixed(2)}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>

            {/* Strike Selection & Symbol/IPO Setup */}
            <div className="space-y-3 rounded-lg border border-slate-800 bg-slate-950/50 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-bold text-slate-200">
                        Instrument Mode — Editing: <span className="text-cyan-300">{describeRule(rule)}</span>
                    </h3>
                    <div className="flex rounded-lg border border-slate-700 bg-slate-900 p-0.5 text-[11px]">
                        <button
                            type="button"
                            onClick={() => updateStrikeField({ enabled: false })}
                            className={`rounded-md px-2.5 py-1 font-semibold ${!rule.strikeSelection?.enabled ? 'bg-cyan-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'}`}
                        >
                            Stocks / IPOs / Direct F&amp;O
                        </button>
                        <button
                            type="button"
                            onClick={switchToOptionMode}
                            className={`rounded-md px-2.5 py-1 font-semibold ${rule.strikeSelection?.enabled ? 'bg-cyan-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'}`}
                        >
                            Option Chain Strike (CE / PE)
                        </button>
                    </div>
                </div>

                {rule.strikeSelection?.enabled ? (
                    <div className="space-y-3">
                        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                            <div className="block text-[11px] text-slate-400">F&amp;O Underlying ({underlyings.length})
                                <select
                                    value={underlyings.includes(rule.strikeSelection.underlying) ? rule.strikeSelection.underlying : ''}
                                    onChange={(e) => updateStrikeField({ underlying: e.target.value, expiry: '' })}
                                    className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                                >
                                    {!underlyings.includes(rule.strikeSelection.underlying) && rule.strikeSelection.underlying && (
                                        <option value={rule.strikeSelection.underlying}>{rule.strikeSelection.underlying}</option>
                                    )}
                                    {underlyings.map((u) => (
                                        <option key={u} value={u}>{u}</option>
                                    ))}
                                </select>
                                <input
                                    type="text"
                                    list="algo-underlyings-list"
                                    value={underlyingQuery}
                                    onChange={(e) => {
                                        const val = e.target.value.toUpperCase();
                                        setUnderlyingQuery(val);
                                        if (underlyings.includes(val)) {
                                            updateStrikeField({ underlying: val, expiry: '' });
                                            setUnderlyingQuery('');
                                        }
                                    }}
                                    placeholder="Quick filter e.g. SBIN, RELIANCE..."
                                    className="mt-1 w-full rounded border border-slate-800 bg-slate-900 px-2 py-1 text-[10px] text-slate-200 uppercase"
                                />
                                <datalist id="algo-underlyings-list">
                                    {underlyings.map((u) => (
                                        <option key={u} value={u} />
                                    ))}
                                </datalist>
                            </div>

                            <label className="block text-[11px] text-slate-400">Expiry Date
                                <select
                                    value={rule.strikeSelection.expiry || ''}
                                    onChange={(e) => updateStrikeField({ expiry: e.target.value })}
                                    className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                                >
                                    <option value="">Nearest Active Expiry</option>
                                    {expiries.map((exp) => (
                                        <option key={exp} value={exp}>{exp}</option>
                                    ))}
                                </select>
                            </label>

                            <div className="block text-[11px] text-slate-400">Option Type (Simultaneous Call &amp; Put / Single)
                                <div className="mt-1 grid grid-cols-3 gap-1">
                                    <button
                                        type="button"
                                        onClick={() => updateStrikeField({ optionType: 'BOTH' })}
                                        className={`rounded border px-2 py-1.5 text-xs font-bold ${rule.strikeSelection.optionType === 'BOTH' ? 'border-cyan-400 bg-cyan-500/20 text-cyan-200' : 'border-slate-700 bg-slate-950 text-slate-400'}`}
                                    >
                                        BOTH (CE+PE)
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => updateStrikeField({ optionType: 'CE' })}
                                        className={`rounded border px-2 py-1.5 text-xs font-bold ${rule.strikeSelection.optionType === 'CE' ? 'border-emerald-500 bg-emerald-500/20 text-emerald-300' : 'border-slate-700 bg-slate-950 text-slate-400'}`}
                                    >
                                        CE (Call)
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => updateStrikeField({ optionType: 'PE' })}
                                        className={`rounded border px-2 py-1.5 text-xs font-bold ${rule.strikeSelection.optionType === 'PE' ? 'border-rose-500 bg-rose-500/20 text-rose-300' : 'border-slate-700 bg-slate-950 text-slate-400'}`}
                                    >
                                        PE (Put)
                                    </button>
                                </div>
                            </div>

                            <label className="block text-[11px] text-slate-400">Strike Selection Mode
                                <select
                                    value={rule.strikeSelection.mode}
                                    onChange={(e) => updateStrikeField({ mode: e.target.value })}
                                    className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                                >
                                    <option value="ATM_OFFSET">ATM / ITM1–5 / OTM1–5</option>
                                    <option value="DELTA">By Delta (Option Greeks)</option>
                                    <option value="EXACT_STRIKE">Exact Strike Price</option>
                                </select>
                            </label>

                            {rule.strikeSelection.mode === 'ATM_OFFSET' && (
                                <label className="block text-[11px] text-slate-400">ITM / ATM / OTM Step
                                    <select
                                        value={rule.strikeSelection.moneyness}
                                        onChange={(e) => updateStrikeField({ moneyness: e.target.value })}
                                        className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                                    >
                                        {MONEYNESS_OPTIONS.map((opt) => (
                                            <option key={opt} value={opt}>{opt}</option>
                                        ))}
                                    </select>
                                </label>
                            )}

                            {rule.strikeSelection.mode === 'DELTA' && (
                                <div className="block text-[11px] text-slate-400">Target Delta (0.05 – 0.95)
                                    <input
                                        type="number"
                                        min="0.05"
                                        max="0.95"
                                        step="0.05"
                                        value={rule.strikeSelection.targetDelta}
                                        onChange={(e) => updateStrikeField({ targetDelta: Math.min(0.95, Math.max(0.05, Math.abs(Number(e.target.value) || 0.5))) })}
                                        className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                                    />
                                    <div className="mt-1 flex gap-1">
                                        {[0.2, 0.3, 0.5, 0.7].map((d) => (
                                            <button
                                                key={d}
                                                type="button"
                                                onClick={() => updateStrikeField({ targetDelta: d })}
                                                className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-[10px] text-slate-300 hover:bg-slate-800"
                                            >
                                                {d.toFixed(1)}
                                            </button>
                                        ))}
                                    </div>
                                </div>
                            )}

                            {rule.strikeSelection.mode === 'EXACT_STRIKE' && (
                                <label className="block text-[11px] text-slate-400">Strike Price
                                    <input
                                        type="number"
                                        min="1"
                                        step="any"
                                        value={rule.strikeSelection.strikePrice || ''}
                                        onChange={(e) => updateStrikeField({ strikePrice: Math.max(0, Number(e.target.value) || 0) })}
                                        placeholder="e.g. 24500 or 820"
                                        className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                                    />
                                </label>
                            )}
                        </div>

                        {rule.strikeSelection.optionType === 'BOTH' && (
                            <p className="rounded border border-cyan-500/25 bg-cyan-950/20 px-2.5 py-1.5 text-[11px] text-cyan-200">
                                Simultaneous CE + PE: both legs are bought at the start time; each leg is held until risk management or square-off closes it, then re-entered on its own.
                            </p>
                        )}

                        <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-800 bg-slate-900/60 px-3 py-2 text-[11px]">
                            <div className="text-slate-300">
                                {resolvingStrike ? (
                                    <span className="text-cyan-300">Resolving strike...</span>
                                ) : rule.strikeSelection.optionType === 'BOTH' && (resolvedContracts?.CE || resolvedContracts?.PE) ? (
                                    <div className="flex flex-wrap items-center gap-3">
                                        {resolvedContracts?.CE && (
                                            <span>
                                                CALL: <strong className="text-emerald-300">{resolvedContracts.CE.symbol}</strong>
                                                {' · '}Strike <strong className="text-slate-100">{resolvedContracts.CE.strike}</strong>
                                                {resolvedContracts.CE.delta !== undefined ? ` · Δ ${resolvedContracts.CE.delta}` : ''}
                                            </span>
                                        )}
                                        {resolvedContracts?.PE && (
                                            <span>
                                                PUT: <strong className="text-rose-300">{resolvedContracts.PE.symbol}</strong>
                                                {' · '}Strike <strong className="text-slate-100">{resolvedContracts.PE.strike}</strong>
                                                {resolvedContracts.PE.delta !== undefined ? ` · Δ ${resolvedContracts.PE.delta}` : ''}
                                                {resolvedContracts.PE.lotSize ? ` · 1 lot = ${resolvedContracts.PE.lotSize}` : ''}
                                            </span>
                                        )}
                                    </div>
                                ) : resolvedStrike ? (
                                    <span>
                                        Selected Strike: <strong className="text-emerald-300">{resolvedStrike.symbol}</strong>
                                        {' · '}Strike <strong className="text-slate-100">{resolvedStrike.strike}</strong>
                                        {resolvedStrike.moneyness ? ` (${resolvedStrike.moneyness})` : ''}
                                        {resolvedStrike.delta !== undefined ? ` · Δ ${resolvedStrike.delta}` : ''}
                                        {resolvedStrike.lotSize ? ` · 1 lot = ${resolvedStrike.lotSize}` : ''}
                                    </span>
                                ) : strikeError ? (
                                    <span className="text-amber-300">{strikeError}</span>
                                ) : (
                                    <span className="text-slate-400">
                                        {rule.tradingsymbol ? `Saved Contract: ${rule.tradingsymbol}` : 'Will resolve live strike from spot & option chain.'}
                                    </span>
                                )}
                            </div>
                            <button
                                type="button"
                                onClick={() => void resolveStrikePreview()}
                                className="rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] text-cyan-300 hover:bg-slate-700"
                            >
                                Preview Strike
                            </button>
                        </div>
                    </div>
                ) : (
                    <div className="relative">
                        <label className="block text-[11px] text-slate-400">
                            Search Any NSE/BSE Stock, Newly Listed IPO, Future, or Option {rule.exchange && rule.symboltoken ? `(${rule.exchange}:${rule.symboltoken})` : ''}
                            <input
                                value={rule.tradingsymbol}
                                onChange={(event) => updateRuleField((current) => ({
                                    ...current,
                                    tradingsymbol: event.target.value.toUpperCase(),
                                    symboltoken: ''
                                }))}
                                placeholder="Search any IPO, Stock (-EQ / BSE), or Contract e.g. HYUNDAI, SWIGGY, SBIN..."
                                className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                            />
                        </label>
                        {suggestions.length > 0 && (
                            <div className="absolute left-0 right-0 top-full mt-1 z-20 max-h-48 overflow-y-auto rounded border border-slate-700 bg-slate-900 shadow-lg">
                                {suggestions.map((item, idx) => (
                                    <button
                                        key={`${item.exchange}-${item.token}-${idx}`}
                                        type="button"
                                        onClick={() => {
                                            updateRuleField((current) => ({
                                                ...current,
                                                tradingsymbol: item.symbol,
                                                symboltoken: item.token || '',
                                                exchange: item.exchange || current.exchange
                                            }));
                                            setSuggestions([]);
                                        }}
                                        className="flex w-full items-center justify-between px-2.5 py-1.5 text-left text-[11px] text-slate-200 hover:bg-slate-800 border-b border-slate-800/60 last:border-0"
                                    >
                                        <span>
                                            <strong className="font-semibold text-slate-100">{item.symbol}</strong>
                                            {item.name && item.name !== item.symbol ? <span className="ml-1.5 text-[10px] text-slate-400">{item.name}</span> : null}
                                        </span>
                                        <span className="text-cyan-400">{item.exchange}{item.lotSize > 1 ? ` · Lot ${item.lotSize}` : ''}</span>
                                    </button>
                                ))}
                            </div>
                        )}
                    </div>
                )}
            </div>

            <div className="grid gap-3 lg:grid-cols-3">
                <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/50 p-3">
                    <h3 className="text-xs font-bold text-slate-300">IST Scheduler &amp; Lots</h3>
                    {[['startTime','Start Algo Time'],['noNewEntryAfter','Stop New Entries'],['squareOffTime','Auto Square-Off']].map(([key,label]) => (
                        <label key={key} className="block text-[11px] text-slate-400">{label}
                            <input type="time" value={rule.schedule[key]} onChange={(event) => updateRuleField((current) => ({ ...current, schedule: { ...current.schedule, [key]: event.target.value } }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100" />
                        </label>
                    ))}
                    <label className="block text-[11px] text-slate-400">Lots (1 lot = broker lot size)
                        <div className="mt-1 flex items-center gap-1">
                            <button
                                type="button"
                                onClick={() => updateRuleField((current) => ({ ...current, lots: Math.max(1, Number(current.lots || 1) - 1) }))}
                                className="rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-bold text-slate-200 hover:bg-slate-800"
                            >
                                -
                            </button>
                            <input
                                type="number"
                                min="1"
                                step="1"
                                value={rule.lots ?? 1}
                                onChange={(event) => updateRuleField((current) => ({ ...current, lots: Math.max(1, parseInt(event.target.value, 10) || 1) }))}
                                className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-center text-slate-100"
                            />
                            <button
                                type="button"
                                onClick={() => updateRuleField((current) => ({ ...current, lots: Math.max(1, Number(current.lots || 1) + 1) }))}
                                className="rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-bold text-slate-200 hover:bg-slate-800"
                            >
                                +
                            </button>
                        </div>
                    </label>
                    <label className="block text-[11px] text-slate-400">Max trades per day (0 = unlimited)
                        <input
                            type="number"
                            min="0"
                            step="1"
                            value={rule.maxEntriesPerDay ?? 0}
                            onChange={(event) => updateRuleField((current) => ({ ...current, maxEntriesPerDay: Math.max(0, parseInt(event.target.value, 10) || 0) }))}
                            className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                        />
                    </label>
                    <label className="block text-[11px] text-slate-400">Re-entry delay after exit (sec)
                        <input
                            type="number"
                            min="0"
                            step="5"
                            value={rule.reentryDelaySec ?? 30}
                            onChange={(event) => updateRuleField((current) => ({ ...current, reentryDelaySec: Math.max(0, parseInt(event.target.value, 10) || 0) }))}
                            className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                        />
                    </label>
                </div>

                <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/50 p-3">
                    <h3 className="text-xs font-bold text-slate-300">Entry</h3>
                    {rule.strikeSelection?.enabled && rule.entryTrigger.mode !== 'IMMEDIATE' && (
                        <label className="block text-[11px] text-slate-400">Signal Candle Source
                            <select value={rule.signalSource || 'CONTRACT'} onChange={(event) => updateRuleField((current) => ({ ...current, signalSource: event.target.value }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100">
                                <option value="CONTRACT">
                                    {rule.strikeSelection.optionType === 'BOTH'
                                        ? 'Option Contract Candles (CE & PE Simultaneously)'
                                        : `Option Contract Candle (${rule.strikeSelection.optionType})`}
                                </option>
                                <option value="SPOT">Underlying Spot Candle ({rule.strikeSelection.underlying})</option>
                            </select>
                        </label>
                    )}
                    <label className="block text-[11px] text-slate-400">Chart / Candle Type
                        <select value={rule.chartType || 'candle'} onChange={(event) => updateRuleField((current) => ({ ...current, chartType: event.target.value }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100">
                            {CHART_TYPE_OPTIONS.map((ct) => (
                                <option key={ct.value} value={ct.value}>{ct.label}</option>
                            ))}
                        </select>
                    </label>
                    {['renko', 'linebreak', 'pnf'].includes(rule.chartType) && (
                        <div className="grid grid-cols-2 gap-2">
                            {(rule.chartType === 'renko'
                                ? [{ key: 'renkoBoxSize', label: 'Renko box size (0 = auto)', min: 0, step: 0.05 }]
                                : rule.chartType === 'linebreak'
                                    ? [{ key: 'lineBreakLines', label: 'Lines to break', min: 1, max: 10, step: 1 }]
                                    : [
                                        { key: 'pnfBoxSize', label: 'P&F box size (0 = auto)', min: 0, step: 0.05 },
                                        { key: 'pnfReversal', label: 'Reversal (boxes)', min: 1, max: 10, step: 1 }
                                    ]
                            ).map((field) => (
                                <label key={field.key} className="block text-[11px] text-slate-400">{field.label}
                                    <input
                                        type="number"
                                        min={field.min}
                                        max={field.max}
                                        step={field.step}
                                        value={rule.chartParams?.[field.key] ?? DEFAULT_RULE.chartParams[field.key]}
                                        onChange={(event) => {
                                            const next = Number(event.target.value);
                                            if (event.target.value === '' || !Number.isFinite(next) || next < field.min) return;
                                            updateRuleField((current) => ({
                                                ...current,
                                                chartParams: { ...DEFAULT_RULE.chartParams, ...(current.chartParams || {}), [field.key]: next }
                                            }));
                                        }}
                                        className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                                    />
                                </label>
                            ))}
                            <p className="col-span-2 text-[10px] leading-snug text-slate-500">
                                A green {rule.chartType === 'renko' ? 'brick' : rule.chartType === 'linebreak' ? 'line' : 'X column'} counts as a green candle and a red one as a red candle.
                                Bars only form when price moves enough, so entries and exits follow price, not the clock.
                            </p>
                        </div>
                    )}
                    <label className="block text-[11px] text-slate-400">Entry Candle Rule
                        <select value={rule.entryTrigger.mode} onChange={(event) => updateRuleField((current) => ({ ...current, entryTrigger: { ...current.entryTrigger, mode: event.target.value } }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100">
                            <option value="CANDLE_GREEN_TICK">Live Forming Green Candle (Tick)</option>
                            <option value="CANDLE_GREEN_CLOSE">Green Candle Close</option>
                            <option value="NOWICK_GREEN_TICK">Live No-Wick Green Candle (open = low, close = high)</option>
                            <option value="INDICATOR">Configured Indicator Signal</option>
                            <option value="IMMEDIATE">Buy at Start Time (no candle)</option>
                        </select>
                    </label>
                    {rule.entryTrigger.mode === 'INDICATOR' && (
                        <label className="block text-[11px] text-slate-400">Entry Indicator Condition
                            <select value={rule.entryTrigger.indicatorCondition} onChange={(event) => updateRuleField((current) => ({ ...current, entryTrigger: { ...current.entryTrigger, indicatorCondition: event.target.value } }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100">
                                {ENTRY_INDICATOR_CONDITIONS.map((opt) => (
                                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                                ))}
                            </select>
                        </label>
                    )}

                    {rule.entryTrigger.mode === 'NOWICK_GREEN_TICK' && (
                        <label className="block text-[11px] text-slate-400">Wick Tolerance (points)
                            <input type="number" min="0" step="0.05" value={rule.entryTrigger.wickTolerancePoints ?? 0} onChange={(event) => updateRuleField((current) => ({ ...current, entryTrigger: { ...current.entryTrigger, wickTolerancePoints: Math.max(0, Number(event.target.value) || 0) } }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100" />
                            <span className="mt-0.5 block text-[10px] text-slate-500">Green candle counts as no-wick if both its lower wick (open to low) and upper wick (close to high) are at most this many points. 0 = exact.</span>
                        </label>
                    )}
                    <p className="text-[10px] leading-snug text-slate-500">
                        Candle rules read live 1-minute candles of this chart type. The rule and Risk Management decide every trade.
                    </p>
                </div>

                <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/50 p-3">
                    <h3 className="text-xs font-bold text-slate-300">Exit Candle Rule</h3>
                    <label className="block text-[11px] text-slate-400">Exit Mode
                        <select value={rule.exitTrigger.mode} onChange={(event) => updateRuleField((current) => ({ ...current, exitTrigger: { ...current.exitTrigger, mode: event.target.value } }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100">
                            <option value="CANDLE_RED_TICK_START">Live Forming Red Candle (Tick)</option>
                            <option value="CANDLE_RED_CLOSE">Red Candle Close</option>
                            <option value="NOWICK_RED_TICK">Live No-Wick Red Candle (open = high, close = low)</option>
                            <option value="INDICATOR">Configured Indicator Signal</option>
                            <option value="RISK_ONLY">Risk Management / Square-Off only</option>
                        </select>
                    </label>
                    {rule.exitTrigger.mode === 'INDICATOR' && (
                        <label className="block text-[11px] text-slate-400">Exit Indicator Condition
                            <select value={rule.exitTrigger.indicatorCondition} onChange={(event) => updateRuleField((current) => ({ ...current, exitTrigger: { ...current.exitTrigger, indicatorCondition: event.target.value } }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100">
                                {EXIT_INDICATOR_CONDITIONS.map((opt) => (
                                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                                ))}
                            </select>
                        </label>
                    )}
                    {rule.exitTrigger.mode === 'NOWICK_RED_TICK' && (
                        <label className="block text-[11px] text-slate-400">Wick Tolerance (points)
                            <input type="number" min="0" step="0.05" value={rule.exitTrigger.wickTolerancePoints ?? 0} onChange={(event) => updateRuleField((current) => ({ ...current, exitTrigger: { ...current.exitTrigger, wickTolerancePoints: Math.max(0, Number(event.target.value) || 0) } }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100" />
                            <span className="mt-0.5 block text-[10px] text-slate-500">Red candle counts as no-wick if both its upper wick (open to high) and lower wick (close to low) are at most this many points. 0 = exact.</span>
                        </label>
                    )}
                    <label className="block text-[11px] text-slate-400">Anti-Whipsaw Buffer (points)
                        <input type="number" min="0" step="0.05" value={rule.entryTrigger.tickBufferPoints} onChange={(event) => updateRuleField((current) => ({ ...current, entryTrigger: { ...current.entryTrigger, tickBufferPoints: Math.max(0, Number(event.target.value) || 0) }, exitTrigger: { ...current.exitTrigger, tickBufferPoints: Math.max(0, Number(event.target.value) || 0) } }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100" />
                    </label>
                    <p className="text-[10px] leading-snug text-slate-500">
                        Risk Management (SL / CTC / Profit Lock / Universal Exit) and the Auto Square-Off time still close the trade with any exit mode.
                    </p>
                </div>
            </div>

            <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/50 p-3">
                <h3 className="text-xs font-bold text-slate-300">Trade Only When (Entry Filters)</h3>
                <p className="text-[10px] leading-snug text-slate-500">
                    The entry rule still decides when to trade, but every ticked indicator must also agree, or the trade is skipped
                    and the rule keeps scanning. A bullish entry (normal / CE) needs the bullish side; the PE side of a Spot CE/PE flip
                    needs the bearish side. Checked on this rule's own candles and chart type. Exits and Risk Management are not affected.
                </p>
                <div className="grid gap-1.5 sm:grid-cols-2">
                    {FILTER_OPTIONS.map((opt) => {
                        const checked = (rule.entryFilters || []).some((f) => f.indicator === opt.value && f.enabled !== false);
                        return (
                            <label key={opt.value} className={`flex items-start gap-2 rounded border px-2 py-1.5 text-[11px] ${checked ? 'border-cyan-500/40 bg-cyan-500/5 text-slate-200' : 'border-slate-800 text-slate-400'}`}>
                                <input
                                    type="checkbox"
                                    className="mt-0.5"
                                    checked={checked}
                                    onChange={(event) => updateRuleField((current) => {
                                        const rest = (current.entryFilters || []).filter((f) => f.indicator !== opt.value);
                                        return { ...current, entryFilters: event.target.checked ? [...rest, { indicator: opt.value, enabled: true }] : rest };
                                    })}
                                />
                                <span>
                                    <span className="font-semibold">{opt.label}</span>
                                    <span className="block text-[10px] text-slate-500">Buy / CE: {opt.bull} · PE: {opt.bear}</span>
                                </span>
                            </label>
                        );
                    })}
                </div>
            </div>

            <IndicatorSettingsEditor
                conditions={[
                    rule.entryTrigger.mode === 'INDICATOR' ? rule.entryTrigger.indicatorCondition : null,
                    rule.exitTrigger.mode === 'INDICATOR' ? rule.exitTrigger.indicatorCondition : null
                ].filter(Boolean)}
                indicators={activeFilterKeys}
                onSaved={setAutomationIndicatorSettings}
            />

            <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                    <span className={`rounded-full px-3 py-1.5 text-xs font-bold ${ruleIsActive && !status.stopAll ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30' : 'bg-slate-800 text-slate-400'}`}>{stateLabel}</span>
                    {rule.strikeSelection?.enabled && rule.strikeSelection.optionType === 'BOTH' && (
                        <>
                            <span className="rounded-full border border-emerald-500/30 bg-emerald-950/40 px-2.5 py-1 text-[11px] font-semibold text-emerald-300">
                                CE: {stateText(status.ruleStates?.[`${rule.id}:CE`] || currentState)}
                                {status.legContracts?.[rule.id]?.CE?.symbol ? ` (${status.legContracts[rule.id].CE.symbol})` : ''}
                            </span>
                            <span className="rounded-full border border-rose-500/30 bg-rose-950/40 px-2.5 py-1 text-[11px] font-semibold text-rose-300">
                                PE: {stateText(status.ruleStates?.[`${rule.id}:PE`] || currentState)}
                                {status.legContracts?.[rule.id]?.PE?.symbol ? ` (${status.legContracts[rule.id].PE.symbol})` : ''}
                            </span>
                        </>
                    )}
                </div>
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        disabled={busy}
                        onClick={() => void save(true)}
                        className="rounded-lg bg-emerald-500 hover:bg-emerald-400 px-4 py-2 text-xs font-bold text-slate-950 disabled:opacity-50"
                    >
                        {busy ? 'Saving...' : 'Save & Enable Rule'}
                    </button>
                    <button
                        type="button"
                        disabled={busy}
                        onClick={() => void save(null)}
                        className="rounded-lg bg-cyan-500 hover:bg-cyan-400 px-4 py-2 text-xs font-bold text-slate-950 disabled:opacity-50"
                    >
                        {busy ? 'Saving...' : 'Save Rule'}
                    </button>
                </div>
            </div>
        </section>
    );
}
