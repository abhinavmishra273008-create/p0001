import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

const TERMINAL_STATUSES = new Set(['COMPLETE', 'REJECTED', 'CANCELLED']);
const TERMINAL_RETENTION_MS = 3 * 24 * 60 * 60 * 1000;

export class DurableOrderStore {
    constructor({ filePath = path.join(process.cwd(), '.data', 'order-intents.json') } = {}) {
        this.filePath = filePath;
        this.intents = new Map();
        this.loaded = false;
        this.writeQueue = Promise.resolve();
    }

    async load() {
        if (this.loaded) return;
        try {
            const raw = JSON.parse(await readFile(this.filePath, 'utf8'));
            for (const intent of raw?.intents || []) {
                if (intent?.intentId) this.intents.set(intent.intentId, intent);
            }
        } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
        }
        this.loaded = true;
    }

    /**
     * Terminal intents (COMPLETE/REJECTED/CANCELLED) older than the retention
     * window are dropped so the file written before every live order stays
     * small. PENDING/UNKNOWN/OPEN/SUBMITTED intents are always kept because
     * reconciliation depends on them. The audit log keeps the full history.
     */
    pruneTerminal(now = Date.now()) {
        for (const [id, intent] of this.intents) {
            if (!TERMINAL_STATUSES.has(String(intent.status || '').toUpperCase())) continue;
            const updated = Date.parse(intent.updatedAt || intent.createdAt || '') || 0;
            if (now - updated > TERMINAL_RETENTION_MS) this.intents.delete(id);
        }
    }

    async persist() {
        if (!this.dirReady) {
            await mkdir(path.dirname(this.filePath), { recursive: true });
            this.dirReady = true;
        }
        this.pruneTerminal();
        const tempPath = `${this.filePath}.tmp`;
        const payload = JSON.stringify({
            version: 1,
            updatedAt: new Date().toISOString(),
            intents: Array.from(this.intents.values())
        });
        await writeFile(tempPath, payload, { mode: 0o600 });
        await rename(tempPath, this.filePath);
    }

    enqueueWrite(operation) {
        const next = this.writeQueue.catch(() => {}).then(operation);
        this.writeQueue = next.catch(() => {});
        return next;
    }

    async createIntent({ intentId, accountId = 'PRIMARY', idempotencyKey = intentId, params = {} }) {
        await this.load();
        for (const existing of this.intents.values()) {
            if (existing.idempotencyKey === idempotencyKey) return existing;
        }
        const intent = {
            intentId,
            idempotencyKey,
            accountId,
            status: 'PENDING_SUBMISSION',
            reconcileRequired: false,
            brokerOrderId: null,
            params,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
        };
        this.intents.set(intentId, intent);
        await this.enqueueWrite(() => this.persist());
        return intent;
    }

    async getIntent(intentId) {
        await this.load();
        return this.intents.get(intentId) || null;
    }

    async getByIdempotencyKey(idempotencyKey) {
        await this.load();
        for (const existing of this.intents.values()) {
            if (existing.idempotencyKey === idempotencyKey) return existing;
        }
        return null;
    }

    async markSubmitted(intentId, brokerOrderId, response = null) {
        await this.load();
        const intent = this.intents.get(intentId);
        if (!intent) return null;
        Object.assign(intent, {
            status: 'SUBMITTED',
            reconcileRequired: false,
            brokerOrderId: brokerOrderId || intent.brokerOrderId,
            response,
            updatedAt: new Date().toISOString()
        });
        await this.enqueueWrite(() => this.persist());
        return intent;
    }

    async markRejected(intentId, response = null) {
        await this.load();
        const intent = this.intents.get(intentId);
        if (!intent) return null;
        Object.assign(intent, {
            status: 'REJECTED',
            reconcileRequired: false,
            response,
            updatedAt: new Date().toISOString()
        });
        await this.enqueueWrite(() => this.persist());
        return intent;
    }

    async markUnknownAndReconcile(intentId, getOrderBook, hint = {}) {
        await this.load();
        const intent = this.intents.get(intentId);
        if (!intent) return null;

        let brokerOrderId = hint.brokerOrderId || null;
        let matchedRow = null;
        try {
            const book = await getOrderBook();
            const rows = Array.isArray(book?.data) ? book.data : [];
            const claimedOrderIds = new Set(
                Array.from(this.intents.values())
                    .filter((item) => item.intentId !== intentId && item.brokerOrderId)
                    .map((item) => String(item.brokerOrderId))
            );
            if (!brokerOrderId) {
                const symbol = String(intent.params?.tradingsymbol || '').toUpperCase();
                const side = String(intent.params?.transactiontype || '').toUpperCase();
                const qty = Number(intent.params?.quantity || 0);
                matchedRow = rows.find((row) => {
                    const oid = String(row.orderid || row.order_id || '');
                    if (oid && claimedOrderIds.has(oid)) return false;
                    return String(row.tradingsymbol || '').toUpperCase() === symbol
                        && String(row.transactiontype || '').toUpperCase() === side
                        && Number(row.quantity || row.filledshares || 0) === qty;
                }) || null;
                brokerOrderId = matchedRow?.orderid || matchedRow?.order_id || null;
            } else {
                matchedRow = rows.find((row) =>
                    String(row.orderid || row.order_id || '') === String(brokerOrderId)
                ) || null;
                if (!matchedRow) brokerOrderId = null;
            }
        } catch {
            brokerOrderId = null;
            matchedRow = null;
        }

        if (brokerOrderId) {
            const rawStatus = String(matchedRow?.orderstatus || matchedRow?.status || '').toLowerCase();
            intent.brokerOrderId = brokerOrderId;
            intent.reconcileRequired = false;
            intent.averagePrice = Number(matchedRow?.averageprice || 0) || null;
            intent.filledShares = Number(matchedRow?.filledshares || 0) || 0;
            if (rawStatus.includes('reject')) {
                intent.status = 'REJECTED';
            } else if (rawStatus.includes('cancel')) {
                intent.status = 'CANCELLED';
            } else if (rawStatus.includes('complete')) {
                intent.status = 'COMPLETE';
            } else {
                intent.status = 'SUBMITTED';
            }
        } else {
            intent.status = 'UNKNOWN';
            intent.reconcileRequired = true;
        }
        intent.updatedAt = new Date().toISOString();
        await this.enqueueWrite(() => this.persist());
        return intent;
    }

    async reconcileAll(getOrderBook) {
        await this.load();
        const unknownOrPending = Array.from(this.intents.values()).filter((intent) =>
            ['PENDING_SUBMISSION', 'UNKNOWN'].includes(intent.status)
        );
        const results = [];
        for (const intent of unknownOrPending) {
            results.push(await this.markUnknownAndReconcile(intent.intentId, getOrderBook));
        }
        return results;
    }

    async applyOrderUpdate(update) {
        await this.load();
        const brokerOrderId = String(update?.orderid || update?.orderId || update?.order_id || '').trim();
        if (!brokerOrderId) return null;
        const intent = Array.from(this.intents.values()).find((item) =>
            String(item.brokerOrderId || '') === brokerOrderId
        );
        if (!intent) return null;
        const rawStatus = String(update?.status || update?.orderstatus || '').toLowerCase();
        if (rawStatus.includes('reject')) intent.status = 'REJECTED';
        else if (rawStatus.includes('cancel')) intent.status = 'CANCELLED';
        else if (rawStatus.includes('complete')) intent.status = 'COMPLETE';
        else if (rawStatus.includes('open') || rawStatus.includes('pending') || rawStatus.includes('trigger')) intent.status = 'OPEN';
        else intent.status = 'SUBMITTED';
        intent.brokerUpdate = update;
        intent.reconcileRequired = false;
        intent.updatedAt = new Date().toISOString();
        await this.enqueueWrite(() => this.persist());
        return intent;
    }
}
