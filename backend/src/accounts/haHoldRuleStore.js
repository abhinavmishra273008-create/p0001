import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from '../services/atomicFile.js';

export const HA_HOLD_STRATEGY_ID = 'haHold';

// v4: a rule is only a contract, the lots and the switch. Older files also hold times, stops, targets, filters and C2C;
// they are left out when read.
const STORE_VERSION = 4;

export const DEFAULT_HA_HOLD_RISK = {
    // Algo 2 universal profit: once all of today's Algo 2 trades (closed + open) make this much,
    // every Algo 2 position is closed and Algo 2 takes no new entry until the next day.
    // PERCENT = % of the money put into today's trades, AMOUNT = rupees (only saved by older versions). 0 = off.
    universal_profit_mode: 'PERCENT',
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
    strikeSelection: {
        enabled: false,
        underlying: 'NIFTY',
        expiry: '',
        optionType: 'BOTH',
        mode: 'ATM_OFFSET',
        moneyness: 'ATM',
        targetDelta: 0.5,
        strikePrice: 0
    }
};

// The same for every rule: it buys from the open of the market and sells what is still open at 15:15.
const FIXED = {
    // Always the option contract's own prices (never SPOT / never Heikin-Ashi).
    signalSource: 'CONTRACT',
    chartType: 'candle',
    timeframe: 'ONE_MINUTE',
    entryTrigger: { mode: 'ABOVE_INITIAL' },
    schedule: { startTime: '09:15', noNewEntryAfter: '15:15', squareOffTime: '15:15' }
};

function riskErrors({ universal_profit_mode: mode, universal_profit_value: value }) {
    const errors = [];
    if (mode !== undefined && !HA_HOLD_UNIVERSAL_PROFIT_MODES.includes(mode)) errors.push(`Unsupported universal_profit_mode "${mode}".`);
    if (value !== undefined && !(Number(value) >= 0 && Number.isFinite(Number(value)))) errors.push('The universal profit must be 0 or more.');
    return errors;
}

/** What is wrong with an Algo 2 rule, in words for the screen. */
export function validateHaHoldRule({ strikeSelection = {} } = {}) {
    const missing = strikeSelection.enabled && strikeSelection.mode === 'EXACT_STRIKE' && !(Number(strikeSelection.strikePrice) > 0);
    return missing ? ['Enter the exact strike price.'] : [];
}

function normalizeRisk({ universal_profit_mode: mode, universal_profit_value: value } = {}, fallback = DEFAULT_HA_HOLD_RISK) {
    return {
        universal_profit_mode: HA_HOLD_UNIVERSAL_PROFIT_MODES.includes(mode) ? mode : fallback.universal_profit_mode,
        universal_profit_value: Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : fallback.universal_profit_value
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
            id: String(rule.id || DEFAULT_HA_HOLD_RULE.id),
            strategyId: HA_HOLD_STRATEGY_ID,
            enabled: Boolean(rule.enabled),
            lots: Math.max(1, Math.floor(Number(rule.lots) || 1)),
            accountId: rule.accountId ? String(rule.accountId).trim() : null,
            symboltoken: String(rule.symboltoken || '').trim(),
            exchange: String(rule.exchange || 'NSE').toUpperCase(),
            tradingsymbol: String(rule.tradingsymbol || '').trim().toUpperCase(),
            ...(rule.resolvedContracts ? { resolvedContracts: rule.resolvedContracts } : {}),
            strikeSelection: { ...DEFAULT_HA_HOLD_RULE.strikeSelection, ...(rule.strikeSelection || {}) },
            ...FIXED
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
            this.settings = {
                allowSameContractAcrossStrategies: parsed?.settings?.allowSameContractAcrossStrategies === true,
                risk: normalizeRisk(parsed?.settings?.risk)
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
            const errors = riskErrors(patch.risk);
            if (errors.length) {
                const error = new Error(errors.join(' '));
                error.statusCode = 400;
                error.validation = errors;
                throw error;
            }
            this.settings.risk = normalizeRisk(patch.risk, this.settings.risk);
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
