import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { CONFIRM_INDICATORS, FILTER_INDICATORS, VOLUME_INDICATORS } from './indicatorEvaluator.js';
import { LATEST_END, LATEST_END_MCX, scheduleErrors, usableSchedule } from './ruleSchedule.js';
import { writeFileAtomic } from '../services/atomicFile.js';
import { sanitizeChartParams } from '../../../shared/indicators/chartTypes.js';

// `timeframe` is the candle everything in a rule reads: entry, exit, filters and indicators.
// IMMEDIATE entry (buy at start time) and RISK_ONLY exit (hold until SL / CTC / profit lock /
// square-off) read no candles. INDICATOR_CANDLE_CONFIRM uses confirmIndicator and the trigger's priority.
// Fields an older file lacks get their defaults, and fields that are gone are dropped.
const STORE_VERSION = 5;

export const FILTER_BARS = ['auto', 'forming', 'closed'];

/** The candles a rule can read. */
export const TIMEFRAMES = ['ONE_MINUTE', 'TWO_MINUTE', 'THREE_MINUTE', 'FIVE_MINUTE', 'TEN_MINUTE', 'FIFTEEN_MINUTE', 'THIRTY_MINUTE', 'ONE_HOUR'];
/** When an indicator, graph + indicator or no-wick trigger acts: on every price, or once the candle has closed. */
export const TIMINGS = ['TICK', 'CLOSE'];

export const CONFIRM_MODE = 'INDICATOR_CANDLE_CONFIRM';
export const ENTRY_MODES = ['CANDLE_GREEN_TICK', 'CANDLE_GREEN_CLOSE', 'NOWICK_GREEN_TICK', 'INDICATOR', CONFIRM_MODE, 'IMMEDIATE'];
export const EXIT_MODES = ['CANDLE_RED_TICK_START', 'CANDLE_RED_CLOSE', 'NOWICK_RED_TICK', 'INDICATOR', CONFIRM_MODE, 'RISK_ONLY'];
// Which one decides an INDICATOR_CANDLE_CONFIRM entry or exit; the other one is only drawn on the chart.
export const PRIORITIES = ['INDICATOR', 'GRAPH'];
export const priorityOf = (trigger) => (PRIORITIES.includes(trigger?.priority) ? trigger.priority : 'INDICATOR');

/** A rule whose signal candles are the index (spot), which has no volume. */
export function readsSpotCandles(rule) {
    return Boolean(rule?.strikeSelection?.enabled) && rule?.signalSource === 'SPOT';
}

/** MCX trades until late in the evening, everything else ends at 15:40. */
const latestEndOf = ({ exchange }) => (String(exchange).toUpperCase() === 'MCX' ? LATEST_END_MCX : LATEST_END);

/** Does confirmIndicator decide the entry or the exit? */
function obeysConfirmIndicator(rule) {
    return [rule?.entryTrigger, rule?.exitTrigger].some((trigger) => trigger?.mode === CONFIRM_MODE && priorityOf(trigger) === 'INDICATOR');
}

/**
 * Settings that would make a rule impossible or silently never trade. Returns readable
 * messages (empty when the rule is fine). Checked on the rule as sent, before defaults
 * fill gaps, so a wrong value is reported instead of being replaced.
 */
export function validateRule(rule = {}) {
    const errors = scheduleErrors({ ...DEFAULT_ALGO_RULE.schedule, ...rule.schedule }, latestEndOf(rule));
    const indicator = rule.confirmIndicator;
    if (indicator !== undefined && indicator !== null && indicator !== '' && !CONFIRM_INDICATORS.includes(indicator)) {
        errors.push(['atr', 'volume'].includes(indicator)
            ? `${indicator === 'atr' ? 'ATR' : 'Volume'} has no bullish or bearish side, so it cannot confirm an entry or exit. Choose a directional indicator such as Supertrend (ATR and Volume still work as entry filters).`
            : `Unknown confirm indicator "${indicator}". Choose one of: ${CONFIRM_INDICATORS.join(', ')}.`);
    }
    const chosen = CONFIRM_INDICATORS.includes(indicator) ? indicator : DEFAULT_ALGO_RULE.confirmIndicator;
    const entryMode = rule.entryTrigger?.mode;
    if (obeysConfirmIndicator(rule) && readsSpotCandles(rule) && entryMode !== 'IMMEDIATE' && VOLUME_INDICATORS.includes(chosen)) {
        errors.push(`${chosen === 'vwap' ? 'VWAP' : 'OBV'} needs volume, and index (spot) candles have none, so this rule would never trade. Read the option contract candles instead, or pick another confirm indicator.`);
    }
    return errors;
}

export const DEFAULT_ALGO_RULE = {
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
    filterBar: 'auto',
    // INDICATOR_CANDLE_CONFIRM: the indicator next to the candles (see PRIORITIES).
    confirmIndicator: 'supertrend',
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
    schedule: {
        startTime: '09:20',
        noNewEntryAfter: '14:45',
        squareOffTime: '15:15'
    },
    entryTrigger: {
        mode: 'CANDLE_GREEN_TICK',
        timing: 'TICK',
        tickBufferPoints: 0,
        indicatorCondition: 'SMA_CROSS_UP'
    },
    exitTrigger: {
        mode: 'CANDLE_RED_TICK_START',
        timing: 'TICK',
        tickBufferPoints: 0,
        indicatorCondition: 'SMA_CROSS_DOWN'
    }
};

const ALLOWED_CHART_TYPES = [
    'candle',
    'bar',
    'heikin',
    'renko',
    'linebreak',
    'pnf',
    'line',
    'area',
    'baseline',
    'histogram',
    'mountain',
    'step'
];

export class AlgoRuleStore {
    constructor(filePath = path.join(process.cwd(), '.cache', 'algo-rules.json')) {
        this.filePath = filePath;
        this.rules = [];
        // Master switch: a rule runs only while this is on AND the rule is on.
        // Turning the master off never rewrites the per-rule switches.
        this.masterEnabled = true;
        // Persisted pause (set by Exit All): blocks new entries only while exits keep running.
        this.entriesPaused = false;
        this.pauseReason = null;
        this.loaded = false;
        this.writeQueue = Promise.resolve();
    }

    normalizeRule(rule = {}) {
        const normalized = {
            ...DEFAULT_ALGO_RULE,
            ...rule,
            strikeSelection: { ...DEFAULT_ALGO_RULE.strikeSelection, ...(rule.strikeSelection || {}) },
            schedule: { ...DEFAULT_ALGO_RULE.schedule, ...(rule.schedule || {}) },
            entryTrigger: { ...DEFAULT_ALGO_RULE.entryTrigger, ...(rule.entryTrigger || {}) },
            exitTrigger: { ...DEFAULT_ALGO_RULE.exitTrigger, ...(rule.exitTrigger || {}) }
        };
        normalized.id = String(normalized.id || 'default');
        normalized.enabled = Boolean(normalized.enabled);
        // Set by stopAfterLoss(); switching the rule on ends it.
        if (normalized.enabled || normalized.stoppedByLoss !== true) delete normalized.stoppedByLoss;
        if (!normalized.enabled || !Array.isArray(normalized.stoppedSides)) delete normalized.stoppedSides;
        normalized.lots = Math.max(1, Math.floor(Number(normalized.lots) || 1));
        normalized.maxEntriesPerDay = Math.max(0, Math.floor(Number(normalized.maxEntriesPerDay) || 0));
        // Waits between two trades of older versions: a rule buys again as soon as its signal is there.
        delete normalized.reentryDelaySec;
        delete normalized.allowSameCandleReentry;
        normalized.filterBar = FILTER_BARS.includes(rule.filterBar) ? rule.filterBar : 'auto';
        normalized.confirmIndicator = CONFIRM_INDICATORS.includes(rule.confirmIndicator) ? rule.confirmIndicator : DEFAULT_ALGO_RULE.confirmIndicator;
        // Older versions combined the two (exitLogic). Only "candle only" meant the graph.
        if (rule.exitLogic === 'CANDLE_ONLY') normalized.exitTrigger.priority ??= 'GRAPH';
        delete normalized.exitLogic;
        for (const trigger of [normalized.entryTrigger, normalized.exitTrigger]) trigger.priority = priorityOf(trigger);
        normalized.signalSource = normalized.signalSource === 'SPOT' ? 'SPOT' : 'CONTRACT';
        normalized.chartType = ALLOWED_CHART_TYPES.includes(String(normalized.chartType || '').toLowerCase())
            ? String(normalized.chartType).toLowerCase()
            : 'candle';
        // Box size / line count / reversal for the Renko, Line Break and Point & Figure chart types.
        normalized.chartParams = sanitizeChartParams(rule.chartParams || {});
        normalized.accountId = normalized.accountId ? String(normalized.accountId).trim() : null;
        normalized.symboltoken = String(normalized.symboltoken || '').trim();
        normalized.exchange = String(normalized.exchange || 'NSE').toUpperCase();
        normalized.tradingsymbol = String(normalized.tradingsymbol || '').trim().toUpperCase();
        normalized.schedule = usableSchedule(normalized.schedule, DEFAULT_ALGO_RULE.schedule, latestEndOf(normalized));
        // No-wick rules act live now; older saved close versions move over.
        if (normalized.entryTrigger.mode === 'NOWICK_GREEN_CLOSE') normalized.entryTrigger.mode = 'NOWICK_GREEN_TICK';
        if (normalized.exitTrigger.mode === 'NOWICK_RED_CLOSE') normalized.exitTrigger.mode = 'NOWICK_RED_TICK';
        if (!ENTRY_MODES.includes(normalized.entryTrigger.mode)) normalized.entryTrigger.mode = DEFAULT_ALGO_RULE.entryTrigger.mode;
        if (!EXIT_MODES.includes(normalized.exitTrigger.mode)) normalized.exitTrigger.mode = DEFAULT_ALGO_RULE.exitTrigger.mode;
        // Spot-candle CE/PE flipping needs a candle entry; a start-time entry trades the contracts.
        if (normalized.entryTrigger.mode === 'IMMEDIATE') normalized.signalSource = 'CONTRACT';
        for (const trigger of [normalized.entryTrigger, normalized.exitTrigger]) {
            if (!TIMINGS.includes(trigger.timing)) trigger.timing = 'TICK';
        }
        normalized.entryTrigger.tickBufferPoints = Math.max(0, Number(normalized.entryTrigger.tickBufferPoints) || 0);
        normalized.entryTrigger.wickTolerancePoints = Math.max(0, Number(normalized.entryTrigger.wickTolerancePoints) || 0);
        normalized.exitTrigger.wickTolerancePoints = Math.max(0, Number(normalized.exitTrigger.wickTolerancePoints) || 0);
        // Entry filters: every enabled one must agree before a trade is taken.
        const seenFilters = new Set();
        normalized.entryFilters = (Array.isArray(rule.entryFilters) ? rule.entryFilters : [])
            .map((f) => ({ indicator: String(f?.indicator || ''), enabled: f?.enabled !== false }))
            .filter((f) => FILTER_INDICATORS.includes(f.indicator) && !seenFilters.has(f.indicator) && seenFilters.add(f.indicator))
            .slice(0, FILTER_INDICATORS.length);
        normalized.exitTrigger.tickBufferPoints = Math.max(0, Number(normalized.exitTrigger.tickBufferPoints) || 0);

        const sel = normalized.strikeSelection;
        sel.enabled = Boolean(sel.enabled);
        sel.underlying = String(sel.underlying || 'NIFTY').trim().toUpperCase();
        sel.expiry = String(sel.expiry || '').trim().toUpperCase();
        const rawOptType = String(sel.optionType || 'BOTH').trim().toUpperCase();
        sel.optionType = ['CE', 'PE', 'BOTH'].includes(rawOptType) ? rawOptType : 'BOTH';
        if (!['ATM_OFFSET', 'DELTA', 'EXACT_STRIKE'].includes(sel.mode)) sel.mode = 'ATM_OFFSET';
        const moneyness = String(sel.moneyness || 'ATM').trim().toUpperCase().replace(/\s+/g, '');
        sel.moneyness = /^(ITM[1-9]\d*|OTM[1-9]\d*|ATM)$/.test(moneyness) ? moneyness : 'ATM';
        const parsedDelta = Math.abs(Number(sel.targetDelta));
        sel.targetDelta = Number.isFinite(parsedDelta) && parsedDelta > 0
            ? Math.min(0.99, Math.max(0.01, parsedDelta))
            : 0.5;
        sel.strikePrice = Math.max(0, Number(sel.strikePrice) || 0);

        if (!TIMEFRAMES.includes(normalized.timeframe)) normalized.timeframe = DEFAULT_ALGO_RULE.timeframe;
        return normalized;
    }

    async load() {
        if (this.loaded) return this.rules;
        try {
            const parsed = JSON.parse(await readFile(this.filePath, 'utf8'));
            const rawRules = Array.isArray(parsed?.rules) ? parsed.rules : [];
            this.rules = rawRules.map((rule) => this.normalizeRule(rule));
            this.masterEnabled = typeof parsed?.masterEnabled === 'boolean' ? parsed.masterEnabled : true;
            this.entriesPaused = parsed?.entriesPaused === true;
            this.pauseReason = this.entriesPaused ? (parsed?.pauseReason || 'PAUSED') : null;
        } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
            this.rules = [];
            this.masterEnabled = true;
            this.entriesPaused = false;
            this.pauseReason = null;
        }
        this.loaded = true;
        return this.rules;
    }

    async persist() {
        await writeFileAtomic(this.filePath, JSON.stringify({
            version: STORE_VERSION,
            updatedAt: new Date().toISOString(),
            masterEnabled: this.masterEnabled,
            entriesPaused: this.entriesPaused,
            pauseReason: this.pauseReason,
            rules: this.rules
        }, null, 2));
    }

    enqueuePersist() {
        const operation = this.writeQueue.catch(() => {}).then(() => this.persist());
        this.writeQueue = operation.catch(() => {});
        return operation;
    }

    async list() {
        await this.load();
        return this.rules;
    }

    /** The new rule counts from the moment of this call; the promise waits for the disk. */
    async saveRule(rule) {
        if (!this.loaded) await this.load();
        const errors = validateRule(rule);
        if (errors.length) {
            const error = new Error(errors.join(' '));
            error.statusCode = 400;
            error.validation = errors;
            throw error;
        }
        const normalized = this.normalizeRule(rule);
        const index = this.rules.findIndex((item) => item.id === normalized.id);
        // A side stopped by its loss stays so when the rule is saved again; only OFF and ON starts it.
        const stoppedSides = normalized.enabled && normalized.strikeSelection.optionType === 'BOTH' ? this.rules[index]?.stoppedSides : null;
        if (stoppedSides) normalized.stoppedSides = stoppedSides;
        else delete normalized.stoppedSides;
        if (index >= 0) this.rules[index] = normalized;
        else this.rules.push(normalized);
        await this.enqueuePersist();
        return normalized;
    }

    /**
     * Stops one side ('CE' or 'PE') of a CE + PE rule after its stop loss, at once; the promise waits for the disk.
     * When nothing of the rule is left to trade (side null: it has one side only), the rule is switched off.
     */
    stopAfterLoss(rule, side = null) {
        const stopped = new Set([...(rule.stoppedSides || []), side]);
        if (side && stopped.size < 2) {
            rule.stoppedSides = [...stopped];
        } else {
            rule.enabled = false;
            rule.stoppedByLoss = true;
            delete rule.stoppedSides;
        }
        return this.enqueuePersist();
    }

    async setMasterEnabled(enabled) {
        await this.load();
        this.masterEnabled = Boolean(enabled);
        if (this.masterEnabled) {
            this.entriesPaused = false;
            this.pauseReason = null;
        }
        await this.enqueuePersist();
        return this.masterEnabled;
    }

    async setEntriesPaused(paused, reason = null) {
        await this.load();
        this.entriesPaused = Boolean(paused);
        this.pauseReason = this.entriesPaused ? (reason || 'MANUAL_EXIT_ALL') : null;
        await this.enqueuePersist();
        return this.entriesPaused;
    }

    async deleteRule(id) {
        if (!this.loaded) await this.load();
        this.rules = this.rules.filter((rule) => rule.id !== id);
        await this.enqueuePersist();
        return this.rules;
    }
}
