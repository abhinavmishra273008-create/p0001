// Compares the positions this app watches with the list of the broker, for the primary account and
// for every added one, and corrects the risk service where they differ:
//   - a position of the last run is watched again only when the broker still holds it;
//   - contracts closed outside the app leave the risk service, contracts bought outside come in.
// Orders are followed by the fill tracker, so a contract with an order under way is left alone.
import { logWarn } from '../logger.js';
import { positionKey } from './riskManagementService.js';

// A live list may be this much behind a fill the app has already booked.
const LIST_BEHIND_MS = 5_000;
// A live difference must still be there this long after it was seen first.
const SURE_AFTER_MS = 60_000;

const upper = (symbol) => String(symbol || '').trim().toUpperCase();
const num = (value) => Number(value) || 0;
const signed = (position) => (position.side === 'SELL' ? -1 : 1) * num(position.quantity);

/** The broker's rows as one net position per symbol (a contract can be there once per product type). */
export function netPositions(rows) {
    const bySymbol = new Map();
    for (const row of rows) {
        const symbol = upper(row.tradingsymbol || row.symbol || row.symbolname);
        if (!symbol) continue;
        const item = bySymbol.get(symbol) || {
            symbol, net: 0, buyQty: 0, buyValue: 0, sellQty: 0, sellValue: 0, average: 0, ltp: 0, exchange: '', token: '', productType: ''
        };
        const net = num(row.netqty ?? row.quantity);
        const buyQty = num(row.buyqty) || Math.max(0, net);
        const sellQty = num(row.sellqty) || Math.max(0, -net);
        item.net += net;
        item.buyQty += buyQty;
        item.buyValue += buyQty * num(row.buyavgprice);
        item.sellQty += sellQty;
        item.sellValue += sellQty * num(row.sellavgprice);
        item.average = num(row.averageprice) || num(row.netprice) || item.average;
        item.ltp = num(row.ltp) || item.ltp;
        if (net !== 0 || !item.token) {
            item.exchange = row.exchange || item.exchange;
            item.token = String(row.symboltoken || item.token);
            item.productType = row.producttype || item.productType;
        }
        bySymbol.set(symbol, item);
    }
    return bySymbol;
}

const buyAverage = (row) => (row.buyQty > 0 ? row.buyValue / row.buyQty : 0);
const sellAverage = (row) => (row.sellQty > 0 ? row.sellValue / row.sellQty : 0);
const entryAverage = (row) => (row.net >= 0 ? buyAverage(row) : sellAverage(row)) || row.average || row.ltp;

export class BrokerReconciliationService {
    constructor({ brokerRouter, accountManager = null, riskService, fillTracker = null }) {
        this.brokerRouter = brokerRouter;
        this.accountManager = accountManager;
        this.riskService = riskService;
        this.fillTracker = fillTracker;
        this.running = null;
        // Differences of a live list that the next one must confirm: "account|symbol" -> { net, askedAt }.
        this.differences = new Map();
        // Which mode's list of an account was read last; the first one after a start or a switch decides at once.
        this.readMode = new Map();
    }

    /**
     * Resolves to { positions, errors, accountErrors, reconciledAt }. `errors` is about the primary
     * account only: a broken added account must not keep the others from trading.
     */
    reconcile({ fresh = false } = {}) {
        if (!this.running) {
            this.running = this.run(fresh).finally(() => { this.running = null; });
        }
        return this.running;
    }

    async run(fresh) {
        const result = { positions: [], errors: {}, accountErrors: {}, reconciledAt: 0 };
        try {
            result.positions = await this.reconcileAccount('PRIMARY', this.brokerRouter, fresh);
        } catch (error) {
            result.errors.positions = error instanceof Error ? error.message : String(error);
        }
        for (const [id, account] of this.accountManager?.accounts || []) {
            if (!account.enabled && this.known(id, account.brokerRouter).length === 0) continue;
            try {
                await this.reconcileAccount(id, account.brokerRouter, fresh);
            } catch (error) {
                result.accountErrors[id] = error instanceof Error ? error.message : String(error);
            }
        }
        result.reconciledAt = Date.now();
        return result;
    }

    /** What the app thinks this account holds, with the positions of the last run. */
    known(accountId, router) {
        const mine = (position) => (position.accountId || 'PRIMARY') === accountId;
        return [
            ...Array.from(this.riskService.positions.values()).filter(mine),
            ...Array.from(this.riskService.unconfirmed.values()).filter((p) => mine(p) && (p.mode || 'PAPER') === router.getMode())
        ];
    }

    async reconcileAccount(accountId, router, fresh) {
        const paper = router.isPaperMode();
        const mode = router.getMode();
        const read = async () => {
            const answer = await router.getPositions({ fresh });
            // No list says nothing about what is open.
            if (!Array.isArray(answer?.data)) throw new Error(answer?.message || 'The broker did not send its positions');
            return answer;
        };
        let answer = await read();
        // A fill that was just answered is booked a moment later: let that happen first.
        await new Promise((resolve) => { setImmediate(resolve); });
        if (router.getMode() !== mode) throw new Error('The account was switched while its positions were read');
        if (paper) answer = await read();

        const askedAt = paper ? Date.now() : (Number(answer.askedAt) || Date.now());
        const first = this.readMode.get(accountId) !== mode;
        const rows = netPositions(answer.data);
        const symbols = new Set([...rows.keys(), ...this.known(accountId, router).map((p) => p.symbol)]);
        let undecided = false;
        for (const symbol of symbols) {
            try {
                if (!this.compare({ accountId, router, symbol, row: rows.get(symbol), askedAt, atOnce: paper || first })) undecided = true;
            } catch (error) {
                logWarn('A position could not be compared with the broker', { symbol, error: error?.message });
            }
        }
        // A position of the last run that had to be left out still has its first comparison before it.
        if (!undecided) this.readMode.set(accountId, mode);
        return answer.data;
    }

    /** Returns false when this contract could not be judged yet. */
    compare({ accountId, router, symbol, row = null, askedAt, atOnce }) {
        const risk = this.riskService;
        const key = positionKey(symbol, accountId);
        const saved = risk.positions.has(key) ? null : risk.unconfirmed.get(key);
        const position = risk.positions.get(key) || saved;
        const held = row?.net || 0;
        if (saved && (saved.mode || 'PAPER') !== router.getMode()) return true;
        if (!position && held === 0) return true;
        const busy = risk.exitingQuantity(key) > 0
            || (this.fillTracker?.list((e) => e.router === router && e.symbol === symbol).length || 0) > 0
            || (!router.isPaperMode() && Number(position?.changedAt) > askedAt - LIST_BEHIND_MS);
        if (busy) return false;

        if (position && signed(position) === held) {
            this.differences.delete(key);
            if (saved) risk.confirmPosition(key);
            return true;
        }
        if (!atOnce && !this.isSure(key, held, askedAt)) return true;
        this.differences.delete(key);
        this.correct({ accountId, symbol, row, position, saved: Boolean(saved), held });
        return true;
    }

    /** A live difference counts when two lists, some time apart, show the same. */
    isSure(key, net, askedAt) {
        const before = this.differences.get(key);
        if (before?.net === net) return askedAt - before.askedAt >= SURE_AFTER_MS;
        this.differences.set(key, { net, askedAt });
        return false;
    }

    correct({ accountId, symbol, row, position, saved, held }) {
        const risk = this.riskService;
        const key = positionKey(symbol, accountId);
        if (saved) risk.confirmPosition(key);
        const watched = position ? signed(position) : 0;
        const entryPrice = position ? num(position.entryPrice) : 0;
        const sameSide = watched !== 0 && Math.sign(watched) === Math.sign(held);
        const stays = sameSide ? Math.min(Math.abs(watched), Math.abs(held)) : 0;
        const closed = Math.abs(watched) - stays;
        if (closed > 0) {
            // The day's average belongs to this exit only when nothing else was sold that day.
            const closing = watched > 0 ? { quantity: row?.sellQty, price: row && sellAverage(row) } : { quantity: row?.buyQty, price: row && buyAverage(row) };
            const price = closing.quantity === closed && closing.price > 0 ? closing.price : null;
            risk.reducePosition(key, { quantity: closed, price, reason: saved ? 'CLOSED_WHILE_APP_WAS_OFF' : 'CLOSED_OUTSIDE_APP' });
        }
        const opened = Math.abs(held) - stays;
        if (opened <= 0) return;
        const average = entryAverage(row);
        // The broker shows one average for everything it holds: take out the part the app knows.
        const rest = stays > 0 ? ((average * Math.abs(held)) - (entryPrice * stays)) / opened : average;
        risk.registerEntry({
            symbol,
            side: held > 0 ? 'BUY' : 'SELL',
            quantity: opened,
            entryPrice: Number((rest > 0 ? rest : average).toFixed(4)),
            exchange: row.exchange || position?.exchange || 'NFO',
            token: row.token || position?.token || '',
            productType: row.productType || position?.productType || 'INTRADAY',
            accountId
        });
    }
}
