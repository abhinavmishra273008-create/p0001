import { appendFile, mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

const TERMINAL_STATUSES = new Set(['COMPLETE', 'REJECTED', 'CANCELLED']);
const TERMINAL_RETENTION_MS = 3 * 24 * 60 * 60 * 1000;
const COMPACT_DEBOUNCE_MS = 250;

export class DurableOrderStore {
    constructor({ filePath = path.join(process.cwd(), '.data', 'order-intents.json') } = {}) {
        this.filePath = filePath;
        this.walPath = `${filePath}.wal`;
        this.intents = new Map();
        this.byIdempotencyKey = new Map();
        this.loaded = false;
        this.dirReady = false;
        this.walHandle = null;
        this.writeQueue = Promise.resolve();
        this.compactTimer = null;
    }

    async load() {
        if (this.loaded) return;
        const ingest = (intent) => {
            if (!intent?.intentId) return;
            this.intents.set(intent.intentId, intent);
            if (intent.idempotencyKey) this.byIdempotencyKey.set(intent.idempotencyKey, intent);
        };
        try {
            const raw = JSON.parse(await readFile(this.filePath, 'utf8'));
            for (const intent of raw?.intents || []) ingest(intent);
        } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
        }
        // Replay any uncompacted crash-recovery WAL lines written before process exit
        try {
            const wal = await readFile(this.walPath, 'utf8');
            for (const line of wal.split(/\r?\n/)) {
                const trimmed = line.trim();
                if (!trimmed) continue;
                try {
                    ingest(JSON.parse(trimmed));
                } catch {
                    // ignore torn trailing WAL line on hard power-loss
                }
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
            if (now - updated > TERMINAL_RETENTION_MS) {
                this.intents.delete(id);
                if (intent.idempotencyKey && this.byIdempotencyKey.get(intent.idempotencyKey)?.intentId === id) {
                    this.byIdempotencyKey.delete(intent.idempotencyKey);
                }
            }
        }
    }

    async closeWalHandle() {
        if (!this.walHandle) return;
        const h = this.walHandle;
        this.walHandle = null;
        await h.close().catch(() => {});
    }

    async appendWal(intent) {
        if (!this.dirReady) {
            await mkdir(path.dirname(this.filePath), { recursive: true });
            this.dirReady = true;
        }
        const line = `${JSON.stringify(intent)}\n`;
        try {
            if (!this.walHandle) {
                this.walHandle = await open(this.walPath, 'a', 0o600);
            }
            await this.walHandle.write(line, null, 'utf8');
        } catch {
            await this.closeWalHandle();
            await appendFile(this.walPath, line, { encoding: 'utf8', mode: 0o600 });
        }
        if (!this.compactTimer) {
            this.compactTimer = setTimeout(() => {
                this.compactTimer = null;
                void this.enqueueWrite(() => this.persist());
            }, COMPACT_DEBOUNCE_MS);
            this.compactTimer.unref?.();
        }
    }

    async persist() {
        if (this.compactTimer) {
            clearTimeout(this.compactTimer);
            this.compactTimer = null;
        }
        if (!this.dirReady) {
            await mkdir(path.dirname(this.filePath), { recursive: true });
            this.dirReady = true;
        }
        await this.closeWalHandle();
        this.pruneTerminal();
        const tempPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
        const payload = JSON.stringify({
            version: 1,
            updatedAt: new Date().toISOString(),
            intents: Array.from(this.intents.values())
        });
        await writeFile(tempPath, payload, { mode: 0o600 });
        await rename(tempPath, this.filePath);
        await unlink(this.walPath).catch(() => {});
    }

    async flush() {
        return this.enqueueWrite(() => this.persist());
    }

    enqueueWrite(operation) {
        const next = this.writeQueue.catch(() => {}).then(operation);
        this.writeQueue = next.catch(() => {});
        return next;
    }

    async createIntent({ intentId, accountId = 'PRIMARY', idempotencyKey = intentId, params = {} }) {
        if (!this.loaded) await this.load();
        const existing = this.byIdempotencyKey.get(idempotencyKey);
        if (existing) return existing;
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
        this.byIdempotencyKey.set(idempotencyKey, intent);
        // Crash-safe sub-ms WAL append before broker order leaves server (compacted asynchronously)
        await this.enqueueWrite(() => this.appendWal(intent));
        return intent;
    }

    async getIntent(intentId) {
        if (!this.loaded) await this.load();
        return this.intents.get(intentId) || null;
    }

    async getByIdempotencyKey(idempotencyKey) {
        if (!this.loaded) await this.load();
        return this.byIdempotencyKey.get(idempotencyKey) || null;
    }

    async markSubmitted(intentId, brokerOrderId, response = null) {
        if (!this.loaded) await this.load();
        const intent = this.intents.get(intentId);
        if (!intent) return null;
        Object.assign(intent, {
            status: 'SUBMITTED',
            reconcileRequired: false,
            brokerOrderId: brokerOrderId || intent.brokerOrderId,
            response,
            updatedAt: new Date().toISOString()
        });
        void this.enqueueWrite(() => this.appendWal(intent));
        return intent;
    }

    async markRejected(intentId, response = null) {
        if (!this.loaded) await this.load();
        const intent = this.intents.get(intentId);
        if (!intent) return null;
        Object.assign(intent, {
            status: 'REJECTED',
            reconcileRequired: false,
            response,
            updatedAt: new Date().toISOString()
        });
        void this.enqueueWrite(() => this.appendWal(intent));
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
