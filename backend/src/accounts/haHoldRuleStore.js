import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { FILTER_BARS } from './algoRuleStore.js';
import { FILTER_INDICATORS } from './indicatorEvaluator.js';

export const HA_HOLD_STRATEGY_ID = 'haHold';
export const HA_HOLD_ENTRY_MODES = ['HA_GREEN_TICK', 'HA_GREEN_CLOSE'];
export const HA_HOLD_EXIT_MODES = ['HA_RED_TICK', 'HA_RED_CLOSE'];
export const HA_HOLD_DISPLAY_MODES = ['REAL_WITH_SHADING', 'PAINT_GREEN'];

const STORE_VERSION = 1;

export const DEFAULT_HA_HOLD_RISK = {
    sl_enabled: false,
    sl_points: 10,
    ctc_enabled: false,
    ctc_trigger_points: 10,
    ctc_lock_points: 0,
    pl_enabled: false,
    pl_trigger_amount: 1000,
    pl_lock_amount: 500,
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
    signalSource: 'CONTRACT',
    chartType: 'heikin',
    symboltoken: '',
    exchange: 'NSE',
    tradingsymbol: '',
    timeframe: 'ONE_MINUTE',
    accountId: null,
    maxEntriesPerDay: 0,
    allowSameCandleReentry: false,
    reentryDelaySec: 0,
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
        mode: 'HA_GREEN_TICK',
        tickBufferPoints: 0
    },
    haHold: {
        costBufferPts: 1.0,
        armPts: 5.0,
        preArmExit: 'HA_RED_TICK',
        postCostExit: 'HA_RED_TICK',
        postCostSLPts: 10.0,
        holdDisplayMode: 'REAL_WITH_SHADING'
    }
};

function parseHHMM(value) {
    const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value || ''));
    return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

export function validateHaHoldRule(rule = {}, { liveTradingEnabled = false } = {}) {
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
    const costBufferPts = hh.costBufferPts !== undefined ? Number(hh.costBufferPts) : DEFAULT_HA_HOLD_RULE.haHold.costBufferPts;
    const armPts = hh.armPts !== undefined ? Number(hh.armPts) : DEFAULT_HA_HOLD_RULE.haHold.armPts;
    const postCostSLPts = hh.postCostSLPts !== undefined ? Number(hh.postCostSLPts) : DEFAULT_HA_HOLD_RULE.haHold.postCostSLPts;

    if (!Number.isFinite(costBufferPts) || costBufferPts < 0) {
        errors.push('costBufferPts must be a non-negative number.');
    }
    if (!Number.isFinite(armPts) || armPts <= 0) {
        errors.push('armPts must be greater than 0.');
    } else if (Number.isFinite(costBufferPts) && armPts <= costBufferPts) {
        errors.push(`armPts (${armPts}) must be greater than costBufferPts (${costBufferPts}).`);
    }
    if (!Number.isFinite(postCostSLPts) || postCostSLPts < 0) {
        errors.push('postCostSLPts must be a non-negative number.');
    }
    if (liveTradingEnabled && !(postCostSLPts > 0)) {
        errors.push('postCostSLPts cannot be disabled (must be > 0) while ENABLE_TRADING=true.');
    }

    const entryMode = rule.entryTrigger?.mode;
    if (entryMode !== undefined && !HA_HOLD_ENTRY_MODES.includes(entryMode)) {
        errors.push(`Unsupported HA Hold entryTrigger.mode "${entryMode}".`);
    }
    if (hh.preArmExit !== undefined && !HA_HOLD_EXIT_MODES.includes(hh.preArmExit)) {
        errors.push(`Unsupported preArmExit "${hh.preArmExit}".`);
    }
    if (hh.postCostExit !== undefined && !HA_HOLD_EXIT_MODES.includes(hh.postCostExit)) {
        errors.push(`Unsupported postCostExit "${hh.postCostExit}".`);
    }
    if (hh.holdDisplayMode !== undefined && !HA_HOLD_DISPLAY_MODES.includes(hh.holdDisplayMode)) {
        errors.push(`Unsupported holdDisplayMode "${hh.holdDisplayMode}".`);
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
        sl_enabled: raw.sl_enabled !== undefined ? Boolean(raw.sl_enabled) : Boolean(base.sl_enabled),
        sl_points: num(raw.sl_points, base.sl_points, 0),
        ctc_enabled: raw.ctc_enabled !== undefined ? Boolean(raw.ctc_enabled) : Boolean(base.ctc_enabled),
        ctc_trigger_points: num(raw.ctc_trigger_points, base.ctc_trigger_points, 0),
        ctc_lock_points: num(raw.ctc_lock_points, base.ctc_lock_points, 0),
        pl_enabled: raw.pl_enabled !== undefined ? Boolean(raw.pl_enabled) : Boolean(base.pl_enabled),
        pl_trigger_amount: num(raw.pl_trigger_amount, base.pl_trigger_amount, 0),
        pl_lock_amount: num(raw.pl_lock_amount, base.pl_lock_amount, 0),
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
        normalized.maxEntriesPerDay = Math.max(0, Math.floor(Number(normalized.maxEntriesPerDay) || 0));
        normalized.allowSameCandleReentry = rule.allowSameCandleReentry === true;
        const rawDelay = rule.reentryDelaySec;
        const delay = rawDelay === null || rawDelay === undefined || rawDelay === '' ? NaN : Number(rawDelay);
        normalized.reentryDelaySec = Number.isFinite(delay) ? Math.min(3600, Math.max(0, Math.floor(delay))) : 0;
        normalized.signalSource = normalized.signalSource === 'SPOT' ? 'SPOT' : 'CONTRACT';
        // Chart type is fixed to 1-min Heikin-Ashi for HA Hold.
        normalized.chartType = 'heikin';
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

        if (!HA_HOLD_ENTRY_MODES.includes(normalized.entryTrigger.mode)) {
            normalized.entryTrigger.mode = DEFAULT_HA_HOLD_RULE.entryTrigger.mode;
        }
        normalized.entryTrigger.tickBufferPoints = Math.max(0, Number(normalized.entryTrigger.tickBufferPoints) || 0);

        const hh = normalized.haHold;
        hh.costBufferPts = Number.isFinite(Number(hh.costBufferPts)) && Number(hh.costBufferPts) >= 0
            ? Number(hh.costBufferPts)
            : DEFAULT_HA_HOLD_RULE.haHold.costBufferPts;
        hh.armPts = Number.isFinite(Number(hh.armPts)) && Number(hh.armPts) > hh.costBufferPts
            ? Number(hh.armPts)
            : Math.max(DEFAULT_HA_HOLD_RULE.haHold.armPts, hh.costBufferPts + 1);
        hh.postCostSLPts = Number.isFinite(Number(hh.postCostSLPts)) && Number(hh.postCostSLPts) >= 0
            ? Number(hh.postCostSLPts)
            : DEFAULT_HA_HOLD_RULE.haHold.postCostSLPts;
        if (!HA_HOLD_EXIT_MODES.includes(hh.preArmExit)) hh.preArmExit = DEFAULT_HA_HOLD_RULE.haHold.preArmExit;
        if (!HA_HOLD_EXIT_MODES.includes(hh.postCostExit)) hh.postCostExit = DEFAULT_HA_HOLD_RULE.haHold.postCostExit;
        if (!HA_HOLD_DISPLAY_MODES.includes(hh.holdDisplayMode)) hh.holdDisplayMode = DEFAULT_HA_HOLD_RULE.haHold.holdDisplayMode;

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
            const seededRisk = this.seedDefaultRisk();
            this.settings = {
                allowSameContractAcrossStrategies: parsed?.settings?.allowSameContractAcrossStrategies === true,
                risk: parsed?.settings?.risk ? normalizeHaHoldRisk(parsed.settings.risk, seededRisk) : seededRisk
            };
        } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
            this.rules = [];
            this.masterEnabled = true;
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
        if (patch.allowSameContractAcrossStrategies !== undefined) {
            this.settings.allowSameContractAcrossStrategies = Boolean(patch.allowSameContractAcrossStrategies);
        }
        if (patch.risk && typeof patch.risk === 'object') {
            this.settings.risk = normalizeHaHoldRisk(patch.risk, this.settings.risk);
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
        await this.enqueuePersist();
        return this.masterEnabled;
    }

    async deleteRule(id) {
        await this.load();
        const before = this.rules.length;
        this.rules = this.rules.filter((item) => item.id !== id);
        if (this.rules.length !== before) await this.enqueuePersist();
        return this.rules;
    }
}
