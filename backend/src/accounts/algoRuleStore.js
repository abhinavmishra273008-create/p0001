import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { CONFIRM_INDICATORS, FILTER_INDICATORS, VOLUME_INDICATORS } from './indicatorEvaluator.js';
import { LATEST_END, LATEST_END_MCX, scheduleErrors, usableSchedule } from './ruleSchedule.js';
import { writeFileAtomic } from '../services/atomicFile.js';
import { sanitizeChartParams } from '../../../shared/indicators/chartTypes.js';

// v4: candle entry/exit modes are back. `timeframe` is fixed to ONE_MINUTE so it
// never changes how a rule trades; the chart has its own view switch. IMMEDIATE entry (buy at start time)
// and RISK_ONLY exit (hold until SL / CTC / profit lock / square-off) stay as options.
// v5: re-entry gaps are settings for every mode: reentryDelaySec (default 0 for candle rules,
// 30 s for start-time rules), allowSameCandleReentry, and filterBar (which bar filters judge).
// v4 files kept candle rules' saved delay unused, so it migrates to 0 to trade as before.
// INDICATOR_CANDLE_CONFIRM (entry and exit mode) adds confirmIndicator and exitLogic; older
// files simply get their defaults, so the version stays 5.
const STORE_VERSION = 5;

export const FILTER_BARS = ['auto', 'forming', 'closed'];

/** Re-entry delay when a rule does not set one: candle rules none, start-time rules 30 s. */
export function defaultReentryDelaySec(entryMode) {
    return entryMode === 'IMMEDIATE' ? 30 : 0;
}

export const CONFIRM_MODE = 'INDICATOR_CANDLE_CONFIRM';
export const ENTRY_MODES = ['CANDLE_GREEN_TICK', 'CANDLE_GREEN_CLOSE', 'NOWICK_GREEN_TICK', 'INDICATOR', CONFIRM_MODE, 'IMMEDIATE'];
export const EXIT_MODES = ['CANDLE_RED_TICK_START', 'CANDLE_RED_CLOSE', 'NOWICK_RED_TICK', 'INDICATOR', CONFIRM_MODE, 'RISK_ONLY'];
// How INDICATOR_CANDLE_CONFIRM exits combine (for a CE / buy; a spot-read PE uses the mirror):
//   AND            indicator bearish AND candle red (default)
//   OR             either one
//   INDICATOR_ONLY indicator bearish, whatever the candle
//   CANDLE_ONLY    candle red, whatever the indicator
export const EXIT_LOGICS = ['AND', 'OR', 'INDICATOR_ONLY', 'CANDLE_ONLY'];

/** A rule whose signal candles are the index (spot), which has no volume. */
export function readsSpotCandles(rule) {
    return Boolean(rule?.strikeSelection?.enabled) && rule?.signalSource === 'SPOT';
}

/** MCX trades until late in the evening, everything else ends at 15:40. */
const latestEndOf = ({ exchange }) => (String(exchange).toUpperCase() === 'MCX' ? LATEST_END_MCX : LATEST_END);

export function usesConfirmMode(rule) {
    return rule?.entryTrigger?.mode === CONFIRM_MODE || rule?.exitTrigger?.mode === CONFIRM_MODE;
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
    const logic = rule.exitLogic;
    if (logic !== undefined && logic !== null && logic !== '' && !EXIT_LOGICS.includes(logic)) {
        errors.push(`Unknown exit logic "${logic}". Choose one of: ${EXIT_LOGICS.join(', ')}.`);
    }
    const chosen = CONFIRM_INDICATORS.includes(indicator) ? indicator : DEFAULT_ALGO_RULE.confirmIndicator;
    const entryMode = rule.entryTrigger?.mode;
    if (usesConfirmMode(rule) && readsSpotCandles(rule) && entryMode !== 'IMMEDIATE' && VOLUME_INDICATORS.includes(chosen)) {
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
    reentryDelaySec: 0,
    allowSameCandleReentry: false,
    filterBar: 'auto',
    // INDICATOR_CANDLE_CONFIRM: the indicator whose state must agree with the candle colour,
    // and how its exit combines the two (see EXIT_LOGICS).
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
    schedule: {
        startTime: '09:20',
        noNewEntryAfter: '14:45',
        squareOffTime: '15:15'
    },
    entryTrigger: {
        mode: 'CANDLE_GREEN_TICK',
        tickBufferPoints: 0,
        indicatorCondition: 'SMA_CROSS_UP'
    },
    exitTrigger: {
        mode: 'CANDLE_RED_TICK_START',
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
        normalized.lots = Math.max(1, Math.floor(Number(normalized.lots) || 1));
        normalized.maxEntriesPerDay = Math.max(0, Math.floor(Number(normalized.maxEntriesPerDay) || 0));
        normalized.allowSameCandleReentry = rule.allowSameCandleReentry === true;
        normalized.filterBar = FILTER_BARS.includes(rule.filterBar) ? rule.filterBar : 'auto';
        normalized.confirmIndicator = CONFIRM_INDICATORS.includes(rule.confirmIndicator) ? rule.confirmIndicator : DEFAULT_ALGO_RULE.confirmIndicator;
        normalized.exitLogic = EXIT_LOGICS.includes(rule.exitLogic) ? rule.exitLogic : DEFAULT_ALGO_RULE.exitLogic;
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
        // After the entry mode is final: the delay's default depends on it.
        const rawDelay = rule.reentryDelaySec;
        const delay = rawDelay === null || rawDelay === undefined || rawDelay === '' ? NaN : Number(rawDelay);
        normalized.reentryDelaySec = Number.isFinite(delay)
            ? Math.min(3600, Math.max(0, Math.floor(delay)))
            : defaultReentryDelaySec(normalized.entryTrigger.mode);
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

        // The timeframe is not a setting: candle rules always read 1-minute candles,
        // so only the entry/exit rules and risk management decide trades.
        normalized.timeframe = 'ONE_MINUTE';
        return normalized;
    }

    async load() {
        if (this.loaded) return this.rules;
        try {
            const parsed = JSON.parse(await readFile(this.filePath, 'utf8'));
            const rawRules = Array.isArray(parsed?.rules) ? parsed.rules : [];
            const version = Number(parsed?.version) || 0;
            this.rules = rawRules.map((rule) => {
                // Before v5 the delay only applied to start-time rules: candle rules keep trading with none.
                const candleRule = String(rule?.entryTrigger?.mode || DEFAULT_ALGO_RULE.entryTrigger.mode) !== 'IMMEDIATE';
                return this.normalizeRule(version < 5 && candleRule ? { ...rule, reentryDelaySec: 0 } : rule);
            });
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
        if (index >= 0) this.rules[index] = normalized;
        else this.rules.push(normalized);
        await this.enqueuePersist();
        return normalized;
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
