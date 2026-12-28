// The trades of one algo. A leg is a rule, or the CE or PE side of a rule that trades both.
// LegTrades sends the orders of a leg, books only what was really filled, and keeps the open trades,
// the counters of the day and the trade list, also over a restart. Algo 1 and Algo 2 both use it.
import crypto from 'node:crypto';
import { readFile, rename } from 'node:fs/promises';
import { calculateRoundTripPnl } from '../../../shared/charges.js';
import { logError } from '../logger.js';
import { StateFile } from '../services/atomicFile.js';
import { marketableLimitPrice } from '../services/limitPrice.js';
import { positionKey } from '../services/riskManagementService.js';

const STATE_VERSION = 3;
const MAX_ROWS = 500;
// How long a leg waits after an entry that was not sent, and after one that was refused. Without a pause it
// would try again at every price.
const NOT_SENT_PAUSE_MS = 1_000;
const REFUSED_PAUSES_MS = [30_000];
const NOTHING_FILLED = { status: 'NOT_FILLED', filledQty: 0, avgPrice: 0, reason: 'FAILED', text: '' };

const upper = (symbol) => String(symbol || '').trim().toUpperCase();
const round2 = (value) => Math.round(value * 100) / 100;
/** Start of the minute, in seconds, like the time of a candle. */
export const minuteOf = (ms) => Math.floor(ms / 60_000) * 60;
const numberMap = (saved) => new Map(Object.entries(saved || {}).map(([key, value]) => [key, Number(value) || 0]));

/** Why an entry bought nothing, and how long its leg waits before it tries again (`refused`: by the broker or the exchange). */
function whyNotBought(executed, outcome) {
    if (!outcome) {
        return executed.orderSentAt
            ? { text: `The broker refused the order: ${executed.error}`, refused: true }
            : { text: executed.error, pauseMs: NOT_SENT_PAUSE_MS };
    }
    if (outcome.reason === 'ORDER_REJECTED') return { text: `The exchange refused the order: ${outcome.text || 'no reason given'}`, refused: true };
    if (outcome.status === 'NOT_PLACED') return { text: 'The answer of the broker got lost, and the order was not placed', pauseMs: NOT_SENT_PAUSE_MS };
    if (outcome.reason === 'NOT_FILLED_IN_TIME') return { text: 'The order was not filled in time and was cancelled', pauseMs: 0 };
    return { text: `The order was cancelled (${outcome.reason})`, pauseMs: 0 };
}

export class LegTrades {
    /**
     * @param {string} opts.tradePrefix trade ids start with it
     * @param {boolean} opts.manageOwnStops the algo watches the stops of its trades itself
     * @param {number[]} [opts.refusedPausesMs] the wait after the first refused entry in a row, the second, ...
     * @param {(legKey: string) => number|null} opts.candleTimeOf the candle a leg is judged on now
     * @param {() => object} [opts.extraState] more fields to save with the trades
     * @param {(row: object) => void} opts.onRow called with each new line of the trade list
     * @param {(code: string, message: string, meta: object) => void} opts.onAlert
     */
    constructor({
        strategyId,
        tradePrefix,
        filePath,
        manageOwnStops = false,
        refusedPausesMs = REFUSED_PAUSES_MS,
        accountManager,
        primaryRouter,
        riskService,
        timelineTracker = null,
        candleTimeOf,
        extraState = () => ({}),
        onRow,
        onAlert
    }) {
        Object.assign(this, {
            strategyId, tradePrefix, manageOwnStops, refusedPausesMs, accountManager, primaryRouter, riskService, timelineTracker, candleTimeOf, extraState, onRow, onAlert
        });
        this.open = new Map(); // leg key -> open trade
        this.entriesToday = new Map();
        this.lastExitAt = new Map();
        this.lastExitedCandleTime = new Map();
        this.notes = new Map(); // leg key -> { text, at }: why its last entry bought nothing
        this.pausedUntil = new Map(); // leg key -> time of the next try
        this.refusals = new Map(); // leg key -> refused entries in a row
        this.log = [];
        this.realizedPnlToday = 0; // before charges
        this.dayKey = null;
        this.file = new StateFile(filePath, () => this.toState());
    }

    // ---------------------------------------------------------------- saved state

    toState() {
        return {
            version: STATE_VERSION,
            strategyId: this.strategyId,
            dayKey: this.dayKey,
            updatedAt: new Date().toISOString(),
            activeEntries: Object.fromEntries(this.open),
            entriesToday: Object.fromEntries(this.entriesToday),
            lastExitedCandleTime: Object.fromEntries(this.lastExitedCandleTime),
            lastExitAt: Object.fromEntries(this.lastExitAt),
            tradeLog: this.log,
            realizedPnlToday: this.realizedPnlToday,
            ...this.extraState()
        };
    }

    save() {
        return this.file.save();
    }

    /**
     * Reads the trades of the last run. The trade list and the counters are valid for one day, an
     * open trade until it is closed. Returns the saved state of today, or null.
     */
    async load(dayKey) {
        const { filePath } = this.file;
        let saved = null;
        try {
            saved = JSON.parse(await readFile(filePath, 'utf8'));
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                logError('The saved trades could not be read; the file is kept', { file: filePath, error: error?.message });
                await rename(filePath, `${filePath}.corrupt-${Date.now()}`).catch(() => {});
            }
        }
        // Files of older versions of the app have no real fill prices.
        if (saved?.version !== STATE_VERSION) saved = null;
        const today = saved?.dayKey === dayKey ? saved : null;
        this.dayKey = dayKey;
        this.log.push(...(today?.tradeLog || []));
        this.realizedPnlToday = Number(today?.realizedPnlToday) || 0;
        for (const [map, values] of [
            [this.entriesToday, today?.entriesToday],
            [this.lastExitAt, today?.lastExitAt],
            [this.lastExitedCandleTime, today?.lastExitedCandleTime]
        ]) {
            for (const [key, value] of numberMap(values)) map.set(key, value);
        }
        for (const [legKey, entry] of Object.entries(saved?.activeEntries || {})) {
            if (entry?.symbol && Number(entry.quantity) > 0) this.open.set(legKey, entry);
        }
        return today;
    }

    /**
     * After a restart: which of the saved trades are still open? The risk service knows the positions by now.
     * @param {(legKey: string) => boolean} hasRule is there still a rule for this leg?
     */
    matchPositions(hasRule) {
        const withoutRule = new Set();
        for (const [legKey, { symbol, accountId }] of this.open) {
            if (hasRule(legKey)) continue;
            this.open.delete(legKey);
            withoutRule.add(positionKey(symbol, accountId));
        }
        const byPosition = new Map();
        for (const [legKey, { symbol, accountId }] of this.open) {
            const key = positionKey(symbol, accountId);
            byPosition.set(key, [...(byPosition.get(key) || []), legKey]);
        }
        for (const [key, legKeys] of byPosition) {
            if (this.riskService.unconfirmed.has(key)) continue;
            let held = this.riskService.getStrategyQuantity(key, this.strategyId);
            for (const legKey of legKeys) {
                const { symbol, quantity, tradeId } = this.open.get(legKey);
                const kept = Math.min(held, quantity);
                held -= kept;
                if (kept === quantity) continue;
                this.onAlert('RESTART_STALE_TRADE_RECONCILED', `${symbol}: ${quantity - kept} of ${quantity} contracts of ${legKey} were closed while the app was off. The price is not known.`, { legKey, symbol, tradeId });
                this.close(legKey, { quantity: quantity - kept, reason: 'CLOSED_DURING_DOWNTIME' });
            }
        }
        // Its rule is gone, or it was bought right before a crash and not saved here any more: somebody has to watch it.
        for (const [key, { symbol, strategyOwners }] of this.riskService.positions) {
            if (!strategyOwners[this.strategyId] || byPosition.has(key)) continue;
            if (this.manageOwnStops) this.riskService.takeOverStops(key, this.strategyId);
            else if (!withoutRule.has(key)) continue; // bought by hand
            this.onAlert('TRADE_WITHOUT_RULE', `${symbol} is still open, but no rule knows this trade any more. Only the stops of the risk rules watch it.`, { symbol });
        }
    }

    /** A new day starts with empty counters and an empty list. Open trades stay open. */
    startDay(dayKey) {
        this.dayKey = dayKey;
        this.entriesToday.clear();
        this.lastExitAt.clear();
        this.lastExitedCandleTime.clear();
        this.log.length = 0;
        this.realizedPnlToday = 0;
        this.clearNotes([...this.notes.keys(), ...this.pausedUntil.keys()]);
        void this.save();
    }

    /** The settings changed or trading goes on: these legs may try again at once. */
    clearNotes(legKeys) {
        for (const legKey of legKeys) {
            this.notes.delete(legKey);
        }
        this.retryNow(legKeys);
    }

    /** These legs do not wait any more after a refused entry. The note stays until the next try. */
    retryNow(legKeys) {
        for (const legKey of legKeys) {
            this.pausedUntil.delete(legKey);
            this.refusals.delete(legKey);
        }
    }

    /** The leg did not buy: its screen says why, and it waits before the next try. */
    notBought(legKey, text, pauseMs = NOT_SENT_PAUSE_MS) {
        const at = Date.now();
        this.notes.set(legKey, { text, at });
        if (pauseMs > 0) this.pausedUntil.set(legKey, at + pauseMs);
    }

    isPausing(legKey, now = Date.now()) {
        return now < (this.pausedUntil.get(legKey) || 0);
    }

    /** Forgets the counters of a deleted rule. */
    forget(legKeys) {
        for (const legKey of legKeys) {
            this.entriesToday.delete(legKey);
            this.lastExitAt.delete(legKey);
            this.lastExitedCandleTime.delete(legKey);
        }
        this.clearNotes(legKeys);
        void this.save();
    }

    /** The position of this trade is from the last run and cannot be seen now (e.g. a live one while the app is in paper mode). */
    isParked(legKey) {
        const trade = this.open.get(legKey);
        return Boolean(trade) && this.riskService.unconfirmed.has(positionKey(trade.symbol, trade.accountId));
    }

    // ---------------------------------------------------------------- buy

    /**
     * Buys for a leg. Resolves to the answer of the broker (see MultiAccountManager.executeOrder).
     * `onEnd` is called once when the order has ended, with the new open trade, or null when nothing was
     * bought (`notes` then says why). That is before this resolves, unless the order waits at the broker.
     */
    async buy({ rule, legKey, instrument, quantity, accountId = null, triggerPrice, stopLoss = null, marketQuote = null, reason, candleTime, timing, describe = () => ({}), onEnd }) {
        const tradeId = `${this.tradePrefix}-${crypto.randomUUID().slice(0, 12)}`;
        const symbol = upper(instrument.symbol);
        // The same limit order for paper and live.
        const params = {
            variety: 'NORMAL',
            tradingsymbol: symbol,
            symboltoken: instrument.token,
            transactiontype: 'BUY',
            exchange: instrument.exchange,
            ordertype: 'LIMIT',
            automated: true,
            producttype: 'INTRADAY',
            duration: 'DAY',
            price: String(marketableLimitPrice(triggerPrice, 'BUY', 0.05, this.accountManager.getSlippageLimits())),
            squareoff: '0',
            stoploss: String(stopLoss || 0),
            quantity: String(quantity)
        };
        let executed;
        try {
            executed = await this.accountManager.executeOrder({
                accountId,
                primaryRouter: this.primaryRouter,
                riskService: this.riskService,
                entryPrice: triggerPrice,
                marketQuote,
                strategyId: this.strategyId,
                ruleId: rule.id,
                legId: legKey,
                tradeId,
                manageOwnStops: this.manageOwnStops,
                params
            });
        } catch (error) {
            logError('An entry could not be sent', { symbol, legKey, error: error?.stack || error?.message });
            executed = { status: 'REJECTED', error: error?.message, pending: false, outcome: null };
        }
        const orderEnded = this.timelineTracker?.recordOrder({
            tradeId, strategyId: this.strategyId, ruleId: rule.id, legKey, symbol, side: 'BUY', quantity, reason, orderType: params.ordertype, triggerPrice, ...timing
        }, executed);

        const book = ({ filledQty, avgPrice, fillAt, filledAtLtp = false }) => {
            if (!(avgPrice > 0)) this.onAlert('ENTRY_PRICE_UNKNOWN', `${symbol}: the broker filled the order but gave no price. The trade counts with ${triggerPrice}, the price of the signal.`, { legKey, symbol, tradeId });
            if (filledQty < quantity) this.onAlert('PARTIAL_FILL', `${symbol}: only ${filledQty} of ${quantity} were bought.`, { legKey, symbol, tradeId, filledQty, quantity });
            const fillPrice = avgPrice > 0 ? avgPrice : triggerPrice;
            const entry = {
                tradeId,
                strategyId: this.strategyId,
                ruleId: rule.id,
                legKey,
                symbol,
                token: String(instrument.token || ''),
                exchange: instrument.exchange,
                exchangeType: instrument.exchangeType,
                lotSize: instrument.lotSize || 1,
                side: 'BUY',
                quantity: filledQty,
                entryPrice: fillPrice,
                fillPrice,
                filledAtLtp,
                triggerPrice,
                triggerAt: timing.tickReceivedAt,
                orderSentAt: executed.orderSentAt,
                fillAt,
                enteredAt: fillAt,
                slippage: round2(fillPrice - triggerPrice),
                orderId: executed.orderId,
                accountId,
                ...describe(fillPrice)
            };
            this.open.set(legKey, entry);
            this.entriesToday.set(legKey, (this.entriesToday.get(legKey) || 0) + 1);
            this.notes.delete(legKey);
            this.refusals.delete(legKey);
            this.addRow({ ...entry, reason, candleTime: candleTime ?? minuteOf(fillAt) });
            return entry;
        };
        const end = (outcome) => {
            orderEnded?.(outcome);
            if (outcome?.filledQty > 0) {
                onEnd(book(outcome));
                return;
            }
            const { text, refused, pauseMs } = whyNotBought(executed, outcome);
            const count = this.refusals.get(legKey) || 0;
            if (refused) this.refusals.set(legKey, count + 1);
            this.notBought(legKey, text, refused ? this.refusedPausesMs[Math.min(count, this.refusedPausesMs.length - 1)] : pauseMs);
            onEnd(null);
        };
        if (!executed.pending) {
            end(executed.outcome);
            return executed;
        }
        void executed.settled.catch((error) => {
            logError('An entry could not be followed', { symbol, legKey, error: error?.stack || error?.message });
            return NOTHING_FILLED;
        }).then(end);
        return executed;
    }

    // ---------------------------------------------------------------- sell

    /**
     * Sells all contracts of a leg. Resolves to { quantity, sent, ended } (see RiskManagementService.exitPosition),
     * or null when nothing is sent, because they are already being sold or no order can be sent now.
     * `onEnd` is called once with the outcome, after the sale was booked here: before this resolves, unless
     * the order waits at the broker. It is not called after null. `ended` resolves to the outcome after that.
     */
    async sell(legKey, { reason, price, candleTime = null, timing, onEnd }) {
        const { symbol, ruleId, tradeId, quantity, token, exchange, side, accountId } = this.open.get(legKey);
        const exit = await this.riskService.exitPosition({
            symbol,
            strategyId: this.strategyId,
            ruleId,
            legId: legKey,
            tradeId,
            owner: `${this.strategyId}:${legKey}`,
            quantity,
            reason,
            price,
            timing,
            silent: true,
            contract: { token, exchange, productType: 'INTRADAY', side, accountId: accountId || 'PRIMARY' }
        });
        if (!exit) return null;
        const ended = exit.ended.then((outcome) => {
            const { filledQty, avgPrice, fillAt, filledAtLtp } = outcome;
            const sale = {
                reason, triggerPrice: price, triggerAt: timing.tickReceivedAt, orderSentAt: exit.sent.orderSentAt, fillAt, filledAtLtp,
                // An order that waited may have been filled in a later candle than the one that started it.
                candleTime: exit.sent.pending ? Math.max(candleTime || 0, this.candleTimeOf(legKey) || 0) : candleTime
            };
            if (filledQty > 0) this.close(legKey, { ...sale, quantity: filledQty, price: avgPrice });
            if (outcome.reason === 'NOTHING_LEFT_TO_CLOSE') this.close(legKey, { ...sale, quantity: exit.quantity - filledQty });
            onEnd(outcome);
            return outcome;
        });
        if (!exit.sent.pending) await ended;
        return { quantity: exit.quantity, sent: exit.sent, ended };
    }

    /**
     * The only place where contracts leave a leg. price 0: not known, so there is no P&L for them.
     * filledAtLtp: a paper sale at the last price, because there was no bid.
     * Fewer contracts than the leg holds: the rest stays open.
     */
    close(legKey, { quantity, price = 0, reason, candleTime = null, triggerPrice = null, triggerAt = null, orderSentAt = null, fillAt = Date.now(), filledAtLtp = false }) {
        const entry = this.open.get(legKey);
        const closed = Math.min(quantity, entry?.quantity || 0);
        if (!(closed > 0)) return;
        const isLong = entry.side !== 'SELL';
        const known = price > 0;
        let pnl = {};
        if (known) {
            const [buyPrice, sellPrice] = isLong ? [entry.entryPrice, price] : [price, entry.entryPrice];
            const { grossPnl, charges, netPnl } = calculateRoundTripPnl({ buyPrice, sellPrice, quantity: closed, rates: this.riskService.getChargeRates() });
            pnl = { pnl: netPnl, grossPnl, charges, netPnl };
            this.realizedPnlToday = round2(this.realizedPnlToday + grossPnl);
        } else {
            this.onAlert('EXIT_FILL_UNKNOWN', `${entry.symbol}: ${closed} contracts were closed (${reason}), but the price is not known, so their profit or loss is not counted.`, { legKey, symbol: entry.symbol, tradeId: entry.tradeId, reason });
        }
        const exitCandle = candleTime || this.candleTimeOf(legKey) || minuteOf(fillAt);
        entry.quantity -= closed;
        if (entry.quantity === 0) {
            this.open.delete(legKey);
            this.lastExitAt.set(legKey, fillAt);
            this.lastExitedCandleTime.set(legKey, exitCandle);
        }
        this.addRow({
            tradeId: entry.tradeId,
            strategyId: this.strategyId,
            ruleId: entry.ruleId,
            legKey,
            symbol: entry.symbol,
            side: isLong ? 'SELL' : 'BUY',
            quantity: closed,
            triggerPrice: triggerPrice || null,
            triggerAt: triggerAt ?? fillAt,
            orderSentAt,
            fillAt,
            fillPrice: known ? price : 'UNKNOWN',
            filledAtLtp,
            // Positive: filled at a worse price than the one that triggered the order.
            slippage: known && triggerPrice > 0 ? round2(isLong ? triggerPrice - price : price - triggerPrice) : null,
            ...pnl,
            reason,
            exitReason: reason,
            candleTime: exitCandle
        });
    }

    /** One line of the trade list. */
    addRow({ tradeId, strategyId, ruleId, legKey, symbol, side, quantity, triggerPrice, triggerAt, orderSentAt, fillAt, fillPrice, filledAtLtp = false, slippage, pnl = null, grossPnl = null, charges = null, netPnl = null, reason, exitReason = null, candleTime, initialPoint = null }) {
        const row = {
            tradeId, strategyId, ruleId, legKey, symbol, side, quantity, triggerPrice, triggerAt, orderSentAt, fillAt, fillPrice, filledAtLtp, slippage,
            price: fillPrice === 'UNKNOWN' ? null : fillPrice,
            pnl, grossPnl, charges, netPnl, reason, exitReason, candleTime, initialPoint,
            time: fillAt
        };
        this.log.push(row);
        if (this.log.length > MAX_ROWS) this.log.shift();
        void this.save();
        this.onRow(row);
    }

    /**
     * Contracts of this algo were sold by something else: a stop of the risk rules, Exit All, a sale by hand
     * (event 'risk:exit'). Books them on the legs that held them and returns those legs.
     */
    bookRiskExit({ symbol, accountId, legId, quantity, exitPrice, filledAtLtp, reason, closedAt }) {
        const key = positionKey(symbol, accountId);
        const legKeys = [...this.open].filter(([, trade]) => positionKey(trade.symbol, trade.accountId) === key).map(([legKey]) => legKey);
        const touched = [];
        let left = quantity;
        const take = (legKey, contracts) => {
            if (!(contracts > 0)) return;
            touched.push(legKey);
            left -= contracts;
            this.close(legKey, { quantity: contracts, price: exitPrice || 0, reason, fillAt: closedAt, triggerAt: closedAt, filledAtLtp });
        };
        if (legKeys.includes(legId)) take(legId, Math.min(left, this.open.get(legId).quantity));
        // Contracts bought by hand can belong to the same position. Those go first: the legs keep what is still held.
        const inLegs = legKeys.reduce((sum, legKey) => sum + (this.open.get(legKey)?.quantity || 0), 0);
        left = Math.min(left, inLegs - this.riskService.getStrategyQuantity(key, this.strategyId));
        // A leg that is selling itself right now books its own sale.
        const selling = (legKey) => Number(this.riskService.isSelling(key, `${this.strategyId}:${legKey}`));
        for (const legKey of legKeys.filter((legKey) => this.open.has(legKey)).sort((a, b) => selling(a) - selling(b))) {
            take(legKey, Math.min(left, this.open.get(legKey).quantity));
        }
        return touched;
    }
}
