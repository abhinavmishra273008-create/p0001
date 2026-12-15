import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { FILTER_INDICATORS } from './indicatorEvaluator.js';
import { sanitizeChartParams } from '../../../shared/indicators/chartTypes.js';

// v4: candle entry/exit modes are back. `timeframe` is fixed to ONE_MINUTE so it
// never changes how a rule trades; the chart has its own view switch. IMMEDIATE entry (buy at start time)
// and RISK_ONLY exit (hold until SL / CTC / profit lock / square-off) stay as options.
const STORE_VERSION = 4;

export const ENTRY_MODES = ['CANDLE_GREEN_TICK', 'CANDLE_GREEN_CLOSE', 'NOWICK_GREEN_TICK', 'INDICATOR', 'IMMEDIATE'];
export const EXIT_MODES = ['CANDLE_RED_TICK_START', 'CANDLE_RED_CLOSE', 'NOWICK_RED_TICK', 'INDICATOR', 'RISK_ONLY'];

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
        const delay = Number(normalized.reentryDelaySec);
        normalized.reentryDelaySec = Number.isFinite(delay) ? Math.min(3600, Math.max(0, Math.floor(delay))) : 30;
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
        // No-wick rules act live now; older saved close versions move over.
        if (normalized.entryTrigger.mode === 'NOWICK_GREEN_CLOSE') normalized.entryTrigger.mode = 'NOWICK_GREEN_TICK';
        if (normalized.exitTrigger.mode === 'NOWICK_RED_CLOSE') normalized.exitTrigger.mode = 'NOWICK_RED_TICK';
        if (!ENTRY_MODES.includes(normalized.entryTrigger.mode)) normalized.entryTrigger.mode = DEFAULT_ALGO_RULE.entryTrigger.mode;
        if (!EXIT_MODES.includes(normalized.exitTrigger.mode)) normalized.exitTrigger.mode = DEFAULT_ALGO_RULE.exitTrigger.mode;
        // Spot-candle CE/PE flipping needs a candle entry; a start-time entry trades the contracts.
        if (normalized.entryTrigger.mode === 'IMMEDIATE') normalized.signalSource = 'CONTRACT';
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
            this.rules = rawRules.map((rule) => this.normalizeRule(rule));
            this.masterEnabled = typeof parsed?.masterEnabled === 'boolean' ? parsed.masterEnabled : true;
        } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
            this.rules = [];
            this.masterEnabled = true;
        }
        this.loaded = true;
        return this.rules;
    }

    async persist() {
        await mkdir(path.dirname(this.filePath), { recursive: true });
        const tempPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
        await writeFile(tempPath, JSON.stringify({
            version: STORE_VERSION,
            updatedAt: new Date().toISOString(),
            masterEnabled: this.masterEnabled,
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

    async saveRule(rule) {
        await this.load();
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

    /** Sets every rule's own switch (used when the master is turned on with no rule switched on). */
    async setEnabled(enabled) {
        await this.load();
        this.rules = this.rules.map((rule) => ({ ...rule, enabled: Boolean(enabled) }));
        await this.enqueuePersist();
        return this.rules;
    }

    async deleteRule(id) {
        await this.load();
        this.rules = this.rules.filter((rule) => rule.id !== id);
        await this.enqueuePersist();
        return this.rules;
    }
}
