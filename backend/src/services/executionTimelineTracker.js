import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { logWarn } from '../logger.js';

const IST_OFFSET_MS = 19_800_000;
const FLUSH_MS = 1_000;
const MAX_IN_MEMORY = 500;

function istStamp(ms) {
    if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) return null;
    return new Date(Number(ms) + IST_OFFSET_MS).toISOString().replace('Z', '+05:30');
}

function round3(n) {
    if (n == null || !Number.isFinite(Number(n))) return null;
    return Math.round(Number(n) * 1000) / 1000;
}

function summarize(values) {
    const clean = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
    if (clean.length === 0) return { count: 0, median: null, p95: null, worst: null };
    const mid = Math.floor(clean.length / 2);
    const median = clean.length % 2 ? clean[mid] : (clean[mid - 1] + clean[mid]) / 2;
    const p95 = clean[Math.min(clean.length - 1, Math.floor(clean.length * 0.95))];
    return {
        count: clean.length,
        median: round3(median),
        p95: round3(p95),
        worst: round3(clean[clean.length - 1])
    };
}

/**
 * End-to-end millisecond execution accuracy tracker (Task 0).
 *
 * Records every stage of an entry or exit without ever blocking the order hot path:
 *   triggerSetAt -> tickReceivedAt -> conditionMatchedAt -> orderSentAt
 *   -> brokerAcceptedAt -> fillAt
 * plus triggerPrice vs orderPrice vs fillPrice and slippage (points & %).
 *
 * Persists asynchronously in small buffered NDJSON batches to `.data/execution-timelines.jsonl`.
 */
export class ExecutionTimelineTracker {
    constructor({
        filePath = path.join(process.cwd(), '.data', 'execution-timelines.jsonl'),
        maxRecent = MAX_IN_MEMORY
    } = {}) {
        this.filePath = filePath;
        this.maxRecent = Math.max(50, Number(maxRecent) || MAX_IN_MEMORY);
        this.records = [];
        this.byOrderId = new Map();
        this.buffer = [];
        this.timer = null;
        this.writing = Promise.resolve();
        this.dirReady = false;
    }

    record({
        tradeId = null,
        orderId = null,
        strategyId = null,
        ruleId = null,
        legId = null,
        legKey = null,
        symbol = '',
        side = 'BUY',
        reason = null,
        status = 'SUBMITTED',
        error = null,
        orderType = null,
        quantity = 0,
        triggerSetAt = null,
        tickReceivedAt = null,
        conditionMatchedAt = null,
        orderSentAt = null,
        brokerAcceptedAt = null,
        fillAt = null,
        // Optional high-resolution performance.now() marks for sub-ms delay precision
        tickReceivedPerf = null,
        conditionMatchedPerf = null,
        orderSentPerf = null,
        brokerAcceptedPerf = null,
        fillPerf = null,
        triggerPrice = null,
        orderPrice = null,
        fillPrice = null
    } = {}) {
        const trigPx = Number(triggerPrice) > 0 ? Number(triggerPrice) : null;
        const ordPx = Number(orderPrice) > 0 ? Number(orderPrice) : null;
        const fPx = fillPrice !== 'UNKNOWN' && Number(fillPrice) > 0 ? Number(fillPrice) : null;
        const isBuy = String(side || 'BUY').toUpperCase() === 'BUY';

        const slippagePts = trigPx != null && fPx != null
            ? round3(isBuy ? (fPx - trigPx) : (trigPx - fPx))
            : null;
        const slippagePct = trigPx != null && slippagePts != null
            ? round3((slippagePts / trigPx) * 100)
            : null;

        const diffMs = (endPerf, startPerf, endWall, startWall) => {
            if (Number.isFinite(endPerf) && Number.isFinite(startPerf) && endPerf >= startPerf) {
                return round3(endPerf - startPerf);
            }
            if (Number.isFinite(endWall) && Number.isFinite(startWall) && endWall >= startWall) {
                return round3(endWall - startWall);
            }
            return null;
        };

        const tickToConditionMs = diffMs(conditionMatchedPerf, tickReceivedPerf, conditionMatchedAt, tickReceivedAt);
        const conditionToOrderMs = diffMs(orderSentPerf, conditionMatchedPerf, orderSentAt, conditionMatchedAt);
        const triggerToOrderMs = diffMs(orderSentPerf, tickReceivedPerf, orderSentAt, tickReceivedAt);
        const orderToBrokerAckMs = diffMs(brokerAcceptedPerf, orderSentPerf, brokerAcceptedAt, orderSentAt);
        const orderToFillMs = diffMs(fillPerf, orderSentPerf, fillAt, orderSentAt);
        const totalTriggerToFillMs = diffMs(fillPerf, tickReceivedPerf, fillAt, tickReceivedAt);

        const row = {
            tradeId,
            orderId: orderId ? String(orderId) : null,
            strategyId,
            ruleId,
            legId: legId ?? legKey ?? null,
            symbol: String(symbol || '').toUpperCase(),
            side: isBuy ? 'BUY' : 'SELL',
            reason,
            status,
            ...(error ? { error } : {}),
            orderType,
            quantity: Number(quantity) || 0,
            triggerSetAt,
            tickReceivedAt,
            tickReceivedIst: istStamp(tickReceivedAt),
            conditionMatchedAt,
            orderSentAt,
            orderSentIst: istStamp(orderSentAt),
            brokerAcceptedAt,
            fillAt,
            fillIst: istStamp(fillAt),
            triggerPrice: trigPx,
            orderPrice: ordPx,
            fillPrice: fPx,
            slippagePts,
            slippagePct,
            tickToConditionMs,
            conditionToOrderMs,
            triggerToOrderMs,
            orderToBrokerAckMs,
            orderToFillMs,
            totalTriggerToFillMs
        };
        if (Number.isFinite(orderSentPerf)) Object.defineProperty(row, '_orderSentPerf', { value: orderSentPerf, enumerable: false });
        if (Number.isFinite(tickReceivedPerf)) Object.defineProperty(row, '_tickReceivedPerf', { value: tickReceivedPerf, enumerable: false });

        this.records.push(row);
        if (this.records.length > this.maxRecent) {
            const dropped = this.records.shift();
            if (dropped?.orderId) this.byOrderId.delete(dropped.orderId);
        }
        if (row.orderId) this.byOrderId.set(row.orderId, row);

        this.enqueuePersist(row);
        return row;
    }

    /** Called when live OrderStreamClient or OrderFillTracker confirms the actual broker average fill price. */
    confirmFill({ orderId, fillPrice, fillAt = Date.now(), fillPerf = null } = {}) {
        if (!orderId) return null;
        const row = this.byOrderId.get(String(orderId));
        const fPx = Number(fillPrice);
        if (!row || !(fPx > 0)) return null;

        row.fillPrice = fPx;
        row.fillAt = Number(fillAt);
        row.fillIst = istStamp(row.fillAt);
        if (row.triggerPrice != null) {
            const isBuy = row.side === 'BUY';
            row.slippagePts = round3(isBuy ? (fPx - row.triggerPrice) : (row.triggerPrice - fPx));
            row.slippagePct = round3((row.slippagePts / row.triggerPrice) * 100);
        }
        if (Number.isFinite(fillPerf) && Number.isFinite(row._orderSentPerf) && fillPerf >= row._orderSentPerf) {
            row.orderToFillMs = round3(fillPerf - row._orderSentPerf);
        } else if (row.orderSentAt != null && row.fillAt >= row.orderSentAt) {
            row.orderToFillMs = round3(row.fillAt - row.orderSentAt);
        }
        if (Number.isFinite(fillPerf) && Number.isFinite(row._tickReceivedPerf) && fillPerf >= row._tickReceivedPerf) {
            row.totalTriggerToFillMs = round3(fillPerf - row._tickReceivedPerf);
        } else if (row.tickReceivedAt != null && row.fillAt >= row.tickReceivedAt) {
            row.totalTriggerToFillMs = round3(row.fillAt - row.tickReceivedAt);
        }
        this.enqueuePersist({ ...row, event: 'FILL_CONFIRMED' });
        return row;
    }

    enqueuePersist(row) {
        if (!this.filePath) return;
        this.buffer.push(JSON.stringify(row));
        if (!this.timer) {
            this.timer = setTimeout(() => {
                this.timer = null;
                void this.flush();
            }, FLUSH_MS);
            this.timer.unref?.();
        }
    }

    flush() {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        if (!this.filePath || this.buffer.length === 0) return this.writing;
        const lines = this.buffer;
        this.buffer = [];
        this.writing = this.writing.then(async () => {
            if (!this.dirReady) {
                await mkdir(path.dirname(this.filePath), { recursive: true });
                this.dirReady = true;
            }
            await appendFile(this.filePath, `${lines.join('\n')}\n`, 'utf8');
        }).catch((err) => {
            logWarn('ExecutionTimelineTracker disk write failed', { error: err?.message });
        });
        return this.writing;
    }

    getRecent(limit = 50) {
        return this.records.slice(-Math.max(1, Number(limit) || 50));
    }

    getSummary({ limit = 50 } = {}) {
        const recent = this.getRecent(limit);
        const filledCount = this.records.filter((r) => r.fillPrice != null).length;
        return {
            count: this.records.length,
            totalRecorded: this.records.length,
            filledCount,
            triggerToOrderMs: summarize(this.records.map((r) => r.triggerToOrderMs)),
            orderToBrokerAckMs: summarize(this.records.map((r) => r.orderToBrokerAckMs)),
            orderToFillMs: summarize(this.records.map((r) => r.orderToFillMs)),
            totalTriggerToFillMs: summarize(this.records.map((r) => r.totalTriggerToFillMs)),
            slippagePts: summarize(this.records.map((r) => r.slippagePts)),
            slippagePct: summarize(this.records.map((r) => r.slippagePct)),
            recent
        };
    }
}
