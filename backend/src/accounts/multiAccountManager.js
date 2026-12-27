import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { EventEmitter } from 'node:events';
import { SessionManager } from '../auth/sessionManager.js';
import { PaperBroker } from '../broker/paperBroker.js';
import { LiveBroker } from '../broker/liveBroker.js';
import { BrokerRouter, BROKER_MODES } from '../broker/brokerAdapter.js';
import { env } from '../config.js';
import { logError, logWarn } from '../logger.js';
import { isMarketOpen } from '../services/historicalCandleService.js';
import { marketableLimitPrice } from '../services/limitPrice.js';
import { OrderFillTracker } from '../services/orderFillTracker.js';
import { positionKey } from '../services/riskManagementService.js';

// An automated buy is priced through the market, so it fills at once or hardly ever: after this
// time it is cancelled.
const ENTRY_WAIT_MS = 5_000;
// An exit order that is not filled by then is cancelled, and the rest is sent again at the current
// price. Each new try may be filled further from the market: 2 %, 4 %, 8 %, then 10 %.
const EXIT_WAIT_MS = 2_000;
const EXIT_MAX_ALLOWANCE_PCT = 10;
// Pause before the next try when the broker refused an exit.
const EXIT_REFUSED_PAUSES_MS = [2_000, 4_000, 8_000, 15_000, 30_000];
// How often an exit without a live price looks for one (paper, price feed down).
const PRICE_CHECK_MS = 250;
// Angel's "something went wrong": such an answer does not say whether the order was placed.
const UNCLEAR_ERROR_CODES = new Set(['AB1004', 'AB2000', 'AB2001']);
const ORDER_STATUS = { ACCEPTED: 'SUBMITTED', REFUSED: 'REJECTED', LOST: 'UNKNOWN', DUPLICATE: 'DUPLICATE_BLOCKED' };

/** What the answer to a new order means: 'ACCEPTED', 'REFUSED', or 'LOST' (it may have been placed). */
export function orderAnswer(response) {
    if (response?.status === true || response?.status === 'success' || response?.data?.orderid) return 'ACCEPTED';
    const httpStatus = Number(response?.status);
    if (httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408) return 'REFUSED';
    const code = String(response?.errorcode || response?.errorCode || '').toUpperCase();
    return response?.status === false && !UNCLEAR_ERROR_CODES.has(code) ? 'REFUSED' : 'LOST';
}

const refusedOrder = (error) => ({ status: 'REJECTED', error, pending: false, settled: null, outcome: null });

export class MultiAccountManager extends EventEmitter {
    /**
     * @param {object} [opts.paperBrokerOptions] options for the paper broker of each added account
     * @param {() => number} [opts.paperStartingBalance] paper money an added account starts with
     * @param {PaperStateStore} [opts.paperStateStore] keeps those paper accounts over a restart
     */
    constructor({
        store,
        initialMode = 'PAPER',
        feedStateProvider = () => ({ state: 'LIVE' }),
        durableOrderStore = null,
        fillTracker = null,
        paperBrokerOptions = {},
        paperStartingBalance = () => env.PAPER_TRADING_COINS,
        paperStateStore = null,
        maxQty = 0,
        maxValue = 0,
        maxSlippagePct = 1.0,
        maxSlippagePts = 0
    } = {}) {
        super();
        this.store = store;
        this.paperBrokerOptions = paperBrokerOptions;
        this.paperStartingBalance = paperStartingBalance;
        this.paperStateStore = paperStateStore;
        this.initialMode = initialMode;
        this.feedStateProvider = feedStateProvider;
        this.durableOrderStore = durableOrderStore;
        this.maxQty = Number(maxQty) > 0 ? Number(maxQty) : Infinity;
        this.maxValue = Number(maxValue) > 0 ? Number(maxValue) : Infinity;
        this.maxSlippagePct = Number(maxSlippagePct) > 0 ? Number(maxSlippagePct) : 1.0;
        this.maxSlippagePts = Number(maxSlippagePts) > 0 ? Number(maxSlippagePts) : 0;
        this.killSwitch = false;
        this.accounts = new Map();
        this.pollTimer = null;
        // Entry orders whose answer is still missing.
        this.sending = new Set();
        // Follows every order until it is known how it ended.
        this.fillTracker = fillTracker || new OrderFillTracker();
    }

    setSlippageLimits({ maxSlippagePct = undefined, maxSlippagePts = undefined } = {}) {
        if (maxSlippagePct !== undefined) {
            const p = Number(maxSlippagePct);
            if (Number.isFinite(p) && p > 0 && p <= 10) this.maxSlippagePct = p;
        }
        if (maxSlippagePts !== undefined) {
            const pts = Number(maxSlippagePts);
            if (Number.isFinite(pts) && pts >= 0) this.maxSlippagePts = pts;
        }
        return this.getSlippageLimits();
    }

    getSlippageLimits() {
        return {
            maxSlippagePct: this.maxSlippagePct,
            maxSlippagePts: this.maxSlippagePts
        };
    }

    setDurableOrderStore(store) {
        this.durableOrderStore = store || null;
    }

    setOrderLimits({ maxQty = 0, maxValue = 0 } = {}) {
        this.maxQty = Number(maxQty) > 0 ? Number(maxQty) : Infinity;
        this.maxValue = Number(maxValue) > 0 ? Number(maxValue) : Infinity;
    }

    setKillSwitch(active) {
        this.killSwitch = Boolean(active);
        return this.killSwitch;
    }

    isKillSwitchActive() {
        return this.killSwitch === true;
    }

    isFeedUnsafe() {
        if (typeof this.feedStateProvider !== 'function') return false;
        let feed;
        try {
            feed = this.feedStateProvider();
        } catch {
            return true;
        }
        if (feed === false) return true;
        const state = typeof feed === 'object' ? feed?.state : feed;
        return feed?.isStale === true
            || ['STALE', 'DISCONNECTED', 'RECONNECTING', 'DEGRADED', 'CONNECTING'].includes(String(state || '').toUpperCase());
    }

    async init() {
        const stored = await this.store.load();
        for (const record of stored) await this.restore(record);
    }

    async restore(record) {
        if (!record?.id || this.accounts.size >= 3) return;
        const sessionManager = new SessionManager(record.credentials);
        const paperBroker = new PaperBroker(this.paperStartingBalance(), this.paperBrokerOptions);
        this.paperStateStore?.attach(record.id, paperBroker);
        const liveBroker = new LiveBroker(
            sessionManager,
            () => false,
            () => env.ENABLE_TRADING,
            () => this.feedStateProvider(),
            { maxQty: env.MAX_ORDER_QTY, maxValue: env.MAX_ORDER_VALUE }
        );
        const brokerRouter = new BrokerRouter({ paperBroker, liveBroker, initialMode: record.mode || this.initialMode });
        this.accounts.set(record.id, {
            id: record.id,
            label: record.label,
            enabled: record.enabled !== false,
            quantity: Number(record.quantity || 1),
            lotSize: Number(record.lotSize || 1),
            credentials: record.credentials,
            sessionManager,
            paperBroker,
            liveBroker,
            brokerRouter,
            snapshot: null,
            lastError: null
        });
    }

    async addAccount({ label, apiKey, clientCode, pin, totpSecret, quantity = 1, lotSize = 1, enabled = true }) {
        if (this.accounts.size >= 3) throw new Error('Maximum of 3 trading accounts allowed');
        if (!apiKey || !clientCode || !pin || !totpSecret) throw new Error('apiKey, clientCode, pin and totpSecret are required');
        const normalizedQuantity = Math.max(1, Math.trunc(Number(quantity) || 1));
        const normalizedLotSize = Math.max(1, Math.trunc(Number(lotSize) || 1));
        const id = `ACC-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
        await this.restore({
            id,
            label: String(label || clientCode),
            enabled,
            quantity: normalizedQuantity,
            lotSize: normalizedLotSize,
            mode: BROKER_MODES.PAPER,
            credentials: { apiKey, clientCode, pin, totpSecret }
        });
        await this.persist();
        await this.connect(id);
        return this.list()[findIndexSafe(this.list(), id)];
    }

    async persist() {
        const records = Array.from(this.accounts.values()).map((account) => ({
            id: account.id,
            label: account.label,
            enabled: account.enabled,
            quantity: account.quantity,
            lotSize: account.lotSize,
            mode: account.brokerRouter.getMode(),
            credentials: account.credentials
        }));
        await this.store.save(records);
    }

    async connect(id) {
        const account = this.accounts.get(id);
        if (!account) throw new Error('Trading account not found');
        try {
            await account.sessionManager.getValidSession();
            account.lastError = null;
            await this.pollAccount(id, { forceLive: true });
            return { ok: true, id };
        } catch (error) {
            account.lastError = error instanceof Error ? error.message : String(error);
            return { ok: false, id, error: account.lastError };
        }
    }

    async setEnabled(id, enabled) {
        const account = this.accounts.get(id);
        if (!account) throw new Error('Trading account not found');
        account.enabled = Boolean(enabled);
        await this.persist();
        return this.publicAccount(account);
    }

    async updateSettings(id, settings) {
        const account = this.accounts.get(id);
        if (!account) throw new Error('Trading account not found');
        if (settings.label !== undefined) account.label = String(settings.label).trim() || account.label;
        if (settings.quantity !== undefined) account.quantity = Math.max(1, Number(settings.quantity) || 1);
        if (settings.lotSize !== undefined) account.lotSize = Math.max(1, Number(settings.lotSize) || 1);
        await this.persist();
        return this.publicAccount(account);
    }

    async removeAccount(id) {
        if (!this.accounts.delete(id)) throw new Error('Trading account not found');
        this.paperStateStore?.remove(id);
        await this.persist();
        return { ok: true };
    }

    publicAccount(account) {
        const snapshot = account.snapshot;
        return {
            id: account.id,
            label: account.label,
            enabled: account.enabled,
            quantity: account.quantity,
            lotSize: account.lotSize,
            mode: account.brokerRouter.getMode(),
            connected: Boolean(account.sessionManager.tokens),
            lastError: account.lastError,
            snapshot: snapshot || null
        };
    }

    list() {
        return Array.from(this.accounts.values()).map((account) => this.publicAccount(account));
    }

    getAccount(id) {
        return this.accounts.get(id) || null;
    }

    startPolling(intervalMs = 30_000) {
        if (this.pollTimer) return;
        void this.pollAll();
        this.pollTimer = setInterval(() => void this.pollAll(), intervalMs);
    }

    stopPolling() {
        if (this.pollTimer) clearInterval(this.pollTimer);
        this.pollTimer = null;
    }

    async pollAll() {
        for (const id of this.accounts.keys()) {
            await this.pollAccount(id);
        }
        this.emit('snapshot', this.list());
    }

    async pollAccount(id, { forceLive = false } = {}) {
        const account = this.accounts.get(id);
        if (!account || !account.enabled) return account?.snapshot;
        if (!forceLive && account.brokerRouter?.isPaperMode?.()) {
            try {
                const [summary, posRes] = await Promise.all([
                    account.brokerRouter.getAccountSummary().catch(() => null),
                    account.brokerRouter.getPositions().catch(() => ({ data: [] }))
                ]);
                const data = summary?.data || summary || {};
                const positionsData = Array.isArray(posRes?.data) ? posRes.data : [];
                account.snapshot = {
                    positions: positionsData,
                    margin: {
                        availableCash: Number(data.coins ?? 0),
                        netMargin: Number(data.coins ?? 0),
                        collateral: 0,
                        utilisedMargin: Number(data.usedMargin ?? 0)
                    },
                    dayPnl: Number(data.dayPnl ?? 0),
                    updatedAt: Date.now()
                };
            } catch {
                // Keep previous paper snapshot
            }
            return account.snapshot;
        }
        try {
            // A failed request throws: the last snapshot then stays, instead of showing no positions.
            const positionsData = (await account.liveBroker.getPositions()).data;
            const rmsData = (await account.liveBroker.getFunds()).data || {};
            const dayPnl = positionsData.reduce((total, position) => total + (Number(position.pnl || 0) || 0), 0);
            account.snapshot = {
                positions: positionsData,
                margin: {
                    availableCash: Number(rmsData.availablecash || rmsData.net || 0),
                    netMargin: Number(rmsData.net || 0),
                    collateral: Number(rmsData.collateral || 0),
                    utilisedMargin: Number(rmsData.utiliseddebits || rmsData.utilisedexposure || 0)
                },
                dayPnl,
                updatedAt: Date.now()
            };
            account.lastError = null;
        } catch (error) {
            account.lastError = error instanceof Error ? error.message : String(error);
        }
        return account.snapshot;
    }

    /** Feed a live price to every added account's paper broker (fills LIMIT orders, updates P&L). */
    updatePaperLtp(symbol, ltp) {
        for (const account of this.accounts.values()) {
            account.paperBroker?.updateLtp?.(symbol, ltp);
        }
    }

    /** Feed a full live quote (LTP + bid/ask) to every added account's paper broker. */
    updatePaperQuote(symbol, tick) {
        for (const account of this.accounts.values()) {
            account.paperBroker?.updateQuote?.(symbol, tick);
        }
    }

    // ---------------------------------------------------------------- orders

    /**
     * Sends one order and follows it until the broker says how it ended. Risk management learns
     * about an entry only when it is filled, with the real price and quantity.
     *
     * Resolves to { status: 'SUBMITTED' | 'REJECTED' | 'UNKNOWN' | 'DUPLICATE_BLOCKED', error, orderId, ... } and
     *   pending: false - the order has ended: `outcome` says how (null when it was refused);
     *   pending: true  - it waits at the broker, or its answer got lost: `settled` resolves to the outcome.
     * An outcome is a result of OrderFillTracker: { status, filledQty, avgPrice, fillAt, reason, text }.
     *
     * entryPrice is the price the signal saw. A halt only blocks orders that add exposure:
     * closing a tracked position is allowed.
     */
    async executeOrder({
        accountId = null,
        riskService = null,
        primaryRouter = null,
        bypassRisk = false,
        isExit = false,
        entryPrice = 0,
        marketQuote = null,
        strategyId = 'algo1',
        ruleId = null,
        legId = null,
        tradeId = null,
        idempotencyKey = null,
        manageOwnStops = false,
        params = {}
    }) {
        const reducing = Boolean(riskService?.isReducingOrder?.(params.tradingsymbol, params.transactiontype, params.quantity, accountId || 'PRIMARY'));
        if (!isExit && !reducing) {
            const problem = this.entryProblem({ accountId, riskService, bypassRisk, entryPrice, marketQuote, params });
            if (problem) return refusedOrder(problem);
        }
        const { router, error } = this.findRouter(accountId, primaryRouter, { forExit: isExit || reducing });
        if (!router) return refusedOrder(error);

        const automated = params.automated === true;
        const account = accountId || 'PRIMARY';
        const order = {
            router,
            accountId: account,
            owner: { strategyId, ruleId, legId, tradeId },
            isExit,
            marketQuote,
            // A manual order waits as long as the exchange lets it.
            waitMs: automated ? ENTRY_WAIT_MS : null,
            idempotencyKey: idempotencyKey || (tradeId
                ? `${account}:${strategyId}:${legId || ruleId || 'leg'}:${params.transactiontype}:${tradeId}`
                : `${account}:${strategyId}:${legId || ruleId || 'ord'}:${params.tradingsymbol}:${params.transactiontype}:${params.quantity}:${Math.floor(Date.now() / 3000)}`),
            params
        };
        const register = ({ quantity, price }) => {
            if (!riskService || isExit) return;
            riskService.registerEntry({
                symbol: params.tradingsymbol,
                side: params.transactiontype,
                quantity,
                // Only when the broker filled the order without telling the price.
                entryPrice: price > 0 ? price : (Number(entryPrice) || Number(params.price) || 0),
                exchange: params.exchange,
                token: params.symboltoken,
                productType: params.producttype,
                accountId: account,
                strategyId,
                ruleId,
                legId,
                manageOwnStops
            });
        };

        const sending = this.sendOrder(order);
        if (!isExit) this.sending.add(sending);
        const sent = await sending.finally(() => this.sending.delete(sending));
        if (sent.answer === 'REFUSED' || sent.answer === 'DUPLICATE') {
            return { ...this.describeOrder(order, sent), pending: false, settled: null, outcome: null };
        }
        const outcome = this.filledAtOnce(order, sent);
        if (outcome) {
            register({ quantity: outcome.filledQty, price: outcome.avgPrice });
            return { ...this.describeOrder(order, sent), pending: false, settled: null, outcome };
        }
        // An automated order is registered once, when it has ended. A manual one can wait for hours
        // with a part of it filled, so each part is protected as soon as it is held.
        const settled = this.followOrder(order, sent, automated ? null : register).then((ended) => {
            if (automated && ended.filledQty > 0) register({ quantity: ended.filledQty, price: ended.avgPrice });
            return ended;
        });
        return { ...this.describeOrder(order, sent), pending: true, settled, outcome: null };
    }

    /**
     * Closes a held quantity, however many orders that takes: an order that is not filled within
     * EXIT_WAIT_MS is cancelled, and the rest is sent again at the current price with more room.
     * A refused order is sent again after a pause. Never sells more than is held.
     *
     * Resolves like executeOrder() once the first order was answered. The outcome is that of the whole
     * exit: { status: 'FILLED' | 'PARTIAL' | 'NOT_FILLED' | 'NOT_HELD', filledQty, avgPrice, fillAt, orders, reason }.
     * PARTIAL and NOT_FILLED: the market closed first, or somebody else closed the rest.
     */
    async executeExit({
        accountId = null,
        riskService = null,
        primaryRouter = null,
        marketQuote = null,
        strategyId = 'algo1',
        ruleId = null,
        legId = null,
        tradeId = null,
        params = {}
    }) {
        const { router, error } = this.findRouter(accountId, primaryRouter, { forExit: true });
        if (!router) return refusedOrder(error);
        const exit = {
            router,
            accountId: accountId || 'PRIMARY',
            owner: { strategyId, ruleId, legId, tradeId },
            isExit: true,
            marketQuote,
            waitMs: EXIT_WAIT_MS,
            idempotencyKey: null,
            params,
            riskService,
            quantity: Number(params.quantity) || 0,
            sold: 0,
            value: 0,
            priceKnown: true,
            fillAt: null,
            filledAtLtp: false,
            orders: 0,
            waitedForPrice: false,
            brokerHolds: null,
            unfilled: 0,
            refused: 0,
            outcome: null
        };
        if (this.marketClosedFor(exit)) return refusedOrder('MARKET_CLOSED: the exchange takes no orders now');
        const first = await this.sendExitOrder(exit);
        // Goes on by itself until everything is closed. A paper order that is filled at once ends it right here.
        const settled = this.completeExit(exit, first);
        return {
            ...this.describeOrder(exit, first),
            pending: !exit.outcome,
            settled: exit.outcome ? null : settled,
            outcome: exit.outcome
        };
    }

    async completeExit(exit, firstOrder) {
        let sent = firstOrder;
        for (;;) {
            if (sent.answer === 'NOT_HELD') return this.endExit(exit, exit.sold > 0 ? 'PARTIAL' : 'NOT_HELD', 'NOTHING_LEFT_TO_CLOSE');
            let pauseMs = 0;
            if (sent.answer === 'NO_PRICE') {
                exit.waitedForPrice = true;
                pauseMs = PRICE_CHECK_MS;
            } else {
                let refusal = sent.error;
                if (sent.answer !== 'REFUSED') {
                    const part = this.filledAtOnce(exit, sent) || await this.followOrder(exit, sent);
                    exit.sold += part.filledQty;
                    exit.value += part.filledQty * part.avgPrice;
                    if (part.filledQty > 0) {
                        exit.fillAt = part.fillAt;
                        if (part.filledAtLtp) exit.filledAtLtp = true;
                        if (!(part.avgPrice > 0)) exit.priceKnown = false;
                    }
                    if (exit.sold >= exit.quantity) return this.endExit(exit, 'FILLED');
                    refusal = part.reason === 'ORDER_REJECTED' ? (part.text || 'the exchange refused the order') : null;
                }
                if (refusal) {
                    pauseMs = EXIT_REFUSED_PAUSES_MS[Math.min(exit.refused, EXIT_REFUSED_PAUSES_MS.length - 1)];
                    exit.refused += 1;
                    // Maybe the position was closed somewhere else, e.g. in the broker's own app.
                    exit.brokerHolds = await this.readBrokerHolding(exit);
                } else {
                    exit.unfilled += 1;
                }
                this.reportExitRetry(exit, refusal, pauseMs);
            }
            if (this.marketClosedFor(exit)) return this.endExit(exit, exit.sold > 0 ? 'PARTIAL' : 'NOT_FILLED', 'MARKET_CLOSED');
            if (pauseMs > 0) await this.fillTracker.wait(pauseMs);
            sent = await this.sendExitOrder(exit);
        }
    }

    endExit(exit, status, reason = '') {
        const { sold } = exit;
        exit.outcome = {
            status,
            filledQty: sold,
            avgPrice: sold > 0 && exit.priceKnown ? Number((exit.value / sold).toFixed(4)) : 0,
            fillAt: exit.fillAt || Date.now(),
            filledAtLtp: exit.filledAtLtp,
            orders: exit.orders,
            reason
        };
        return exit.outcome;
    }

    reportExitRetry(exit, refusal, pauseMs) {
        const symbol = String(exit.params.tradingsymbol || '').toUpperCase();
        const left = exit.quantity - exit.sold;
        const message = refusal
            ? `${symbol}: the exit order was refused (${refusal}). Next try in ${pauseMs / 1000} s.`
            : `${symbol}: the exit order was not filled within ${EXIT_WAIT_MS / 1000} s. ${left} are offered again at the current price.`;
        if (exit.riskService?.record) exit.riskService.record('EXIT_RETRY', message, { symbol, left, orders: exit.orders });
        else logWarn(message);
    }

    /** Paper exits never stop by themselves: outside market hours they trade at the last price. */
    marketClosedFor(exit) {
        return !exit.router.isPaperMode() && !isMarketOpen(exit.params.exchange);
    }

    /** Send the next order of an exit, for what is left of it. */
    async sendExitOrder(exit) {
        const left = Math.min(exit.quantity - exit.sold, this.heldQuantity(exit));
        if (!(left > 0)) return { answer: 'NOT_HELD', params: exit.params };
        const symbol = exit.params.tradingsymbol;
        if (exit.router.isPaperMode() && !exit.router.paperBroker.hasLivePrice(symbol)) return { answer: 'NO_PRICE', params: exit.params };
        const price = this.exitLimitPrice(exit);
        exit.orders += 1;
        return this.sendOrder({ ...exit, params: { ...exit.params, quantity: String(left), price: String(price) } });
    }

    /** What the account still holds of the position this exit closes. */
    heldQuantity({ router, accountId, riskService, params, sold, brokerHolds }) {
        const symbol = String(params.tradingsymbol || '').toUpperCase();
        if (router.isPaperMode()) {
            const net = router.paperBroker.netQuantity(symbol, params.producttype);
            return params.transactiontype === 'SELL' ? net : -net;
        }
        // Live: the position list of the broker is read into the risk service.
        if (!riskService?.positions) return brokerHolds ?? Infinity;
        const tracked = Number(riskService.positions.get(positionKey(symbol, accountId))?.quantity || 0) - sold;
        return Math.min(tracked, brokerHolds ?? Infinity);
    }

    /** Live: what the broker's own list shows for this contract now; null when it does not answer. */
    async readBrokerHolding({ router, params }) {
        if (router.isPaperMode()) return null;
        try {
            const symbol = String(params.tradingsymbol || '').toUpperCase();
            const { data } = await router.getPositions({ fresh: true });
            const net = data.reduce((sum, row) => (String(row.tradingsymbol || '').toUpperCase() === symbol
                && row.producttype === params.producttype ? sum + (Number(row.netqty) || 0) : sum), 0);
            return Math.max(0, params.transactiontype === 'SELL' ? net : -net);
        } catch {
            return null;
        }
    }

    /** The caller's own price for the first order; later ones start at the current bid (ask) with more and more room. */
    exitLimitPrice(exit) {
        const { params, router, orders, unfilled, waitedForPrice } = exit;
        const quote = router.paperBroker?.quotes?.get(String(params.tradingsymbol || '').toUpperCase());
        const best = Number(params.transactiontype === 'SELL' ? quote?.bid : quote?.ask) || Number(quote?.ltp) || 0;
        const callerPriceIsCurrent = orders === 0 && !waitedForPrice;
        if (Number(params.price) > 0 && (callerPriceIsCurrent || !(best > 0))) return Number(params.price);
        const allowance = Math.min(EXIT_MAX_ALLOWANCE_PCT, this.maxSlippagePct * (2 ** unfilled));
        return marketableLimitPrice(best, params.transactiontype, 0.05, { maxSlippagePct: allowance });
    }

    /** The broker router of an account, or why it cannot be used. A switched-off account can still close its positions. */
    findRouter(accountId, primaryRouter, { forExit = false } = {}) {
        if (!accountId || accountId === 'PRIMARY') {
            return primaryRouter ? { router: primaryRouter } : { error: 'Broker router unavailable' };
        }
        const account = this.accounts.get(accountId);
        if (!account || (!account.enabled && !forExit)) return { error: 'Trading account unavailable' };
        if (!account.credentials) return { error: 'Account credentials unavailable' };
        return { router: account.brokerRouter };
    }

    /** Why an order that adds exposure must not be sent now, or null. Paper and live follow the same rules. */
    entryProblem({ accountId, riskService, bypassRisk, entryPrice, marketQuote, params }) {
        if (this.isKillSwitchActive()) return 'KILL_SWITCH_ACTIVE: new entries blocked by kill switch';
        if (!bypassRisk && riskService) {
            const lossCheck = riskService.enforceDailyLossLimitSync?.();
            if (lossCheck?.blocked) return `Trading is stopped by the risk rules (${lossCheck.reason})`;
        }
        if (this.isFeedUnsafe()) return 'MARKET_FEED_UNSAFE: new entries blocked because market feed is stale or disconnected';
        if (riskService?.unconfirmed?.has(positionKey(params.tradingsymbol, accountId))) {
            return `${params.tradingsymbol} is still open from the last run, and the app cannot see that position now (opened in the other mode?)`;
        }

        const quantity = Math.abs(Number(params.quantity || 0));
        const maxQty = Math.min(this.maxQty, Number.isFinite(riskService?.maxQty) ? riskService.maxQty : Infinity);
        if (maxQty > 0 && quantity > maxQty) return `ORDER_QTY_LIMIT: quantity ${quantity} exceeds max ${maxQty}`;
        const refPrice = Number(entryPrice) > 0 ? Number(entryPrice) : 0;
        const estPrice = refPrice || Number(params.price || 0);
        const maxValue = Math.min(this.maxValue, Number.isFinite(riskService?.maxValue) ? riskService.maxValue : Infinity);
        if (maxValue > 0 && estPrice > 0 && quantity * estPrice > maxValue) return `ORDER_VALUE_LIMIT: estimated value exceeds ₹${maxValue}`;

        // Do not chase a price that already ran away from the one the signal saw.
        const isBuy = String(params.transactiontype || 'BUY').toUpperCase() === 'BUY';
        const quote = Number((isBuy ? marketQuote?.ask : marketQuote?.bid) || 0);
        if (refPrice > 0 && quote > 0) {
            const points = isBuy ? quote - refPrice : refPrice - quote;
            const pct = (points / refPrice) * 100;
            const maxPct = Number(riskService?.maxSlippagePct) > 0 ? Number(riskService.maxSlippagePct) : this.maxSlippagePct;
            const maxPts = Number(riskService?.maxSlippagePts) > 0 ? Number(riskService.maxSlippagePts) : this.maxSlippagePts;
            const seen = `MAX_SLIPPAGE_EXCEEDED: live quote ₹${quote.toFixed(2)} vs trigger ₹${refPrice.toFixed(2)}`;
            if (maxPct > 0 && pct > maxPct + 1e-6) return `${seen} (${pct.toFixed(2)}% > max ${maxPct}%)`;
            if (maxPts > 0 && points > maxPts + 1e-6) return `${seen} (${points.toFixed(2)} pts > max ${maxPts} pts)`;
        }
        return null;
    }

    /**
     * Sends one order. The order store gets it first, so that a restart can find out what became of
     * it. Resolves to { answer: 'ACCEPTED' | 'REFUSED' | 'LOST' | 'DUPLICATE', orderId, error, response, ... }.
     */
    async sendOrder({ router, accountId, owner, isExit, marketQuote, idempotencyKey, params }) {
        const isPaper = router.isPaperMode?.() ?? true;
        const intentId = crypto.randomUUID();
        // Angel gives the tag back in its order book (it may have 20 characters).
        const tag = intentId.replaceAll('-', '').slice(0, 20);
        const store = this.durableOrderStore;
        if (store) {
            const saved = await store.createIntent({
                intentId,
                accountId,
                idempotencyKey: idempotencyKey || intentId,
                params: { ...params, ...owner, tag, isExit, mode: isPaper ? BROKER_MODES.PAPER : BROKER_MODES.LIVE }
            });
            if (saved.intentId !== intentId) {
                return {
                    answer: 'DUPLICATE',
                    params,
                    intentId: saved.intentId,
                    orderId: saved.brokerOrderId || null,
                    error: 'This order was already sent; it is not sent twice.'
                };
            }
        }

        const sent = { params, tag, intentId: store ? intentId : null, orderId: null, uniqueOrderId: null, response: null, error: null };
        sent.orderSentAt = Date.now();
        sent.orderSentPerf = performance.now();
        try {
            sent.response = await router.placeOrder(
                isPaper ? { ...params, ...owner } : { ...params, ordertag: tag },
                { isExit, marketQuote, shadowMeta: { accountId, ...owner, idempotencyKey: idempotencyKey || intentId } }
            );
            sent.answer = orderAnswer(sent.response);
            if (sent.answer !== 'ACCEPTED') sent.error = sent.response?.message || 'Broker rejected order';
        } catch (error) {
            sent.answer = isPaper || error?.answerLost === false ? 'REFUSED' : 'LOST';
            sent.error = error instanceof Error ? error.message : String(error);
        }
        sent.brokerAcceptedAt = Date.now();
        sent.brokerAcceptedPerf = performance.now();
        sent.orderId = sent.response?.data?.orderid || null;
        sent.uniqueOrderId = sent.response?.data?.uniqueorderid || null;
        if (sent.answer === 'ACCEPTED') store?.markSubmitted(intentId, sent.orderId, sent.response);
        else if (sent.answer === 'REFUSED') store?.markRejected(intentId, sent.response || { message: sent.error });
        else store?.markUnknown(intentId, sent.error);
        return sent;
    }

    /** The fields callers show and log. */
    describeOrder(order, sent) {
        const data = sent.response?.data;
        return {
            accountId: order.accountId,
            status: ORDER_STATUS[sent.answer] || 'REJECTED',
            orderId: sent.orderId || null,
            intentId: sent.intentId || null,
            orderPrice: Number(sent.params?.price) || null,
            fillPrice: Number(data?.fillPrice) || null,
            filledShares: Number(data?.filledShares) || null,
            orderSentAt: sent.orderSentAt ?? null,
            orderSentPerf: sent.orderSentPerf ?? null,
            brokerAcceptedAt: sent.brokerAcceptedAt ?? null,
            brokerAcceptedPerf: sent.brokerAcceptedPerf ?? null,
            error: sent.error || null,
            response: sent.response || null
        };
    }

    /** The outcome of an order that was already filled when the broker answered (paper), else null. */
    filledAtOnce(order, sent) {
        const data = sent.response?.data;
        if (sent.answer !== 'ACCEPTED' || data?.pending !== false || !(Number(data.fillPrice) > 0)) return null;
        const outcome = {
            orderId: sent.orderId,
            uniqueOrderId: sent.uniqueOrderId,
            status: 'FILLED',
            filledQty: Number(data.filledShares || sent.params.quantity),
            avgPrice: Number(data.fillPrice),
            fillAt: sent.brokerAcceptedAt,
            filledAtLtp: data.filledAtLtp === true,
            waitedMs: 0,
            reason: '',
            text: ''
        };
        this.orderEnded(order, sent, outcome);
        return outcome;
    }

    /** Resolves to how an order ended that was not filled at once, or whose answer got lost. */
    async followOrder(order, sent, onFill = null) {
        const { params } = sent;
        const followed = {
            router: order.router,
            symbol: params.tradingsymbol,
            side: params.transactiontype,
            quantity: params.quantity,
            waitMs: order.waitMs,
            isExit: order.isExit,
            automated: params.automated === true,
            strategyId: order.owner.strategyId,
            legId: order.owner.legId,
            onFill
        };
        const outcome = sent.answer === 'LOST'
            ? await this.fillTracker.followLost({
                ...followed,
                tag: sent.tag,
                sentAt: sent.orderSentAt,
                isKnownOrder: (orderId) => Boolean(this.durableOrderStore?.findByOrderId(orderId))
            })
            : await this.fillTracker.follow({ ...followed, orderId: sent.orderId, uniqueOrderId: sent.uniqueOrderId });
        this.orderEnded(order, sent, outcome);
        return outcome;
    }

    orderEnded(order, sent, outcome) {
        if (sent.intentId) this.durableOrderStore?.markFinished(sent.intentId, outcome);
        if (outcome.filledQty > 0) order.router.accountChanged?.();
        this.emit('order:ended', { accountId: order.accountId, symbol: sent.params.tradingsymbol, side: sent.params.transactiontype, automated: sent.params.automated === true, outcome });
    }

    /** Cancels every order that waits, except exits. Resolves to how each one ended. */
    async cancelOpenOrders(reason) {
        const ended = [];
        for (;;) {
            ended.push(...await this.fillTracker.finishNow((entry) => !entry.isExit, reason));
            if (this.sending.size === 0) return ended;
            // Orders on their way to the broker can only be cancelled once they are answered.
            await Promise.allSettled([...this.sending]);
            await new Promise((resolve) => setImmediate(resolve));
        }
    }

    /**
     * Orders placed by hand to close a position would open a new one as soon as nothing is left to
     * close. Cancels those that are larger than `room`. Returns null when there are none.
     */
    cancelOrdersBeyond({ accountId = 'PRIMARY', symbol, side, room, primaryRouter = null }) {
        const { router } = this.findRouter(accountId, primaryRouter, { forExit: true });
        let left = room;
        const tooMany = new Set(this.fillTracker
            .list((entry) => entry.router === router && !entry.isExit && entry.symbol === symbol && entry.side === side)
            .filter((entry) => {
                left -= entry.quantity - entry.filledQty;
                return left < 0;
            }));
        return tooMany.size > 0 ? this.fillTracker.finishNow((entry) => tooMany.has(entry), 'POSITION_CLOSED') : null;
    }

    /**
     * After a restart (or a switch to live): orders of the last run that could still be filled.
     * Automated ones are cancelled, because their rule decides anew; manual ones go on waiting and
     * are registered with risk management when they are filled. Resolves when the automated ones have ended.
     */
    async resumeOpenOrders({ accountId = 'PRIMARY', router, riskService = null }) {
        const store = this.durableOrderStore;
        if (!store || !router) return;
        await store.load();
        const waits = [];
        for (const intent of store.openIntents()) {
            const { tag, mode = BROKER_MODES.PAPER, isExit = false, strategyId, ruleId, legId, tradeId, ...params } = intent.params || {};
            if (intent.accountId !== accountId || mode !== router.getMode()) continue;
            const automated = params.automated === true;
            const order = { router, accountId, owner: { strategyId, ruleId, legId, tradeId }, isExit, waitMs: automated ? 0 : null };
            const sent = {
                answer: intent.brokerOrderId ? 'ACCEPTED' : 'LOST',
                params,
                tag,
                intentId: intent.intentId,
                orderId: intent.brokerOrderId,
                uniqueOrderId: intent.response?.data?.uniqueorderid || null,
                orderSentAt: Date.parse(intent.createdAt) || Date.now()
            };
            const ended = this.followOrder(order, sent, automated ? null : ({ quantity, price }) => riskService?.registerEntry({
                symbol: params.tradingsymbol,
                side: params.transactiontype,
                quantity,
                entryPrice: price || Number(params.price) || 0,
                exchange: params.exchange,
                token: params.symboltoken,
                productType: params.producttype,
                accountId,
                strategyId
            })).catch((error) => logError('An order of the last run could not be followed', { error: error?.message }));
            if (automated) waits.push(ended);
        }
        await Promise.all(waits);
    }
}

function findIndexSafe(items, id) {
    return items.findIndex((item) => item.id === id);
}
