// Every order this app sends, kept on disk: what was sent, the broker's answer and how it ended.
// After a crash the app looks up what became of the orders that were still open.
//
// Each change is added to a log file (order-intents.json.wal). The whole list is written when that
// log gets long and at shutdown. No order ever waits for the disk.
import { mkdir, open, readFile, truncate } from 'node:fs/promises';
import path from 'node:path';
import { logWarn } from '../logger.js';
import { writeFileAtomic } from './atomicFile.js';

const FINAL_STATUSES = new Set(['COMPLETE', 'REJECTED', 'CANCELLED']);
const LOG_MAX_LINES = 1_000;
const OPEN_KEEP_MS = 3 * 24 * 60 * 60 * 1000;
const IST_OFFSET_MS = 19_800_000;
const DAY_MS = 86_400_000;

const istDay = (ms) => Math.floor((ms + IST_OFFSET_MS) / DAY_MS);
const createdMs = (intent) => Date.parse(intent.createdAt || intent.updatedAt || '') || 0;

export class DurableOrderStore {
    constructor({ filePath = path.join(process.cwd(), '.data', 'order-intents.json') } = {}) {
        this.filePath = filePath;
        this.walPath = `${filePath}.wal`;
        this.intents = new Map();
        this.byIdempotencyKey = new Map();
        this.byOrderId = new Map();
        this.loaded = false;
        this.walHandle = null;
        this.walLines = 0;
        this.waitingLines = [];
        this.compactWanted = false;
        this.writing = null;
    }

    async load() {
        if (this.loaded) return;
        const ingest = (intent) => { if (intent?.intentId) this.index(intent); };
        try {
            const raw = JSON.parse(await readFile(this.filePath, 'utf8'));
            for (const intent of raw?.intents || []) ingest(intent);
        } catch (error) {
            if (error?.code !== 'ENOENT') logWarn('The saved order list could not be read', { error: error?.message });
        }
        try {
            for (const line of (await readFile(this.walPath, 'utf8')).split(/\r?\n/)) {
                if (!line.trim()) continue;
                this.walLines += 1;
                try {
                    ingest(JSON.parse(line));
                } catch {
                    // The last line can be cut off after a power loss.
                }
            }
        } catch (error) {
            if (error?.code !== 'ENOENT') logWarn('The order log could not be read', { error: error?.message });
        }
        this.removeOld();
        this.loaded = true;
    }

    index(intent) {
        this.intents.set(intent.intentId, intent);
        if (intent.idempotencyKey) this.byIdempotencyKey.set(intent.idempotencyKey, intent);
        if (intent.brokerOrderId) this.byOrderId.set(String(intent.brokerOrderId), intent);
    }

    /** Orders are valid for one day: finished ones of earlier days are no longer needed. */
    removeOld(now = Date.now()) {
        for (const [id, intent] of this.intents) {
            const created = createdMs(intent);
            const keep = FINAL_STATUSES.has(intent.status) ? istDay(created) >= istDay(now) : now - created < OPEN_KEEP_MS;
            if (keep) continue;
            this.intents.delete(id);
            if (this.byIdempotencyKey.get(intent.idempotencyKey) === intent) this.byIdempotencyKey.delete(intent.idempotencyKey);
            if (this.byOrderId.get(String(intent.brokerOrderId)) === intent) this.byOrderId.delete(String(intent.brokerOrderId));
        }
    }

    // ---------------------------------------------------------------- orders

    /** Remember an order before it is sent. Returns the existing one when the key was already used. */
    async createIntent({ intentId, accountId = 'PRIMARY', idempotencyKey = intentId, params = {} }) {
        if (!this.loaded) await this.load();
        const existing = this.byIdempotencyKey.get(idempotencyKey);
        if (existing) return existing;
        const now = new Date().toISOString();
        const intent = {
            intentId,
            idempotencyKey,
            accountId,
            status: 'PENDING_SUBMISSION',
            brokerOrderId: null,
            params,
            createdAt: now,
            updatedAt: now
        };
        this.index(intent);
        this.log(intent);
        return intent;
    }

    update(intentId, changes) {
        const intent = this.intents.get(intentId);
        if (!intent) return null;
        Object.assign(intent, changes, { updatedAt: new Date().toISOString() });
        if (intent.brokerOrderId) this.byOrderId.set(String(intent.brokerOrderId), intent);
        this.log(intent);
        return intent;
    }

    markSubmitted(intentId, brokerOrderId, response = null) {
        return this.update(intentId, { status: 'SUBMITTED', brokerOrderId: brokerOrderId ? String(brokerOrderId) : null, response });
    }

    markRejected(intentId, response = null) {
        return this.update(intentId, { status: 'REJECTED', response });
    }

    /** The answer got lost: the order may or may not have been placed. */
    markUnknown(intentId, error = null) {
        return this.update(intentId, { status: 'UNKNOWN', error });
    }

    /** `outcome` is a result of OrderFillTracker. */
    markFinished(intentId, outcome) {
        let status = 'CANCELLED';
        if (outcome.status === 'FILLED') status = 'COMPLETE';
        else if (outcome.reason === 'ORDER_REJECTED' || outcome.status === 'NOT_PLACED') status = 'REJECTED';
        return this.update(intentId, {
            status,
            ...(outcome.orderId ? { brokerOrderId: String(outcome.orderId) } : {}),
            averagePrice: outcome.avgPrice || null,
            filledShares: outcome.filledQty || 0,
            ...(outcome.text ? { text: outcome.text } : {})
        });
    }

    /** Orders whose end is not known yet. */
    openIntents() {
        return Array.from(this.intents.values()).filter((intent) => !FINAL_STATUSES.has(intent.status));
    }

    findByOrderId(orderId) {
        return this.byOrderId.get(String(orderId || '')) || null;
    }

    /** News from the broker's order stream about one of our orders; null for orders of other apps. */
    applyOrderUpdate(update) {
        const intent = this.findByOrderId(update?.orderid || update?.orderId);
        if (!intent) return null;
        const raw = String(update?.status || update?.orderstatus || '').toLowerCase();
        let status = 'OPEN';
        if (raw.includes('reject')) status = 'REJECTED';
        else if (raw.includes('cancel')) status = 'CANCELLED';
        else if (raw.includes('complete')) status = 'COMPLETE';
        // A late "open" must not reopen an order that is already finished.
        if (status === 'OPEN' && FINAL_STATUSES.has(intent.status)) return intent;
        return this.update(intent.intentId, { status, brokerUpdate: update });
    }

    // ---------------------------------------------------------------- disk

    log(intent) {
        this.waitingLines.push(JSON.stringify(intent));
        if (!this.writing) this.writing = this.write();
    }

    async write() {
        await mkdir(path.dirname(this.filePath), { recursive: true }).catch(() => {});
        while (this.waitingLines.length > 0 || this.compactWanted) {
            const lines = this.waitingLines.splice(0);
            try {
                if (lines.length > 0) {
                    this.walHandle ||= await open(this.walPath, 'a', 0o600);
                    await this.walHandle.write(`${lines.join('\n')}\n`, null, 'utf8');
                    this.walLines += lines.length;
                }
                if (this.compactWanted || this.walLines > LOG_MAX_LINES) await this.compact();
            } catch (error) {
                logWarn('The order log could not be written', { error: error?.message });
                await this.closeLog();
                this.compactWanted = false;
            }
        }
        this.writing = null;
    }

    /** Write the whole list; the log then starts again empty. */
    async compact() {
        this.compactWanted = false;
        this.removeOld();
        await writeFileAtomic(this.filePath, JSON.stringify({
            version: 1,
            updatedAt: new Date().toISOString(),
            intents: Array.from(this.intents.values())
        }));
        // Lines that arrived meanwhile are still waiting, so nothing newer is lost here.
        await this.closeLog();
        await truncate(this.walPath, 0).catch(() => {});
        this.walLines = 0;
    }

    async closeLog() {
        const handle = this.walHandle;
        this.walHandle = null;
        await handle?.close().catch(() => {});
    }

    /** Resolves when everything is on disk (shutdown). */
    async flush() {
        if (!this.loaded) return;
        this.compactWanted = true;
        if (!this.writing) this.writing = this.write();
        await this.writing;
        await this.closeLog();
    }
}
