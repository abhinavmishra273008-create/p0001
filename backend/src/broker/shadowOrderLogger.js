import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { ANGEL_ONE_COMPLIANCE } from './liveBroker.js';
import { logInfo } from '../logger.js';

const IST_OFFSET_MS = 19_800_000;
const INTERNAL_ONLY_KEYS = new Set([
    'strategyId',
    'ruleId',
    'legId',
    'tradeId',
    'idempotencyKey',
    'automated'
]);

function formatIstTimestamp(ms) {
    return new Date(Number(ms) + IST_OFFSET_MS).toISOString().replace('Z', '+05:30');
}

/**
 * Strip internal paper/tracking metadata and return the exact JSON payload
 * that Angel One SmartAPI `POST /rest/secure/angelbroking/order/v1/placeOrder`
 * expects on the wire.
 */
export function buildAngelOneOrderPayload(params = {}) {
    const payload = {};
    for (const [key, value] of Object.entries(params || {})) {
        if (INTERNAL_ONLY_KEYS.has(key)) continue;
        if (value === undefined) continue;
        payload[key] = value;
    }
    return payload;
}

/**
 * Shadow Mode Order Logger (Phase 6).
 *
 * When enabled (while ENABLE_TRADING remains false and Paper mode runs), every
 * order is validated against LiveBroker's exact live guards (lot size, max qty,
 * max value, automated LIMIT-only rule, feed safety) and its exact Angel One
 * SmartAPI `placeOrder` payload is persisted to `.data/shadow-orders.jsonl`
 * WITHOUT EVER calling Angel One's REST SDK or sending a live order.
 */
export class ShadowOrderLogger {
    enabled = false;
    filePath;
    maxRecent;
    liveBroker;
    records = [];
    totalLogged = 0;

    constructor({
        enabled = false,
        filePath = path.join(process.cwd(), '.data', 'shadow-orders.jsonl'),
        maxRecent = 200,
        liveBroker = null
    } = {}) {
        this.enabled = Boolean(enabled);
        this.filePath = filePath;
        this.maxRecent = Math.max(10, Number(maxRecent) || 200);
        this.liveBroker = liveBroker;
    }

    isEnabled() {
        return this.enabled === true;
    }

    setEnabled(next) {
        this.enabled = Boolean(next);
        return this.enabled;
    }

    recordOrder({
        params = {},
        isExit = false,
        marketQuote = null,
        liveBroker = null,
        shadowMeta = {},
        nowMs = Date.now()
    } = {}) {
        const validator = liveBroker || this.liveBroker;
        const angelOnePayload = buildAngelOneOrderPayload(params);
        let validationOk = true;
        let validationError = null;
        let feedCheckOk = true;
        let feedCheckError = null;

        if (validator) {
            try {
                validator.validateOrderParams?.(params);
            } catch (error) {
                validationOk = false;
                validationError = error instanceof Error ? error.message : String(error);
            }
            if (!isExit) {
                try {
                    validator.assertFeedTradingAllowed?.('placeOrder');
                } catch (error) {
                    feedCheckOk = false;
                    feedCheckError = error instanceof Error ? error.message : String(error);
                }
            }
        }

        const entry = {
            ts: nowMs,
            istTime: formatIstTimestamp(nowMs),
            mode: 'SHADOW',
            sentToBroker: false,
            endpoint: 'POST /rest/secure/angelbroking/order/v1/placeOrder',
            accountId: shadowMeta.accountId || 'PRIMARY',
            strategyId: shadowMeta.strategyId || params.strategyId || null,
            ruleId: shadowMeta.ruleId || params.ruleId || null,
            legId: shadowMeta.legId || params.legId || null,
            tradeId: shadowMeta.tradeId || params.tradeId || null,
            idempotencyKey: shadowMeta.idempotencyKey || null,
            isExit: Boolean(isExit),
            automated: params.automated === true,
            marketQuote: marketQuote ? {
                ltp: Number(marketQuote.ltp || 0) || null,
                bid: Number(marketQuote.bid || 0) || null,
                ask: Number(marketQuote.ask || 0) || null
            } : null,
            angelOnePayload,
            validationOk,
            validationError,
            feedCheckOk,
            feedCheckError,
            compliance: {
                maxOrdersPerSec: ANGEL_ONE_COMPLIANCE.maxOrdersPerSec,
                configuredOrdersPerSec: ANGEL_ONE_COMPLIANCE.configuredOrdersPerSec,
                staticIpRequired: ANGEL_ONE_COMPLIANCE.staticIpRequired,
                automatedOrderType: ANGEL_ONE_COMPLIANCE.automatedOrderType
            }
        };

        this.totalLogged += 1;
        this.records.push(entry);
        if (this.records.length > this.maxRecent) {
            this.records.splice(0, this.records.length - this.maxRecent);
        }

        if (this.filePath) {
            try {
                mkdirSync(path.dirname(this.filePath), { recursive: true });
                appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, 'utf8');
            } catch {
                // Never block paper order execution if shadow log disk write fails
            }
        }

        logInfo('SHADOW_ORDER_LOGGED', {
            symbol: angelOnePayload.tradingsymbol,
            side: angelOnePayload.transactiontype,
            orderType: angelOnePayload.ordertype,
            qty: angelOnePayload.quantity,
            price: angelOnePayload.price,
            strategyId: entry.strategyId,
            validationOk,
            marketDataOk: feedCheckOk,
            sentToBroker: false
        });

        return entry;
    }

    getRecent(limit = 50) {
        const cap = Math.max(1, Math.min(this.maxRecent, Number(limit) || 50));
        return this.records.slice(-cap);
    }

    getStatus() {
        return {
            enabled: this.enabled,
            filePath: this.filePath,
            totalLogged: this.totalLogged,
            recentCount: this.records.length,
            recent: this.getRecent(50)
        };
    }
}
