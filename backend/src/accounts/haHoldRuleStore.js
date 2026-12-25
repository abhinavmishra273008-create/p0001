import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { FILTER_BARS } from './algoRuleStore.js';
import { FILTER_INDICATORS } from './indicatorEvaluator.js';
import { scheduleErrors, usableSchedule } from './ruleSchedule.js';
import { writeFileAtomic } from '../services/atomicFile.js';

export const HA_HOLD_STRATEGY_ID = 'haHold';
export const HA_HOLD_ENTRY_MODES = ['CANDLE_GREEN_TICK', 'CANDLE_GREEN_CLOSE'];
// Legacy entry modes accepted on read/save and normalized to original-candle modes.
const LEGACY_ENTRY_MODE_MAP = {
    HA_GREEN_TICK: 'CANDLE_GREEN_TICK',
    HA_GREEN_CLOSE: 'CANDLE_GREEN_CLOSE'
};

// v3: C2C is part of the strategy and on by default. Before, its first values were copied from the risk
// panel of Algo 1, where it is off.
const STORE_VERSION = 3;

export const DEFAULT_HA_HOLD_RISK = {
    // C2C (cost to cost): once the price was above the initial cost, a trade is sold when the price is back at
    // it. From `trigger` points above the cost, the stop moves up to `lock` points above it (trigger 0: never).
    ctc_enabled: true,
    ctc_trigger_points: 0,
    ctc_lock_points: 0,
    // Algo 2 universal profit: once all of today's Algo 2 trades (closed + open) make this much,
    // every Algo 2 position is closed and Algo 2 takes no new entry until the next day.
    // AMOUNT = rupees, PERCENT = % of trading capital. 0 = off.
    universal_profit_mode: 'AMOUNT',
    universal_profit_value: 0
};

export const HA_HOLD_UNIVERSAL_PROFIT_MODES = ['AMOUNT', 'PERCENT'];

export const DEFAULT_HA_HOLD_SETTINGS = {
    allowSameContractAcrossStrategies: false,
    risk: { ...DEFAULT_HA_HOLD_RISK }
};

export const DEFAULT_HA_HOLD_RULE = {
    id: 'ha-hold-default',
    strategyId: HA_HOLD_STRATEGY_ID,
    enabled: false,
    lots: 1,
    // Always evaluate the option contract's own original 1-min candle (never SPOT / never Heikin-Ashi).
    signalSource: 'CONTRACT',
    chartType: 'candle',
    symboltoken: '',
    exchange: 'NSE',
    tradingsymbol: '',
    timeframe: 'ONE_MINUTE',
    accountId: null,
    // Required before Algo 2 starts: the user must set maxEntriesPerDay (>= 1), reentryDelaySec (>= 0), and
    // either haHold.stopBufferPts (>= 0; warn if 0) or haHold.initialStopEnabled: false.
    maxEntriesPerDay: null,
    allowSameCandleReentry: false,
    reentryDelaySec: null,
    entryFilters: [],
    filterBar: 'auto',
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
        tickBufferPoints: 0
    },
    haHold: {
        // When false, a trade that only falls stays open until the square-off time.
        // Omitting initialStopEnabled with a numeric stopBufferPts keeps Initial Stop enabled.
        initialStopEnabled: true,
        stopBufferPts: null,
        targetPts: 0
    }
};

const isMissingNumber = (val) => val === null || val === undefined || val === '' || !Number.isFinite(Number(val));

export function normalizeEntryMode(mode) {
    const key = String(mode || '').trim();
    if (HA_HOLD_ENTRY_MODES.includes(key)) return key;
    if (LEGACY_ENTRY_MODE_MAP[key]) return LEGACY_ENTRY_MODE_MAP[key];
    return null;
}

/** Validate per-strategy Algo 2 risk block (C2C + Universal Profit). */
export function validateHaHoldRisk(raw = {}, fallback = DEFAULT_HA_HOLD_RISK) {
    const errors = [];
    const base = { ...DEFAULT_HA_HOLD_RISK, ...(fallback || {}) };
    const ctcEnabled = raw.ctc_enabled !== undefined ? Boolean(raw.ctc_enabled) : Boolean(base.ctc_enabled);
    const trigger = raw.ctc_trigger_points !== undefined ? Number(raw.ctc_trigger_points) : Number(base.ctc_trigger_points);
    const lock = raw.ctc_lock_points !== undefined ? Number(raw.ctc_lock_points) : Number(base.ctc_lock_points);

    if (!Number.isFinite(trigger) || trigger < 0) {
        errors.push('C2C: the trigger must be 0 or more points.');
    }
    if (!Number.isFinite(lock) || lock < 0) {
        errors.push('C2C: the lock must be 0 or more points.');
    }
    if (Number.isFinite(trigger) && Number.isFinite(lock) && (trigger > 0 || lock > 0) && lock >= trigger) {
        errors.push(`C2C: the lock (${lock}) must be less than the trigger (${trigger}).`);
    }

    if (raw.universal_profit_mode !== undefined && !HA_HOLD_UNIVERSAL_PROFIT_MODES.includes(raw.universal_profit_mode)) {
        errors.push(`Unsupported universal_profit_mode "${raw.universal_profit_mode}".`);
    }
    if (raw.universal_profit_value !== undefined) {
        const upv = Number(raw.universal_profit_value);
        if (!Number.isFinite(upv) || upv < 0) {
            errors.push('The universal profit must be 0 or more.');
        }
    }
    return errors;
}

/** Non-blocking warnings for an Algo 2 rule (e.g. stopBufferPts === 0). */
export function getHaHoldWarnings(rule = {}) {
    const warnings = [];
    const rawBuf = rule?.haHold?.stopBufferPts;
    if (!isMissingNumber(rawBuf) && Number(rawBuf) === 0) {
        warnings.push('Initial stop buffer is 0 — stop sits directly at fill price and may trigger on immediate tick noise.');
    }
    return warnings;
}

/**
 * What is wrong with an Algo 2 rule, in words for the screen. A rule that is switched on must have a stop (or a
 * clear "no stop"), a maximum of trades and a re-entry delay; one that is off may still miss them.
 */
export function validateHaHoldRule(rule = {}) {
    // The market this strategy is made for ends at 15:40.
    const errors = scheduleErrors({ ...DEFAULT_HA_HOLD_RULE.schedule, ...rule.schedule });
    const on = rule.enabled === true;
    const hh = rule.haHold || {};

    if (isMissingNumber(hh.stopBufferPts)) {
        if (on && hh.initialStopEnabled !== false) errors.push('Choose a stop: enter the points of the Initial Stop, or choose to trade without one.');
    } else if (Number(hh.stopBufferPts) < 0) {
        errors.push('The Initial Stop must be 0 or more points.');
    }

    if (hh.targetPts !== undefined && hh.targetPts !== null && hh.targetPts !== '') {
        const t = Number(hh.targetPts);
        if (!Number.isFinite(t) || t < 0) {
            errors.push('The Profit Target must be 0 or more points.');
        }
    }

    if (isMissingNumber(rule.maxEntriesPerDay)) {
        if (on) errors.push('Enter Max Trades / Day (1 or more) before you switch the rule on.');
    } else {
        const m = Number(rule.maxEntriesPerDay);
        if (!Number.isInteger(m) || m < 1) {
            errors.push('Max Trades / Day must be a whole number, 1 or more.');
        }
    }

    if (isMissingNumber(rule.reentryDelaySec)) {
        if (on) errors.push('Enter the Re-entry Delay (0 or more seconds) before you switch the rule on.');
    } else {
        const d = Number(rule.reentryDelaySec);
        if (!Number.isFinite(d) || d < 0 || d > 3600) {
            errors.push('The Re-entry Delay must be between 0 and 3600 seconds.');
        }
    }

    const entryMode = rule.entryTrigger?.mode;
    if (entryMode !== undefined && normalizeEntryMode(entryMode) === null) {
        errors.push(`Unknown entry mode "${entryMode}". Use CANDLE_GREEN_TICK or CANDLE_GREEN_CLOSE.`);
    }

    if (rule.strikeSelection?.enabled && rule.strikeSelection.mode === 'EXACT_STRIKE' && !(Number(rule.strikeSelection.strikePrice) > 0)) {
        errors.push('Enter the exact strike price.');
    }

    return errors;
}

export function normalizeHaHoldRisk(raw = {}, fallback = DEFAULT_HA_HOLD_RISK) {
    const base = { ...DEFAULT_HA_HOLD_RISK, ...(fallback || {}) };
    const num = (val, def, min = 0) => {
        const n = Number(val);
        return Number.isFinite(n) && n >= min ? n : def;
    };
    return {
        ctc_enabled: raw.ctc_enabled !== undefined ? Boolean(raw.ctc_enabled) : Boolean(base.ctc_enabled),
        ctc_trigger_points: num(raw.ctc_trigger_points, base.ctc_trigger_points, 0),
        ctc_lock_points: num(raw.ctc_lock_points, base.ctc_lock_points, 0),
        universal_profit_mode: HA_HOLD_UNIVERSAL_PROFIT_MODES.includes(raw.universal_profit_mode)
            ? raw.universal_profit_mode
            : (HA_HOLD_UNIVERSAL_PROFIT_MODES.includes(base.universal_profit_mode) ? base.universal_profit_mode : 'AMOUNT'),
        universal_profit_value: num(raw.universal_profit_value, base.universal_profit_value ?? 0, 0)
    };
}

export class HaHoldRuleStore {
    constructor(filePath = path.join(process.cwd(), '.cache', 'algo-rules-haHold.json')) {
        this.namespace = HA_HOLD_STRATEGY_ID;
        this.filePath = filePath;
        this.rules = [];
        this.masterEnabled = true;
        // Persisted pause (set by Exit All): blocks new entries only while exits keep running.
        this.entriesPaused = false;
        this.pauseReason = null;
        this.settings = {
            allowSameContractAcrossStrategies: false,
            risk: { ...DEFAULT_HA_HOLD_RISK }
        };
        this.loaded = false;
        this.writeQueue = Promise.resolve();
    }

    normalizeRule(rule = {}) {
        const normalized = {
            ...DEFAULT_HA_HOLD_RULE,
            ...rule,
            strategyId: HA_HOLD_STRATEGY_ID,
            strikeSelection: { ...DEFAULT_HA_HOLD_RULE.strikeSelection, ...(rule.strikeSelection || {}) },
            schedule: { ...DEFAULT_HA_HOLD_RULE.schedule, ...(rule.schedule || {}) },
            entryTrigger: { ...DEFAULT_HA_HOLD_RULE.entryTrigger, ...(rule.entryTrigger || {}) },
            haHold: { ...DEFAULT_HA_HOLD_RULE.haHold, ...(rule.haHold || {}) }
        };
        normalized.id = String(normalized.id || 'ha-hold-default');
        normalized.enabled = Boolean(normalized.enabled);
        normalized.lots = Math.max(1, Math.floor(Number(normalized.lots) || 1));
        normalized.maxEntriesPerDay = isMissingNumber(rule.maxEntriesPerDay)
            ? null
            : Math.max(1, Math.floor(Number(rule.maxEntriesPerDay)));
        normalized.allowSameCandleReentry = rule.allowSameCandleReentry === true;
        normalized.reentryDelaySec = isMissingNumber(rule.reentryDelaySec)
            ? null
            : Math.min(3600, Math.max(0, Math.floor(Number(rule.reentryDelaySec))));

        // Strictly contract's own original 1-min candle (never SPOT, never Heikin-Ashi).
        normalized.signalSource = 'CONTRACT';
        normalized.chartType = 'candle';
        normalized.timeframe = 'ONE_MINUTE';
        normalized.accountId = normalized.accountId ? String(normalized.accountId).trim() : null;
        normalized.symboltoken = String(normalized.symboltoken || '').trim();
        normalized.exchange = String(normalized.exchange || 'NSE').toUpperCase();
        normalized.tradingsymbol = String(normalized.tradingsymbol || '').trim().toUpperCase();
        normalized.filterBar = FILTER_BARS.includes(rule.filterBar) ? rule.filterBar : 'auto';

        const seenFilters = new Set();
        normalized.entryFilters = (Array.isArray(rule.entryFilters) ? rule.entryFilters : [])
            .map((f) => ({ indicator: String(f?.indicator || ''), enabled: f?.enabled !== false }))
            .filter((f) => FILTER_INDICATORS.includes(f.indicator) && !seenFilters.has(f.indicator) && seenFilters.add(f.indicator))
            .slice(0, FILTER_INDICATORS.length);

        normalized.entryTrigger.mode = normalizeEntryMode(normalized.entryTrigger.mode) || DEFAULT_HA_HOLD_RULE.entryTrigger.mode;
        normalized.entryTrigger.tickBufferPoints = Math.max(0, Number(normalized.entryTrigger.tickBufferPoints) || 0);

        const rawHh = rule.haHold || {};
        normalized.schedule = usableSchedule(normalized.schedule, DEFAULT_HA_HOLD_RULE.schedule);
        if (rule.schedule?.squareOffAtEndTime !== undefined) {
            normalized.schedule.squareOffAtEndTime = rule.schedule.squareOffAtEndTime === true;
        }
        normalized.haHold = {
            initialStopEnabled: rawHh.initialStopEnabled !== false,
            stopBufferPts: isMissingNumber(rawHh.stopBufferPts) ? null : Math.max(0, Number(rawHh.stopBufferPts)),
            targetPts: isMissingNumber(rawHh.targetPts) ? 0 : Math.max(0, Number(rawHh.targetPts))
        };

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
            const risk = { ...parsed?.settings?.risk };
            // See STORE_VERSION: in an older file "off" was not a choice of the user.
            if (!(Number(parsed?.version) >= 3) && !risk.ctc_enabled) {
                delete risk.ctc_enabled;
                delete risk.ctc_trigger_points;
                delete risk.ctc_lock_points;
            }
            this.settings = {
                allowSameContractAcrossStrategies: parsed?.settings?.allowSameContractAcrossStrategies === true,
                risk: normalizeHaHoldRisk(risk)
            };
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
            namespace: this.namespace,
            updatedAt: new Date().toISOString(),
            masterEnabled: this.masterEnabled,
            entriesPaused: this.entriesPaused,
            pauseReason: this.pauseReason,
            settings: this.settings,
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

    getSettings() {
        return {
            allowSameContractAcrossStrategies: Boolean(this.settings.allowSameContractAcrossStrategies),
            risk: { ...this.settings.risk }
        };
    }

    async saveSettings(patch = {}) {
        await this.load();
        if (patch.risk && typeof patch.risk === 'object') {
            const errors = validateHaHoldRisk(patch.risk, this.settings.risk);
            if (errors.length) {
                const error = new Error(errors.join(' '));
                error.statusCode = 400;
                error.validation = errors;
                throw error;
            }
            this.settings.risk = normalizeHaHoldRisk(patch.risk, this.settings.risk);
        }
        if (patch.allowSameContractAcrossStrategies !== undefined) {
            this.settings.allowSameContractAcrossStrategies = Boolean(patch.allowSameContractAcrossStrategies);
        }
        await this.enqueuePersist();
        return this.getSettings();
    }

    /** The new rule counts from the moment of this call; the promise waits for the disk. */
    async saveRule(rule) {
        if (!this.loaded) await this.load();
        const errors = validateHaHoldRule(rule);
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
        const before = this.rules.length;
        this.rules = this.rules.filter((item) => item.id !== id);
        if (this.rules.length !== before) await this.enqueuePersist();
        return this.rules;
    }
}
