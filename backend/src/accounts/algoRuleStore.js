import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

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

const ALLOWED_TIMEFRAMES = [
    'ONE_MINUTE',
    'TWO_MINUTE',
    'THREE_MINUTE',
    'FIVE_MINUTE',
    'TEN_MINUTE',
    'FIFTEEN_MINUTE',
    'THIRTY_MINUTE',
    'ONE_HOUR'
];

const ALLOWED_CHART_TYPES = [
    'candle',
    'bar',
    'heikin',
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
        normalized.signalSource = normalized.signalSource === 'SPOT' ? 'SPOT' : 'CONTRACT';
        normalized.chartType = ALLOWED_CHART_TYPES.includes(String(normalized.chartType || '').toLowerCase())
            ? String(normalized.chartType).toLowerCase()
            : 'candle';
        normalized.accountId = normalized.accountId ? String(normalized.accountId).trim() : null;
        normalized.symboltoken = String(normalized.symboltoken || '').trim();
        normalized.exchange = String(normalized.exchange || 'NSE').toUpperCase();
        normalized.tradingsymbol = String(normalized.tradingsymbol || '').trim().toUpperCase();
        normalized.entryTrigger.tickBufferPoints = Math.max(0, Number(normalized.entryTrigger.tickBufferPoints) || 0);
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

        if (!ALLOWED_TIMEFRAMES.includes(normalized.timeframe)) {
            normalized.timeframe = 'ONE_MINUTE';
        }
        return normalized;
    }

    async load() {
        if (this.loaded) return this.rules;
        try {
            const parsed = JSON.parse(await readFile(this.filePath, 'utf8'));
            this.rules = Array.isArray(parsed?.rules) ? parsed.rules.map((rule) => this.normalizeRule(rule)) : [];
        } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
            this.rules = [];
        }
        this.loaded = true;
        return this.rules;
    }

    async persist() {
        await mkdir(path.dirname(this.filePath), { recursive: true });
        const tempPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
        await writeFile(tempPath, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), rules: this.rules }, null, 2), { mode: 0o600 });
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
