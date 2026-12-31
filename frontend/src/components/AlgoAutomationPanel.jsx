import { useEffect, useMemo, useRef, useState } from 'react';
import { useApi } from '../lib/apiContext';
import { useKeep, useRestored } from '../lib/keptState';
import { AutomationChart } from './AutomationChart';
import { UNDERLYING_KEY } from './OptionChain';
import { sameSymbol } from '../lib/symbols';
import { chartOverrideFromSettings, FILTER_OPTIONS, IndicatorSettingsEditor, indicatorKeyForCondition } from './IndicatorSettingsEditor';
import { NumberField } from './NumberField';
import { RiskManagementPanel } from './RiskManagementPanel';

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
    // Which bar entry filters judge: 'auto' = the bar the signal uses, 'forming', or 'closed'.
    filterBar: 'auto',
    // Indicator + Candle Confirm mode: the indicator whose state must match the candle colour,
    // and how its exit combines the two.
    confirmIndicator: 'supertrend',
    exitLogic: 'AND',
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
    entryTrigger: { mode: 'CANDLE_GREEN_TICK', timing: 'TICK', tickBufferPoints: 0, indicatorCondition: 'SMA_CROSS_UP' },
    exitTrigger: { mode: 'CANDLE_RED_TICK_START', timing: 'TICK', tickBufferPoints: 0, indicatorCondition: 'SMA_CROSS_DOWN' },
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
    PROFIT_TARGET_DONE: 'Profit target of the day reached',
    WAITING_BROKER_SYNC: 'Waiting for the positions of the broker',
    PAUSED: 'Paused (entries blocked)',
    DISABLED: 'Off'
};

/** Why the legs of a rule do not trade now, e.g. a refused order. */
export const notesOf = (legNotes, ruleId) => Array.from(new Set(Object.entries(legNotes || {})
    .filter(([legKey]) => legKey === ruleId || legKey.startsWith(`${ruleId}:`))
    .map(([, note]) => note.text)));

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

const CONFIRM_MODE = 'INDICATOR_CANDLE_CONFIRM';
// Directional indicators only: ATR and Volume have no bullish / bearish side.
const CONFIRM_INDICATOR_OPTIONS = FILTER_OPTIONS.filter((opt) => !['atr', 'volume'].includes(opt.value));
const VOLUME_ONLY_INDICATORS = ['vwap', 'obv'];
const EXIT_LOGIC_OPTIONS = [
    { value: 'AND', label: 'Indicator bearish AND candle red (both)' },
    { value: 'OR', label: 'Indicator bearish OR candle red (either)' },
    { value: 'INDICATOR_ONLY', label: 'Indicator bearish only (ignore the candle)' },
    { value: 'CANDLE_ONLY', label: 'Candle red only (ignore the indicator)' }
];
const confirmLabel = (value) => CONFIRM_INDICATOR_OPTIONS.find((opt) => opt.value === value)?.label || value;

const TIMEFRAME_OPTIONS = [
    { value: 'ONE_MINUTE', label: '1 minute' },
    { value: 'TWO_MINUTE', label: '2 minutes' },
    { value: 'THREE_MINUTE', label: '3 minutes' },
    { value: 'FIVE_MINUTE', label: '5 minutes' },
    { value: 'TEN_MINUTE', label: '10 minutes' },
    { value: 'FIFTEEN_MINUTE', label: '15 minutes' },
    { value: 'THIRTY_MINUTE', label: '30 minutes' },
    { value: 'ONE_HOUR', label: '1 hour' }
];
const timeframeLabel = (rule) => (TIMEFRAME_OPTIONS.find((opt) => opt.value === rule?.timeframe) || TIMEFRAME_OPTIONS[0]).label.replace(/ (\w+?)s?$/, '-$1');

// What a trigger obeys. The other modes are the candle modes: normal or no-wick, on the live tick or at the close.
const CANDLE_MODES = {
    entry: { TICK: 'CANDLE_GREEN_TICK', CLOSE: 'CANDLE_GREEN_CLOSE', noWick: 'NOWICK_GREEN_TICK' },
    exit: { TICK: 'CANDLE_RED_TICK_START', CLOSE: 'CANDLE_RED_CLOSE', noWick: 'NOWICK_RED_TICK' }
};
const BASIS_OPTIONS = {
    entry: [
        { value: 'CANDLE', label: 'Graph only (candle colour)' },
        { value: 'INDICATOR', label: 'Indicator only' },
        { value: CONFIRM_MODE, label: 'Graph + indicator (both)' },
        { value: 'IMMEDIATE', label: 'Start time (no candle, no indicator)' }
    ],
    exit: [
        { value: 'CANDLE', label: 'Graph only (candle colour)' },
        { value: 'INDICATOR', label: 'Indicator only' },
        { value: CONFIRM_MODE, label: 'Graph + indicator' },
        { value: 'RISK_ONLY', label: 'Risk Management / Square-Off only' }
    ]
};
const basisOf = (side, mode) => (BASIS_OPTIONS[side].some((opt) => opt.value === mode) ? mode : 'CANDLE');
const atClose = (trigger) => {
    if (['CANDLE_GREEN_CLOSE', 'CANDLE_RED_CLOSE'].includes(trigger?.mode)) return true;
    if (['CANDLE_GREEN_TICK', 'CANDLE_RED_TICK_START'].includes(trigger?.mode)) return false;
    return trigger?.timing === 'CLOSE';
};

/** The trigger with another basis, candle shape or timing; what is not given stays as it is. */
function withTrigger(side, trigger, { basis = basisOf(side, trigger.mode), noWick = trigger.mode === CANDLE_MODES[side].noWick, timing = atClose(trigger) ? 'CLOSE' : 'TICK' }) {
    const candleMode = CANDLE_MODES[side][noWick ? 'noWick' : timing];
    return { ...trigger, timing, mode: basis === 'CANDLE' ? candleMode : basis };
}

/** What the trigger obeys, on which candle shape, and when it acts. */
function TriggerFields({ rule, updateRuleField, side }) {
    const field = `${side}Trigger`;
    const trigger = rule[field];
    const basis = basisOf(side, trigger.mode);
    const change = (next) => updateRuleField((current) => ({ ...current, [field]: withTrigger(side, current[field], next) }));
    const [colour, noWickText] = side === 'entry' ? ['Green', 'open = low, close = high'] : ['Red', 'open = high, close = low'];
    return (
        <>
            <label className="block text-[11px] text-slate-400">{side === 'entry' ? 'Enter on' : 'Exit on'}
                <select value={basis} onChange={(event) => change({ basis: event.target.value })} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100">
                    {BASIS_OPTIONS[side].map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                </select>
            </label>
            {basis === 'CANDLE' && (
                <label className="block text-[11px] text-slate-400">Candle
                    <select value={trigger.mode === CANDLE_MODES[side].noWick ? 'NOWICK' : 'NORMAL'} onChange={(event) => change({ noWick: event.target.value === 'NOWICK' })} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100">
                        <option value="NORMAL">{colour} candle</option>
                        <option value="NOWICK">{colour} candle with no wicks ({noWickText})</option>
                    </select>
                </label>
            )}
            {!['IMMEDIATE', 'RISK_ONLY'].includes(basis) && (
                <label className="block text-[11px] text-slate-400">When
                    <select value={atClose(trigger) ? 'CLOSE' : 'TICK'} onChange={(event) => change({ timing: event.target.value })} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100">
                        <option value="TICK">At once, on the live tick</option>
                        <option value="CLOSE">When the {timeframeLabel(rule)} candle closes</option>
                    </select>
                </label>
            )}
        </>
    );
}

function triggerText(side, trigger) {
    if (trigger?.mode === 'IMMEDIATE') return 'start-time entry';
    if (trigger?.mode === 'RISK_ONLY') return 'risk/time exit';
    const colour = side === 'entry' ? 'green' : 'red';
    const what = { INDICATOR: 'indicator', [CONFIRM_MODE]: 'candle + indicator' }[trigger?.mode]
        || `${trigger?.mode === CANDLE_MODES[side].noWick ? 'no-wick ' : ''}${colour} candle`;
    return `${what} ${side} (${atClose(trigger) ? 'candle close' : 'live'})`;
}

/** e.g. "5-minute · green candle entry (live) · red candle exit (live)" */
function modeSummary(rule) {
    return [timeframeLabel(rule), triggerText('entry', rule?.entryTrigger), triggerText('exit', rule?.exitTrigger)].join(' · ');
}

function scanningText(rule) {
    const candle = `${timeframeLabel(rule)} candle`;
    const when = atClose(rule?.entryTrigger) ? `, checked when the ${candle} closes` : ', live';
    switch (rule?.entryTrigger?.mode) {
        case 'IMMEDIATE': return 'Entering at the next live price';
        case 'NOWICK_GREEN_TICK': return `Waiting for a green ${candle} with no wicks (open = low, close = high)${when}`;
        case 'INDICATOR': return `Waiting for the entry indicator to turn on the ${candle}s${when}`;
        case CONFIRM_MODE: return `Waiting for ${confirmLabel(rule.confirmIndicator || 'supertrend')} to turn bullish on a green ${candle}${when}`;
        default: return `Waiting for a green ${candle}${when}`;
    }
}

function holdText(rule) {
    const squareOff = `${rule?.schedule?.squareOffTime || '15:15'} square-off`;
    const when = atClose(rule?.exitTrigger) ? `when the ${timeframeLabel(rule)} candle closes` : 'live tick';
    switch (rule?.exitTrigger?.mode) {
        case 'RISK_ONLY': return `hold until risk rules or ${squareOff}`;
        case 'NOWICK_RED_TICK': return `exits on a red candle with no wicks (open = high, close = low; ${when}), risk rules or ${squareOff}`;
        case 'INDICATOR': return `exits on the indicator signal (${when}), risk rules or ${squareOff}`;
        case CONFIRM_MODE: {
            const name = confirmLabel(rule.confirmIndicator || 'supertrend');
            const how = {
                OR: `${name} bearish or a red candle`,
                INDICATOR_ONLY: `${name} bearish`,
                CANDLE_ONLY: 'a red candle'
            }[rule.exitLogic] || `${name} bearish and a red candle`;
            return `exits on ${how} (${when}), risk rules or ${squareOff}`;
        }
        default: return `exits on a red candle (${when}), risk rules or ${squareOff}`;
    }
}

/** Picker for the Indicator + Candle Confirm indicator (shared by the entry and exit modes). */
function ConfirmIndicatorField({ rule, updateRuleField, side }) {
    const value = rule.confirmIndicator || 'supertrend';
    const chosen = CONFIRM_INDICATOR_OPTIONS.find((opt) => opt.value === value) || CONFIRM_INDICATOR_OPTIONS[0];
    const readsSpot = Boolean(rule.strikeSelection?.enabled) && rule.signalSource === 'SPOT' && rule.entryTrigger?.mode !== 'IMMEDIATE';
    const volumeOnSpot = readsSpot && VOLUME_ONLY_INDICATORS.includes(value);
    return (
        <label className="block text-[11px] text-slate-400">Confirm indicator
            <select
                value={value}
                onChange={(event) => updateRuleField((current) => ({ ...current, confirmIndicator: event.target.value }))}
                className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
            >
                {CONFIRM_INDICATOR_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
            </select>
            <span className="mt-0.5 block text-[10px] text-slate-500">
                {side === 'entry'
                    ? `Enters when ${chosen.label} has just turned (${chosen.bull}) and the candle of that turn is green. If it was so already, the rule waits for the next turn.`
                    : `Exit reads ${chosen.label}: bearish = ${chosen.bear}.`}
                {' '}Equal values or too little history count as neither side; a doji candle is neither green nor red.
            </span>
            {volumeOnSpot && (
                <span className="mt-1 block rounded border border-rose-500/40 bg-rose-950/30 px-2 py-1 text-[11px] text-rose-200">
                    {chosen.label} needs volume, and index (spot) candles have none, so this rule would never trade. Use option contract
                    candles or another indicator. Saving is refused.
                </span>
            )}
        </label>
    );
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

export function AlgoAutomationPanel({
    selectedSymbol = '',
    preset = null,
    feedState = null,
    ticks = {},
    subscribeChart,
    unsubscribeChart,
    addCandleListener
}) {
    const { apiDelete, apiGet, apiPost } = useApi();
    const [status, setStatus] = useState({ enabled: false, masterEnabled: false, activeRuleCount: 0, stopAll: false, ruleStates: {}, legContracts: {}, entriesToday: {}, risk: null, rules: [] });
    const [statusLoaded, setStatusLoaded] = useState(false);
    // After a refresh the same rule is open, with the edits that are not saved yet.
    const before = useRestored('algo1Form');
    const [rule, setRule] = useState(before?.dirty ? before.rule : { ...DEFAULT_RULE, tradingsymbol: selectedSymbol });
    const [automationIndicatorSettings, setAutomationIndicatorSettings] = useState(null);
    // Risk rules as edited in the risk panel (saved or not), for the "no stop loss" warning.
    const [riskForm, setRiskForm] = useState(null);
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
    const [error, setError] = useState('');
    const [savedMsg, setSavedMsg] = useState('');
    // `ruleDirty` (state) re-renders the chart when edits start or are saved; the ref gives
    // async handlers the current value.
    const [ruleDirty, setRuleDirty] = useState(Boolean(before?.dirty));
    const dirtyRef = useRef(Boolean(before?.dirty));
    const initializedRef = useRef(Boolean(before?.dirty));
    useKeep('algo1Form', ruleDirty || initializedRef.current ? { rule, dirty: ruleDirty } : undefined);
    const appliedPresetRef = useRef(0);
    const riskPanelRef = useRef(null);
    const indicatorEditorRef = useRef(null);

    // Counts the edits: an answer of the backend must not replace what was typed after the question.
    const editsRef = useRef(0);
    const markDirty = (value) => {
        if (value) editsRef.current += 1;
        dirtyRef.current = value;
        setRuleDirty(value);
    };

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
            const rulesList = Array.isArray(nextStatus.rules) ? nextStatus.rules : [];
            if (forceSyncRuleId) {
                const match = rulesList.find((item) => item.id === forceSyncRuleId);
                if (match) {
                    applyStoredRule(match);
                    initializedRef.current = true;
                    markDirty(false);
                }
            } else if (!initializedRef.current && !dirtyRef.current && rulesList.length > 0) {
                const stored = rulesList.find((item) => item.id === before?.rule.id) || rulesList.find((item) => item.enabled) || rulesList[0];
                applyStoredRule(stored);
                initializedRef.current = true;
                markDirty(false);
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
                legNotes: event.legNotes || prev.legNotes,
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
        markDirty(true);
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
            // By delta, both sides are resolved: the chart shows the CE (+Δ) and PE (-Δ) strikes.
            const res = await apiPost('/api/algo/resolve-strike', {
                underlying: strikeSel.underlying,
                expiry: strikeSel.expiry || undefined,
                optionType: strikeSel.mode === 'DELTA' ? 'BOTH' : strikeSel.optionType,
                mode: strikeSel.mode,
                moneyness: strikeSel.moneyness,
                targetDelta: Number(strikeSel.targetDelta || 0.5),
                strikePrice: Number(strikeSel.strikePrice || 0)
            });
            const single = strikeSel.optionType === 'PE' || strikeSel.optionType === 'CE' ? strikeSel.optionType : null;
            const bothRequested = strikeSel.mode === 'DELTA' || strikeSel.optionType === 'BOTH';
            const traded = single && bothRequested ? (res?.contracts?.[single] || null) : (res?.contract || null);
            setResolvedStrike(traded);
            setResolvedContracts(res?.contracts || null);
            setResolvedSpot(res?.spotInstrument || null);
            if (single && !traded) setStrikeError(`No ${single} strike found near Δ ${strikeSel.targetDelta}`);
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

    const usesConfirm = rule.entryTrigger?.mode === CONFIRM_MODE || rule.exitTrigger?.mode === CONFIRM_MODE;
    // Entry filters plus the confirm indicator: their settings are editable below and drawn on the chart.
    const activeFilterKeys = useMemo(() => {
        const keys = (rule.entryFilters || []).filter((f) => f.enabled !== false).map((f) => f.indicator);
        if (usesConfirm && !keys.includes(rule.confirmIndicator || 'supertrend')) keys.push(rule.confirmIndicator || 'supertrend');
        return keys;
    }, [rule.entryFilters, usesConfirm, rule.confirmIndicator]);
    const riskNow = riskForm || status.risk?.settings || {};
    const stopLossOn = Boolean(riskNow.sl_enabled) && Number(riskNow.sl_points) > 0;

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
            const liveContract = savedMatchesUnderlying && !ruleDirty ? savedContract : null;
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
                // By delta, the other side's strike at the same delta is charted next to it.
                const other = type === 'CE' ? 'PE' : 'CE';
                if (rule.strikeSelection.mode === 'DELTA' && resolvedContracts?.[other]?.symbol) {
                    const before = list.length;
                    addOptionLeg(other, resolvedContracts[other], null, null);
                    if (list.length > before) {
                        const leg = list[list.length - 1];
                        list[list.length - 1] = { ...leg, label: `${leg.label} · same Δ (reference)`, reference: true };
                    }
                }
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
        resolvedSpot,
        ruleDirty
    ]);

    const stateLabel = useMemo(() => {
        if (status.stopAll) return 'Paused — Global Stop All is active';
        if (status.entriesPaused) return `Paused — ${status.pauseReason || 'Manual Exit All'} (exits keep running)`;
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
        markDirty(true);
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

    const save = async (overrideEnabled = null) => {
        setBusy(true);
        setError('');
        setSavedMsg('');
        try {
            // One click saves everything on screen: risk rules, indicator inputs and the rule.
            await riskPanelRef.current?.saveIfDirty();
            await indicatorEditorRef.current?.saveIfDirty();
            // "Save Rule" keeps the rule's own switch; only "Save & Enable" turns it on.
            const shouldEnable = overrideEnabled !== null ? overrideEnabled : Boolean(savedRule?.enabled ?? rule.enabled);
            const payload = { ...rule, enabled: shouldEnable };
            const edits = editsRef.current;
            const res = await apiPost('/api/algo/rules', payload);
            initializedRef.current = true;
            const formUnchanged = edits === editsRef.current;
            if (formUnchanged) {
                markDirty(false);
                setSuggestions([]);
            }
            setSavedMsg(`Saved: ${describeRule(res?.rule || payload)} (rule, indicator settings and risk rules)`);
            await refresh(formUnchanged ? res?.rule?.id || rule.id : null);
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
            // The switch never saves anything: what is not finished must not start to trade.
            const unsaved = [
                dirtyRef.current && 'the rule on the screen',
                riskPanelRef.current?.isDirty() && 'the risk rules',
                indicatorEditorRef.current?.isDirty() && 'the indicator settings'
            ].filter(Boolean);
            if (nextEnabled && unsaved.length > 0) {
                throw new Error(`Automation was not switched ON: ${unsaved.join(' and ')} ${unsaved.length > 1 || unsaved[0].endsWith('s') ? 'have' : 'has'} changes that are not saved. Save them first, or open the saved rule again to drop them.`);
            }
            if (nextEnabled && savedRules.length === 0) throw new Error('There is no saved rule yet. Save a rule first.');
            const res = await apiPost('/api/algo/master', { enabled: nextEnabled });
            if (nextEnabled) {
                const count = Number(res?.activeRuleCount || 0);
                setSavedMsg(count > 0
                    ? `Automation ON — ${count} rule(s) running. Each runs from its start time until risk rules or square-off close it.`
                    : 'Automation ON, but no rule is switched on. Switch a rule ON below.');
            } else {
                setSavedMsg('Automation OFF — no new entries. Open trades keep their exit rule, the risk rules and the square-off time.');
            }
            await refresh(null);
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
            // The form keeps what was typed and not saved yet.
            await refresh(null);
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

    const resumeEntries = async () => {
        setBusy(true);
        setError('');
        try {
            await apiPost('/api/algo/resume', {});
            setSavedMsg('Algo 1 entries resumed.');
            await refresh(null);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to resume Algo 1');
        } finally {
            setBusy(false);
        }
    };

    const removeSingleRule = async (item) => {
        const id = item.id;
        const position = Object.keys(status.activeEntries || {}).some((key) => key === id || key.startsWith(`${id}:`));
        setSavedMsg('');
        if (position) {
            setError(`"${describeRule(item)}" has an open trade. Close the trade first, then delete the rule.`);
            return;
        }
        if (!window.confirm(`Delete "${describeRule(item)}"? This cannot be undone.`)) return;
        setBusy(true);
        setError('');
        try {
            await apiDelete(`/api/algo/rules/${encodeURIComponent(id)}`);
            if (rule.id === id) {
                markDirty(false);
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
        markDirty(true);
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
                    <span>Global STOP ALL is active — all open trades are sold, and nothing is bought until trading is resumed.</span>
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

            {status.entriesPaused && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-950/35 px-3 py-2 text-xs text-amber-200">
                    <span>Algo 1 entries are PAUSED ({status.pauseReason || 'Manual Exit All'}). Open position exits still run.</span>
                    <button
                        type="button"
                        disabled={busy}
                        onClick={() => void resumeEntries()}
                        className="rounded bg-amber-500 px-2.5 py-1 text-[11px] font-bold text-slate-950 disabled:opacity-50"
                    >
                        Resume Algo 1 Entries
                    </button>
                </div>
            )}

            {status.risk?.unwatched?.length > 0 && (
                <p className="rounded-lg border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
                    No stop watches these contracts, because their price or quantity is not confirmed: {status.risk.unwatched.map((u) => `${u.symbol} (${u.quantity})`).join(', ')}.
                </p>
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
                                            markDirty(false);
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
                                        {item.enabled && notesOf(status.legNotes, item.id).map((text) => (
                                            <div key={text} className="mt-0.5 text-[10px] text-amber-300">{text}</div>
                                        ))}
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

            {/* Risk rules: one editor for every position, manual and automated */}
            <RiskManagementPanel ref={riskPanelRef} risk={status.risk} onChanged={() => refresh(null)} onFormChange={setRiskForm} />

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
                                <div className="block text-[11px] text-slate-400">Target Delta (0.05 – 0.95, CE +Δ / PE −Δ)
                                    <NumberField
                                        min={0.05}
                                        max={0.95}
                                        step="0.05"
                                        value={rule.strikeSelection.targetDelta}
                                        onChange={(value) => updateStrikeField({ targetDelta: value })}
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
                                {rule.entryTrigger.mode === 'IMMEDIATE'
                                    ? 'CE + PE: both legs are bought at the start time.'
                                    : 'CE + PE: each leg is bought on its own, when its entry rule fires.'}
                                {' '}Each leg is sold on its own by its exit rule, the risk rules or the square-off, and can then enter again.
                            </p>
                        )}

                        <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-800 bg-slate-900/60 px-3 py-2 text-[11px]">
                            <div className="text-slate-300">
                                {resolvingStrike ? (
                                    <span className="text-cyan-300">Resolving strike...</span>
                                ) : (rule.strikeSelection.optionType === 'BOTH' || rule.strikeSelection.mode === 'DELTA') && (resolvedContracts?.CE || resolvedContracts?.PE) ? (
                                    <div className="flex flex-wrap items-center gap-3">
                                        {resolvedContracts?.CE && (
                                            <span>
                                                CALL: <strong className="text-emerald-300">{resolvedContracts.CE.symbol}</strong>
                                                {' · '}Strike <strong className="text-slate-100">{resolvedContracts.CE.strike}</strong>
                                                {resolvedContracts.CE.delta !== undefined ? ` · Δ ${resolvedContracts.CE.delta}` : ''}
                                                {rule.strikeSelection.optionType === 'PE' ? ' (reference)' : ''}
                                            </span>
                                        )}
                                        {resolvedContracts?.PE && (
                                            <span>
                                                PUT: <strong className="text-rose-300">{resolvedContracts.PE.symbol}</strong>
                                                {' · '}Strike <strong className="text-slate-100">{resolvedContracts.PE.strike}</strong>
                                                {resolvedContracts.PE.delta !== undefined ? ` · Δ ${resolvedContracts.PE.delta}` : ''}
                                                {resolvedContracts.PE.lotSize ? ` · 1 lot = ${resolvedContracts.PE.lotSize}` : ''}
                                                {rule.strikeSelection.optionType === 'CE' ? ' (reference)' : ''}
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
                    <label htmlFor="algo1-lots" className="block text-[11px] text-slate-400">Lots (1 lot = broker lot size)
                        <div className="mt-1 flex items-center gap-1">
                            <button
                                type="button"
                                onClick={() => updateRuleField((current) => ({ ...current, lots: Math.max(1, Number(current.lots || 1) - 1) }))}
                                className="rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-bold text-slate-200 hover:bg-slate-800"
                            >
                                -
                            </button>
                            <input
                                id="algo1-lots"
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
                    <label className="block text-[11px] text-slate-400">Timeframe (entry, exit, indicators and filters)
                        <select value={rule.timeframe || 'ONE_MINUTE'} onChange={(event) => updateRuleField((current) => ({ ...current, timeframe: event.target.value }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100">
                            {TIMEFRAME_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                        </select>
                    </label>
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
                    <TriggerFields rule={rule} updateRuleField={updateRuleField} side="entry" />
                    {rule.entryTrigger.mode === CONFIRM_MODE && (
                        <ConfirmIndicatorField rule={rule} updateRuleField={updateRuleField} side="entry" />
                    )}
                    {rule.entryTrigger.mode === 'INDICATOR' && (
                        <label className="block text-[11px] text-slate-400">Entry Indicator Condition
                            <select value={rule.entryTrigger.indicatorCondition} onChange={(event) => updateRuleField((current) => ({ ...current, entryTrigger: { ...current.entryTrigger, indicatorCondition: event.target.value } }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100">
                                {ENTRY_INDICATOR_CONDITIONS.map((opt) => (
                                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                                ))}
                            </select>
                            <span className="mt-0.5 block text-[10px] text-slate-500">Enters only when the indicator turns now. If it was so already, the rule waits for the next turn.</span>
                        </label>
                    )}

                    {rule.entryTrigger.mode === 'NOWICK_GREEN_TICK' && (
                        <label className="block text-[11px] text-slate-400">Wick Tolerance (points)
                            <input type="number" min="0" step="0.05" value={rule.entryTrigger.wickTolerancePoints ?? 0} onChange={(event) => updateRuleField((current) => ({ ...current, entryTrigger: { ...current.entryTrigger, wickTolerancePoints: Math.max(0, Number(event.target.value) || 0) } }))} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100" />
                            <span className="mt-0.5 block text-[10px] text-slate-500">Green candle counts as no-wick if both its lower wick (open to low) and upper wick (close to high) are at most this many points. 0 = exact.</span>
                        </label>
                    )}
                    <p className="text-[10px] leading-snug text-slate-500">
                        Entry, exit, indicators and filters all read the {timeframeLabel(rule)} candles of this chart type. After an exit the rule can enter again at once, also in the same candle.
                    </p>
                </div>

                <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/50 p-3">
                    <h3 className="text-xs font-bold text-slate-300">Exit</h3>
                    <TriggerFields rule={rule} updateRuleField={updateRuleField} side="exit" />
                    {rule.exitTrigger.mode === CONFIRM_MODE && rule.entryTrigger.mode !== CONFIRM_MODE && (
                        <ConfirmIndicatorField rule={rule} updateRuleField={updateRuleField} side="exit" />
                    )}
                    {rule.exitTrigger.mode === CONFIRM_MODE && (
                        <label className="block text-[11px] text-slate-400">Exit when
                            <select
                                value={rule.exitLogic || 'AND'}
                                onChange={(event) => updateRuleField((current) => ({ ...current, exitLogic: event.target.value }))}
                                className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                            >
                                {EXIT_LOGIC_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                            </select>
                            <span className="mt-0.5 block text-[10px] text-slate-500">
                                For a CE / buy. A PE read from spot candles uses the mirror (indicator bullish / green candle).
                            </span>
                        </label>
                    )}
                    {rule.exitTrigger.mode === CONFIRM_MODE && (rule.exitLogic || 'AND') === 'AND' && !stopLossOn && (
                        <p className="rounded border border-amber-500/40 bg-amber-950/30 px-2 py-1.5 text-[11px] text-amber-200">
                            Stop loss is off. With &quot;both&quot; the trade can stay open through red candles while the indicator is still
                            bullish, with nothing limiting the loss but square-off. Turn on the Stop Loss in Risk Management, or exit on either.
                        </p>
                    )}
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
                <label className="block text-[11px] text-slate-400">Filters read
                    <select
                        value={rule.filterBar || 'auto'}
                        onChange={(event) => updateRuleField((current) => ({ ...current, filterBar: event.target.value }))}
                        className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                    >
                        <option value="auto">The same bar as the entry signal (default)</option>
                        <option value="forming">The forming candle</option>
                        <option value="closed">The last closed candle only</option>
                    </select>
                </label>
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
                ref={indicatorEditorRef}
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
