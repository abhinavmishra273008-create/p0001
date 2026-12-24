import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { FILTER_BARS } from './algoRuleStore.js';
import { FILTER_INDICATORS } from './indicatorEvaluator.js';

export const HA_HOLD_STRATEGY_ID = 'haHold';
export const HA_HOLD_ENTRY_MODES = ['CANDLE_GREEN_TICK', 'CANDLE_GREEN_CLOSE'];
// Legacy entry modes accepted on read/save and normalized to original-candle modes.
const LEGACY_ENTRY_MODE_MAP = {
    HA_GREEN_TICK: 'CANDLE_GREEN_TICK',
    HA_GREEN_CLOSE: 'CANDLE_GREEN_CLOSE'
};

const STORE_VERSION = 2;

export const DEFAULT_HA_HOLD_RISK = {
    ctc_enabled: false,
    ctc_trigger_points: 10,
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
    // Required before Algo 2 starts: user must set maxEntriesPerDay (>= 1),
    // reentryDelaySec (>= 0), and haHold.stopBufferPts (>= 0; warn if 0).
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
        // When false and C2C is off, falling below entry changes chart color only, not the trade.
        // Omitting initialStopEnabled with a numeric stopBufferPts keeps Initial Stop enabled.
        initialStopEnabled: true,
        stopBufferPts: null,
        targetPts: 0
    }
};

function parseHHMM(value) {
    const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value || ''));
    return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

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
        errors.push('ctc_trigger_points must be a non-negative number.');
    }
    if (!Number.isFinite(lock) || lock < 0) {
        errors.push('ctc_lock_points must be a non-negative number.');
    }
    // Note: ctc_trigger_points === 0 && ctc_lock_points === 0 is valid when C2C is enabled:
    // it means "arm as soon as the trade moves into any profit (> entry) and exit on return to entry".
    if (Number.isFinite(trigger) && Number.isFinite(lock) && (trigger > 0 || lock > 0) && lock >= trigger) {
        errors.push(`ctc_lock_points (${lock}) must be strictly less than ctc_trigger_points (${trigger}).`);
    }

    if (raw.universal_profit_mode !== undefined && !HA_HOLD_UNIVERSAL_PROFIT_MODES.includes(raw.universal_profit_mode)) {
        errors.push(`Unsupported universal_profit_mode "${raw.universal_profit_mode}".`);
    }
    if (raw.universal_profit_value !== undefined) {
        const upv = Number(raw.universal_profit_value);
        if (!Number.isFinite(upv) || upv < 0) {
            errors.push('universal_profit_value must be a non-negative number.');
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
 * Validates an Algo 2 rule.
 * When `requireStartFields` is true (or `rule.enabled === true`), stopBufferPts,
 * maxEntriesPerDay (>= 1) and reentryDelaySec (>= 0) MUST be explicitly entered.
 */
export function validateHaHoldRule(rule = {}, { requireStartFields = false } = {}) {
    const errors = [];
    const sch = rule.schedule || {};
    const start = sch.startTime !== undefined ? parseHHMM(sch.startTime) : parseHHMM(DEFAULT_HA_HOLD_RULE.schedule.startTime);
    const noEntry = sch.noNewEntryAfter !== undefined ? parseHHMM(sch.noNewEntryAfter) : parseHHMM(DEFAULT_HA_HOLD_RULE.schedule.noNewEntryAfter);
    const squareOff = sch.squareOffTime !== undefined ? parseHHMM(sch.squareOffTime) : parseHHMM(DEFAULT_HA_HOLD_RULE.schedule.squareOffTime);
    if (start == null || noEntry == null || squareOff == null) {
        errors.push('Schedule times must be HH:MM (24-hour IST).');
    } else if (!(start < noEntry && noEntry <= squareOff)) {
        errors.push('Schedule must satisfy startTime < noNewEntryAfter <= squareOffTime.');
    }

    const hh = rule.haHold || {};
    const mustHaveStartInputs = requireStartFields || rule.enabled === true;
    const initialStopEnabled = hh.initialStopEnabled !== false;

    if (initialStopEnabled) {
        if (isMissingNumber(hh.stopBufferPts)) {
            if (mustHaveStartInputs) {
                errors.push('Initial stop buffer (stopBufferPts) must be entered (>= 0) before starting Algo 2.');
            }
        } else if (Number(hh.stopBufferPts) < 0) {
            errors.push('stopBufferPts must be >= 0.');
        }
    } else if (!isMissingNumber(hh.stopBufferPts) && Number(hh.stopBufferPts) < 0) {
        errors.push('stopBufferPts must be >= 0.');
    }

    if (hh.targetPts !== undefined && hh.targetPts !== null && hh.targetPts !== '') {
        const t = Number(hh.targetPts);
        if (!Number.isFinite(t) || t < 0) {
            errors.push('targetPts must be a non-negative number.');
        }
    }

    if (isMissingNumber(rule.maxEntriesPerDay)) {
        if (mustHaveStartInputs) {
            errors.push('Max trades per day (maxEntriesPerDay) must be entered (>= 1) before starting Algo 2.');
        }
    } else {
        const m = Number(rule.maxEntriesPerDay);
        if (!Number.isInteger(m) || m < 1) {
            errors.push('maxEntriesPerDay must be an integer >= 1.');
        }
    }

    if (isMissingNumber(rule.reentryDelaySec)) {
        if (mustHaveStartInputs) {
            errors.push('Re-entry delay (reentryDelaySec) must be entered (>= 0) before starting Algo 2.');
        }
    } else {
        const d = Number(rule.reentryDelaySec);
        if (!Number.isFinite(d) || d < 0 || d > 3600) {
            errors.push('reentryDelaySec must be between 0 and 3600 seconds.');
        }
    }

    const entryMode = rule.entryTrigger?.mode;
    if (entryMode !== undefined && normalizeEntryMode(entryMode) === null) {
        errors.push(`Unsupported Algo 2 entryTrigger.mode "${entryMode}". Use CANDLE_GREEN_TICK or CANDLE_GREEN_CLOSE.`);
    }

    if (rule.strikeSelection?.enabled && rule.strikeSelection.mode === 'EXACT_STRIKE' && !(Number(rule.strikeSelection.strikePrice) > 0)) {
        errors.push('Exact strike mode requires a positive strikePrice.');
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
    constructor(filePath = path.join(process.cwd(), '.cache', 'algo-rules-haHold.json'), { defaultRiskProvider = null } = {}) {
        this.namespace = HA_HOLD_STRATEGY_ID;
        this.filePath = filePath;
        this.defaultRiskProvider = typeof defaultRiskProvider === 'function' ? defaultRiskProvider : null;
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

    seedDefaultRisk() {
        const external = this.defaultRiskProvider?.();
        if (external && typeof external === 'object') {
            return normalizeHaHoldRisk(external, DEFAULT_HA_HOLD_RISK);
        }
        return { ...DEFAULT_HA_HOLD_RISK };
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
            const seededRisk = this.seedDefaultRisk();
            this.settings = {
                allowSameContractAcrossStrategies: parsed?.settings?.allowSameContractAcrossStrategies === true,
                risk: parsed?.settings?.risk ? normalizeHaHoldRisk(parsed.settings.risk, seededRisk) : seededRisk
            };
        } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
            this.rules = [];
            this.masterEnabled = true;
            this.entriesPaused = false;
            this.pauseReason = null;
            this.settings = {
                allowSameContractAcrossStrategies: false,
                risk: this.seedDefaultRisk()
            };
        }
        this.loaded = true;
        return this.rules;
    }

    async persist() {
        await mkdir(path.dirname(this.filePath), { recursive: true });
        const tempPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
        await writeFile(tempPath, JSON.stringify({
            version: STORE_VERSION,
            namespace: this.namespace,
            updatedAt: new Date().toISOString(),
            masterEnabled: this.masterEnabled,
            entriesPaused: this.entriesPaused,
            pauseReason: this.pauseReason,
            settings: this.settings,
            rules: this.rules
        }, null, 2), { mode: 0o600 });
        await rename(tempPath, this.filePath);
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

    async saveRule(rule, options = {}) {
        await this.load();
        const errors = validateHaHoldRule(rule, options);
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
        await this.load();
        const before = this.rules.length;
        this.rules = this.rules.filter((item) => item.id !== id);
        if (this.rules.length !== before) await this.enqueuePersist();
        return this.rules;
    }
}
