import { readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { EventEmitter } from 'node:events';
import { calculateOrderCharges, normalizeChargeRates } from '../../../shared/charges.js';
import { logError, logInfo, logWarn } from '../logger.js';
import { StateFile } from './atomicFile.js';
import { istDayKey } from './istTime.js';
import { marketableLimitPrice } from './limitPrice.js';

// How often the day P&L is compared with the universal limits.
const UNIVERSAL_CHECK_MS = 1_000;
const UNIVERSAL_REASONS = new Set(['UNIVERSAL_MAX_LOSS', 'UNIVERSAL_MAX_PROFIT']);
// An exit that could not even start (no connection to the account, market closed) is tried again after this time.
const EXIT_START_AGAIN_MS = 5_000;
// Exit All answers after this time at the latest; what is still open then goes on by itself.
const EXIT_ALL_ANSWER_MS = 10_000;

const upper = (symbol) => String(symbol || '').trim().toUpperCase();
const opposite = (side) => (side === 'SELL' ? 'BUY' : 'SELL');
const round2 = (value) => Math.round(value * 100) / 100;
const sumQuantity = (parts) => parts.reduce((sum, part) => sum + part.quantity, 0);
const averagePrice = (parts) => Number((parts.reduce((sum, part) => sum + (part.entryPrice * part.quantity), 0) / sumQuantity(parts)).toFixed(4));

/** Two accounts can hold the same contract, so a position is known by both. The main account needs only the symbol. */
export function positionKey(symbol, accountId = 'PRIMARY') {
    return upper(!accountId || accountId === 'PRIMARY' ? symbol : `${accountId}|${upper(symbol)}`);
}
const keyOf = ({ symbol, accountId }) => positionKey(symbol, accountId);
const pendingKey = (exit) => `${keyOf(exit)}|${exit.owner}`;

/** A saved position in the shape used here (older files have no owners). */
function savedPosition(item) {
    const strategyId = item.strategyId || 'algo1';
    return {
        accountId: 'PRIMARY',
        mode: 'PAPER',
        ...item,
        symbol: upper(item.symbol),
        strategyId,
        strategyOwners: item.strategyOwners && Object.keys(item.strategyOwners).length > 0
            ? item.strategyOwners
            : {
                [strategyId]: {
                    strategyId,
                    ruleId: item.ruleId || null,
                    legId: item.legId || null,
                    quantity: Number(item.quantity),
                    entryPrice: Number(item.entryPrice),
                    manageOwnStops: Boolean(item.manageOwnStops)
                }
            }
    };
}

/**
 * Knows every open position, watches its stops and closes it.
 *
 * Events:
 *   'risk:exit'  { symbol, strategyId, legId, quantity, exitPrice, reason, closedAt, accountId }
 *                contracts of a strategy are gone, whoever closed them (exitPrice null: not known)
 *   'risk:locked' { reason }, 'risk:unlocked', 'risk:settings_updated'
 */
export class RiskManagementService extends EventEmitter {
    constructor({
        brokerRouter,
        settingsStore,
        accountManager = null,
        maxQty = 0,
        maxValue = 0,
        instrumentService = null,
        getLiveLtp = null,
        timelineTracker = null,
        maxSlippagePct = 1.0,
        maxSlippagePts = 0,
        stateFile = path.join(process.cwd(), '.data', 'risk-state.json')
    } = {}) {
        super();
        // symbol -> latest streamed price; keeps the live day P&L current between two answers of the broker.
        this.getLiveLtp = typeof getLiveLtp === 'function' ? getLiveLtp : null;
        this.timelineTracker = timelineTracker || null;
        this.maxSlippagePct = Number.isFinite(Number(maxSlippagePct)) && Number(maxSlippagePct) > 0 ? Number(maxSlippagePct) : 1.0;
        this.maxSlippagePts = Number.isFinite(Number(maxSlippagePts)) && Number(maxSlippagePts) >= 0 ? Number(maxSlippagePts) : 0;
        this.brokerRouter = brokerRouter;
        this.settingsStore = settingsStore;
        this.accountManager = accountManager;
        this.maxQty = Number(maxQty) > 0 ? Number(maxQty) : Infinity;
        this.maxValue = Number(maxValue) > 0 ? Number(maxValue) : Infinity;
        this.instrumentService = instrumentService;

        // key (see positionKey) -> position. `strategyOwners` says how much of it belongs to which strategy.
        this.positions = new Map();
        // Positions of the last run that the broker's own list has not confirmed yet. They are not
        // watched, and nothing is sold for them.
        this.unconfirmed = new Map();
        // Exits under way: key -> Map(owner -> { strategyId, quantity }).
        this.exits = new Map();
        // The same exits in the form that is saved, so that a restart can finish them.
        this.pendingExits = new Map();
        // Entries under way: symbol -> Map(strategyId -> number of orders).
        this.inFlightByStrategy = new Map();
        this.exitNumber = 0;

        this.consecutiveSlHits = 0;
        // Strategies that stop each side (leg) by its own stop losses, and those in a row: legId -> count.
        this.perLegStrategies = new Set();
        this.legSlHits = {};
        this.halted = false;
        this.haltReason = null;
        this.dayKey = istDayKey();
        this.lastUniversalCheck = 0;
        this.dayPnl = null; // { gross, charges, net, at }
        this.liveAccount = { positions: null, rms: null, askedAt: 0, reading: false };
        this.liveCapital = 0;
        this.chargeRates = normalizeChargeRates();
        this.eventLog = [];

        this.stateFile = new StateFile(stateFile, () => this.toState());
        this.persistTimer = null;
    }

    // ---------------------------------------------------------------- state

    async init() {
        const { filePath } = this.stateFile;
        let saved = null;
        try {
            saved = JSON.parse(await readFile(filePath, 'utf8'));
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                logWarn('Risk state could not be restored; resetting safely', { error: error?.message });
                await rename(filePath, `${filePath}.corrupt-${Date.now()}`).catch(() => {});
            }
        }
        // Counters and a halt are valid for one day, an open position until it is closed.
        if (saved?.dayKey === this.dayKey) {
            this.halted = Boolean(saved.halted);
            this.haltReason = saved.haltReason || null;
            this.consecutiveSlHits = Number(saved.consecutiveSlHits || 0);
            this.legSlHits = { ...saved.legSlHits };
        }
        for (const item of [...(saved?.unconfirmed || []), ...(saved?.positions || [])]) {
            if (item?.symbol && Number(item.quantity) > 0) this.unconfirmed.set(keyOf(item), savedPosition(item));
        }
        for (const item of saved?.pendingExits || []) {
            if (!item?.owner) continue;
            // Older files do not say whose exit it is.
            const accountId = item.accountId || Array.from(this.unconfirmed.values()).find((p) => p.symbol === item.symbol)?.accountId || 'PRIMARY';
            const exit = { ...item, accountId, retryAt: 0 };
            this.pendingExits.set(pendingKey(exit), exit);
        }
    }

    toState() {
        return {
            version: 2,
            dayKey: this.dayKey,
            halted: this.halted,
            haltReason: this.haltReason,
            consecutiveSlHits: this.consecutiveSlHits,
            legSlHits: this.legSlHits,
            positions: Array.from(this.positions.values()),
            unconfirmed: Array.from(this.unconfirmed.values()),
            pendingExits: Array.from(this.pendingExits.values()),
            updatedAt: new Date().toISOString()
        };
    }

    save() {
        return this.stateFile.save();
    }

    saveSoon() {
        if (this.persistTimer) return;
        this.persistTimer = setTimeout(() => {
            this.persistTimer = null;
            void this.save();
        }, 3000);
        this.persistTimer.unref?.();
    }

    resetDayIfNeeded(now = new Date()) {
        const key = istDayKey(now);
        if (key === this.dayKey) return;
        const wasHalted = this.halted;
        this.dayKey = key;
        this.consecutiveSlHits = 0;
        this.legSlHits = {};
        this.halted = false;
        this.haltReason = null;
        this.dayPnl = null;
        this.liveAccount = { positions: null, rms: null, askedAt: 0, reading: false };
        this.liveCapital = 0;
        this.brokerRouter?.accountChanged?.();
        this.record('DAY_RESET', 'New trading day started; risk counters and halt state reset');
        if (wasHalted) this.emit('risk:unlocked', this.getStatus());
    }

    getSettings() {
        const stored = this.settingsStore?.getSettings?.('default', 'default')?.settings;
        return stored?.risk || {};
    }

    setTimelineTracker(tracker) {
        this.timelineTracker = tracker || null;
    }

    setSlippageLimits({ maxSlippagePct, maxSlippagePts } = {}) {
        if (maxSlippagePct != null) {
            const pct = Number(maxSlippagePct);
            if (Number.isFinite(pct) && pct > 0 && pct <= 10) this.maxSlippagePct = pct;
        }
        if (maxSlippagePts != null) {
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

    getChargeRates() {
        const stored = this.settingsStore?.getSettings?.('default', 'default')?.settings;
        return normalizeChargeRates(stored?.charges || this.chargeRates);
    }

    setChargeRates(rates) {
        this.chargeRates = normalizeChargeRates(rates);
        return { ...this.chargeRates };
    }

    record(type, message, extra = {}) {
        const event = { at: new Date().toISOString(), type, message, ...extra };
        this.eventLog.unshift(event);
        this.eventLog = this.eventLog.slice(0, 100);
        this.saveSoon();
        logInfo(`RISK ${type}: ${message}`, extra);
    }

    getStatus() {
        this.resetDayIfNeeded();
        const positions = Array.from(this.positions.values()).map((pos) => ({
            ...pos,
            pnl: Number(this.calculatePnl(pos, pos.lastLtp || pos.entryPrice).toFixed(2)),
            // Contracts whose exit order is under way.
            exiting: this.exitingQuantity(keyOf(pos))
        }));
        this.refreshDayPnl();
        const openPnl = positions.reduce((sum, pos) => sum + pos.pnl, 0);
        const { net, gross, charges } = this.dayPnl || { net: openPnl, gross: openPnl, charges: 0 };
        return {
            ok: true,
            halted: this.halted,
            haltReason: this.haltReason,
            consecutiveSlHits: this.consecutiveSlHits,
            legSlHits: { ...this.legSlHits },
            dayKey: this.dayKey,
            dayPnl: round2(net),
            grossDayPnl: round2(gross),
            chargesPaid: round2(charges),
            netDayPnl: round2(net),
            chargeRates: this.getChargeRates(),
            slippageLimits: this.getSlippageLimits(),
            positions,
            // Open positions of the last run that the app cannot see now, so it cannot protect them.
            unwatched: Array.from(this.unconfirmed.values()).map(({ symbol, side, quantity, mode, accountId }) => ({ symbol, side, quantity, mode, accountId })),
            pendingExits: Array.from(this.pendingExits.values()),
            settings: this.getSettings(),
            events: this.eventLog.slice(0, 100)
        };
    }

    // ---------------------------------------------------------------- halt

    canTrade() {
        this.resetDayIfNeeded();
        return !this.halted;
    }

    /** No new entries for the rest of the day. Exits and stops go on. */
    halt(reason) {
        this.halted = true;
        this.haltReason = reason;
        this.saveSoon();
        this.emit('risk:locked', { reason });
    }

    resetHalt() {
        this.halted = false;
        this.haltReason = null;
        this.consecutiveSlHits = 0;
        this.legSlHits = {};
        this.record('RISK_UNLOCKED', 'Risk halt manually reset; automation and trading resumed');
        this.emit('risk:unlocked', this.getStatus());
        return this.getStatus();
    }

    /** Checked before every new order: is one of the day's limits reached at the prices of this moment? */
    enforceDailyLossLimitSync() {
        this.resetDayIfNeeded();
        if (!this.halted) this.checkUniversalExit({ now: true });
        return this.halted ? { blocked: true, reason: this.haltReason || 'RISK_LOCKED' } : { blocked: false };
    }

    onSlExit() {
        this.consecutiveSlHits += 1;
        this.record('CONSECUTIVE_SL', `Consecutive SL count = ${this.consecutiveSlHits}`);
        const settings = this.getSettings();
        if (settings.csl_enabled && !this.halted && this.consecutiveSlHits >= Number(settings.csl_max_count || 3)) {
            this.record('ALGO_STOPPED', 'Algo stopped for the rest of the day: consecutive SL limit reached', {
                consecutiveSlHits: this.consecutiveSlHits
            });
            this.halt('CONSECUTIVE_SL_LIMIT');
        }
    }

    onProfitableExit({ strategyId, legId }) {
        if (this.perLegStrategies.has(strategyId)) this.forgetLosses(legId);
        else this.consecutiveSlHits = 0;
    }

    /** The stop losses of this strategy count for the side they hit, not for the whole account. */
    countLossesPerLeg(strategyId) {
        this.perLegStrategies.add(strategyId);
    }

    /** Stop losses in a row after which a side of such a strategy stops: "Max SL Hits", or the first when that is off. */
    maxLossesInARow() {
        const settings = this.getSettings();
        return settings.csl_enabled ? Number(settings.csl_max_count || 3) : 1;
    }

    lossesInARow(legId) {
        return this.legSlHits[legId] || 0;
    }

    forgetLosses(legId) {
        delete this.legSlHits[legId];
        this.saveSoon();
    }

    // ---------------------------------------------------------------- who holds what
    // `key` is always the answer of positionKey(); for the main account that is the symbol.

    routerFor(accountId) {
        if (!accountId || accountId === 'PRIMARY') return this.brokerRouter;
        return this.accountManager?.getAccount?.(accountId)?.brokerRouter || null;
    }

    getStrategyQuantity(key, strategyId = 'algo1') {
        return this.positions.get(upper(key))?.strategyOwners[strategyId]?.quantity || 0;
    }

    acquireStrategyInFlight(symbol, strategyId = 'algo1') {
        const key = upper(symbol);
        if (!key || !strategyId) return;
        const counts = this.inFlightByStrategy.get(key) || new Map();
        counts.set(strategyId, (counts.get(strategyId) || 0) + 1);
        this.inFlightByStrategy.set(key, counts);
    }

    releaseStrategyInFlight(symbol, strategyId = 'algo1') {
        const key = upper(symbol);
        const counts = this.inFlightByStrategy.get(key);
        if (!counts) return;
        const left = (counts.get(strategyId) || 0) - 1;
        if (left > 0) counts.set(strategyId, left);
        else counts.delete(strategyId);
        if (counts.size === 0) this.inFlightByStrategy.delete(key);
    }

    positionsOf(symbol) {
        const wanted = upper(symbol);
        return Array.from(this.positions.values()).filter((position) => position.symbol === wanted);
    }

    /** Does another strategy already hold this contract (in any account), or is it buying it right now? */
    hasOtherStrategyExposure(symbol, strategyId = 'algo1') {
        const key = upper(symbol);
        const holder = this.positionsOf(key).flatMap((position) => Object.values(position.strategyOwners)).find((o) => o.strategyId !== strategyId && o.quantity > 0);
        if (holder) return { blocked: true, otherStrategyId: holder.strategyId, reason: 'OTHER_STRATEGY_HOLDS_POSITION' };
        const buyer = Array.from(this.inFlightByStrategy.get(key)?.keys() || []).find((id) => id !== strategyId);
        if (buyer) return { blocked: true, otherStrategyId: buyer, reason: 'OTHER_STRATEGY_ORDER_IN_FLIGHT' };
        return { blocked: false, otherStrategyId: null, reason: null };
    }

    /**
     * True when an order only reduces or closes a tracked position (never opens or adds
     * exposure). Such orders stay allowed while trading is halted, so a trader can always exit.
     */
    isReducingOrder(symbol, side, quantity, accountId = 'PRIMARY') {
        const position = this.positions.get(positionKey(symbol, accountId));
        if (!position) return false;
        const orderSide = String(side || '').toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
        const qty = Math.abs(Number(quantity) || 0);
        return position.side !== orderSide && qty > 0 && qty <= position.quantity;
    }

    calculatePnl(position, ltp) {
        if (!position) return 0;
        const quantity = Number(position.quantity) || 0;
        return position.side === 'BUY'
            ? (Number(ltp) - position.entryPrice) * quantity
            : (position.entryPrice - Number(ltp)) * quantity;
    }

    /**
     * Books a filled order. The same side adds to the position (average price); the opposite side
     * reduces or closes it, and only what is left over opens the other side. A manual SELL that
     * closes a BUY is never tracked as a new short.
     */
    registerEntry({
        symbol,
        side,
        quantity,
        entryPrice,
        exchange = 'NSE',
        token = '',
        productType = 'INTRADAY',
        accountId = 'PRIMARY',
        strategyId = 'algo1',
        ruleId = null,
        legId = null,
        manageOwnStops = false
    }) {
        this.resetDayIfNeeded();
        const name = upper(symbol);
        const key = positionKey(symbol, accountId);
        const orderSide = String(side).toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
        const price = Number(entryPrice) || 0;
        let qty = Math.abs(Number(quantity) || 0);
        if (!name || qty <= 0) return;
        if (this.unconfirmed.has(key)) this.confirmPosition(key);

        const existing = this.positions.get(key);
        if (existing && existing.side !== orderSide) {
            const closing = Math.min(qty, existing.quantity);
            this.reducePosition(key, { strategyId, legId, quantity: closing, price: price > 0 ? price : null, reason: 'POSITION_CLOSED' });
            qty -= closing;
        }
        if (qty <= 0 || price <= 0) return;

        let position = this.positions.get(key);
        if (!position) {
            position = {
                symbol: name,
                side: orderSide,
                quantity: 0,
                entryPrice: price,
                exchange,
                token: String(token),
                productType,
                accountId: accountId || 'PRIMARY',
                mode: this.routerFor(accountId)?.getMode?.() || 'PAPER',
                strategyId,
                ruleId,
                legId,
                manageOwnStops: Boolean(manageOwnStops),
                strategyOwners: {},
                registeredAt: Date.now(),
                ctcArmed: false,
                profitLockArmed: false
            };
            this.positions.set(key, position);
        }
        const owner = position.strategyOwners[strategyId] || { strategyId, ruleId: null, legId: null, quantity: 0, entryPrice: price };
        owner.entryPrice = averagePrice([owner, { quantity: qty, entryPrice: price }]);
        owner.quantity += qty;
        if (ruleId) owner.ruleId = ruleId;
        if (legId) owner.legId = legId;
        owner.manageOwnStops = Boolean(manageOwnStops);
        position.strategyOwners[strategyId] = owner;
        this.ownersChanged(position);

        this.record('POSITION_TRACKED', `${position.side} ${name} tracked for risk management`, {
            symbol: name, entryPrice: position.entryPrice, quantity: position.quantity, stopLoss: position.stopLoss, strategyId, ruleId, legId
        });
        void this.save();
    }

    /**
     * The only place where contracts leave a position. They are taken from `strategyId` first, then
     * from the others. price null: not known (closed outside this app).
     * silent: the strategy itself books this exit, so it gets no event.
     */
    reducePosition(positionId, { strategyId = null, legId = null, quantity, price = null, filledAtLtp = false, reason, at = Date.now(), silent = false }) {
        const key = upper(positionId);
        const position = this.positions.get(key);
        if (!position) return;
        const { symbol } = position;
        const owners = Object.values(position.strategyOwners);
        owners.sort((a, b) => Number(b.strategyId === strategyId) - Number(a.strategyId === strategyId));
        const refPrice = Number(price) || position.lastLtp || 0;
        const parts = [];
        let left = Math.min(Number(quantity) || 0, position.quantity);
        const gains = [];
        for (const owner of owners) {
            const part = Math.min(left, owner.quantity);
            if (!(part > 0)) continue;
            left -= part;
            owner.quantity -= part;
            if (owner.quantity <= 0) delete position.strategyOwners[owner.strategyId];
            if (refPrice > 0) gains.push({ owner, pnl: this.calculatePnl({ side: position.side, entryPrice: owner.entryPrice, quantity: part }, refPrice) });
            parts.push({ strategyId: owner.strategyId, quantity: part });
        }
        if (parts.length === 0) return;
        if (reason === 'SL_HIT' && this.perLegStrategies.has(strategyId) && !position.strategyOwners[strategyId]) {
            // Counted before 'risk:exit', whose listener stops the side.
            this.legSlHits[legId] = this.lossesInARow(legId) + 1;
        } else if (reason !== 'SL_HIT') {
            for (const { owner, pnl } of gains) if (pnl > 0) this.onProfitableExit(owner);
        }

        const closed = sumQuantity(parts);
        if (Object.keys(position.strategyOwners).length === 0) {
            this.positions.delete(key);
            for (const [id, pending] of this.pendingExits) {
                if (keyOf(pending) === key && !this.exits.get(key)?.has(pending.owner)) this.pendingExits.delete(id);
            }
            this.record(reason, `${symbol} position closed`, { symbol, side: position.side, quantity: closed, exitPrice: price });
        } else {
            this.ownersChanged(position);
            this.record(reason, `${symbol} reduced by ${closed}; ${position.quantity} still open`, { symbol, closedQty: closed, remainingQty: position.quantity, exitPrice: price });
        }
        void this.save();

        // A waiting order to close more than is left would open a new position on the other side.
        const cancelled = this.accountManager?.cancelOrdersBeyond({
            accountId: position.accountId,
            primaryRouter: this.brokerRouter,
            symbol,
            side: opposite(position.side),
            room: this.positions.has(key) ? position.quantity - this.exitingQuantity(key) : 0
        });
        void cancelled?.then((orders) => this.record('ORDER_CANCELLED', `${symbol}: ${orders.length} waiting ${opposite(position.side)} order(s) cancelled, because the position they were for is closed`, { symbol }));

        for (const part of parts) {
            if (silent && part.strategyId === strategyId) continue;
            this.emit('risk:exit', {
                symbol,
                strategyId: part.strategyId,
                legId: part.strategyId === strategyId ? legId : null,
                quantity: part.quantity,
                exitPrice: Number(price) > 0 ? Number(price) : null,
                filledAtLtp,
                reason,
                closedAt: at,
                accountId: position.accountId
            });
        }
    }

    /** Totals, average price and stop of a position follow from what its owners hold. */
    ownersChanged(position) {
        const owners = Object.values(position.strategyOwners);
        position.quantity = sumQuantity(owners);
        position.entryPrice = averagePrice(owners);
        position.changedAt = Date.now();
        if (owners.length === 1) {
            const [{ strategyId, ruleId, legId, manageOwnStops }] = owners;
            Object.assign(position, { strategyId, ruleId, legId, manageOwnStops });
        }
        this.updateStop(position);
    }

    // ---------------------------------------------------------------- positions of the last run

    /** The broker still holds this position of the last run: watch it again. */
    confirmPosition(positionId) {
        const key = upper(positionId);
        const position = this.unconfirmed.get(key);
        if (!position) return null;
        this.unconfirmed.delete(key);
        position.changedAt = 0;
        this.positions.set(key, position);
        this.record('POSITION_TRACKED', `${position.side} ${position.symbol} of the last run is watched again`, { symbol: position.symbol, entryPrice: position.entryPrice, quantity: position.quantity, stopLoss: position.stopLoss });
        void this.save();
        return position;
    }

    // ---------------------------------------------------------------- stops

    /** The algo that watched the stops of this position does not know it any more. */
    takeOverStops(key, strategyId) {
        const position = this.positions.get(upper(key));
        position.strategyOwners[strategyId].manageOwnStops = false;
        this.ownersChanged(position);
        void this.save();
    }

    /** The parts of a position whose stops are watched here. Algo 2 watches its own. */
    watchedOwners(position) {
        return Object.values(position.strategyOwners).filter((owner) => !owner.manageOwnStops && owner.quantity > 0);
    }

    /** Initial stop for a position: entry ∓ SL points, or null when the SL is off (disabled or 0 points). */
    initialStopLoss(side, entryPrice, settings = this.getSettings()) {
        const slPoints = Number(settings.sl_points || 0);
        if (!settings.sl_enabled || !(slPoints > 0)) return null;
        const stop = side === 'SELL' ? entryPrice + slPoints : entryPrice - slPoints;
        return Number(stop.toFixed(2));
    }

    /**
     * Where the stop sits once cost-to-cost is active: entry + lock points for a BUY,
     * entry - lock points for a SELL. The lock is capped below the trigger so arming
     * never puts the stop above the price that armed it.
     */
    ctcStopPrice(position, settings = this.getSettings()) {
        const trigger = Math.max(0, Number(settings.ctc_trigger_points || 0));
        let lock = Number(settings.ctc_lock_points || 0);
        if (!Number.isFinite(lock) || lock < 0) lock = 0;
        if (trigger > 0 && lock >= trigger) lock = trigger / 2;
        const stop = position.side === 'SELL' ? position.entryPrice - lock : position.entryPrice + lock;
        return Number(stop.toFixed(2));
    }

    updateStop(position, settings = this.getSettings()) {
        const watched = this.watchedOwners(position);
        if (watched.length === 0) {
            position.stopLoss = null;
            return;
        }
        const group = { side: position.side, entryPrice: averagePrice(watched) };
        position.stopLoss = position.ctcArmed ? this.ctcStopPrice(group, settings) : this.initialStopLoss(group.side, group.entryPrice, settings);
    }

    syncOpenPositionsWithSettings() {
        const settings = this.getSettings();
        for (const position of this.positions.values()) {
            // Switching CTC or profit lock off forgets its armed state, so switching it back on
            // starts again from the trigger instead of exiting on a stale arm.
            if (!settings.ctc_enabled) position.ctcArmed = false;
            if (!settings.pl_enabled) position.profitLockArmed = false;
            this.updateStop(position, settings);
        }
        this.saveSoon();
        this.emit('risk:settings_updated', this.getStatus());
    }

    async processTick(symbol, ltp, timing = null) {
        this.resetDayIfNeeded();
        const paperExits = [];
        for (const position of this.positionsOf(symbol)) {
            const stops = this.checkPositionStops(position, ltp, timing);
            // A paper order is answered at once. A live answer takes a while, and the next prices must not wait for it.
            if (stops && this.routerFor(position.accountId)?.isPaperMode()) paperExits.push(stops);
        }
        this.checkUniversalExit();
        this.repeatPendingExits(symbol);
        await Promise.all(paperExits);
    }

    /** Stop loss, cost-to-cost and profit lock at a new price. Returns the exits this starts, or null. */
    checkPositionStops(position, ltp, timing = null) {
        const { symbol, accountId } = position;
        const key = keyOf(position);
        const price = Number(ltp);
        if (!Number.isFinite(price) || price <= 0) return null;
        position.lastLtp = price;

        // What is already being sold needs no stop any more. A halt blocks new entries only:
        // open positions keep their stops.
        const watched = this.watchedOwners(position)
            .filter((owner) => !this.exitWaits(key, owner.strategyId))
            .map((owner) => ({ ...owner, quantity: owner.quantity - this.exitingQuantity(key, owner.strategyId) }))
            .filter((owner) => owner.quantity > 0);
        if (watched.length === 0) return null;
        const group = { side: position.side, quantity: sumQuantity(watched), entryPrice: averagePrice(watched) };
        const isBuy = group.side === 'BUY';
        const settings = this.getSettings();
        const close = (reason) => Promise.all(watched.map(({ strategyId, ruleId, legId, quantity }) => (
            this.exitPosition({ symbol, strategyId, ruleId, legId, quantity, reason, price, timing, contract: { accountId } }))));

        // The SL comes before CTC and profit lock. Once cost-to-cost is active its stop replaces the
        // SL, so that exit is reported as CTC and does not count towards the consecutive-SL limit.
        if (settings.sl_enabled && Number(settings.sl_points || 0) > 0 && !(settings.ctc_enabled && position.ctcArmed)) {
            position.stopLoss ??= this.initialStopLoss(group.side, group.entryPrice, settings);
            if (isBuy ? price <= position.stopLoss : price >= position.stopLoss) {
                this.record('SL_HIT', `${symbol} stop loss hit`, { symbol, price, stopLoss: position.stopLoss });
                return close('SL_HIT');
            }
        }

        // Cost-to-cost: once price has moved `ctc_trigger_points` in favour, the stop moves
        // to entry ± `ctc_lock_points` (0 = exact cost). Never arm and exit on the same tick.
        // A trigger of 0 switches CTC off.
        const ctcTrigger = Number(settings.ctc_trigger_points || 0);
        if (settings.ctc_enabled && (ctcTrigger > 0 || position.ctcArmed)) {
            const stop = this.ctcStopPrice(group, settings);
            if (!position.ctcArmed) {
                if (isBuy ? price >= group.entryPrice + ctcTrigger : price <= group.entryPrice - ctcTrigger) {
                    position.ctcArmed = true;
                    position.stopLoss = stop;
                    this.record('CTC_ACTIVE', `${symbol} cost-to-cost active; stop moved to ${stop}`, {
                        symbol, entryPrice: group.entryPrice, price, stopLoss: stop
                    });
                }
            } else {
                position.stopLoss = stop;
                if (isBuy ? price <= stop : price >= stop) return close('CTC_COST_EXIT');
            }
        }

        // Profit lock: arms at the trigger amount; any later tick at or below the lock amount
        // exits at once. A trigger of 0 switches it off.
        const plTrigger = Number(settings.pl_trigger_amount || 0);
        if (settings.pl_enabled && (plTrigger > 0 || position.profitLockArmed)) {
            const pnl = this.calculatePnl(group, price);
            if (!position.profitLockArmed && pnl >= plTrigger) {
                position.profitLockArmed = true;
                this.record('LOCK_ARMED', `${symbol} profit lock armed`, { symbol, pnl, price });
            } else if (position.profitLockArmed && pnl <= Number(settings.pl_lock_amount || 0)) {
                return close('PROFIT_LOCK_EXIT');
            }
        }
        return null;
    }

    // ---------------------------------------------------------------- exits

    /** Contracts that are being sold right now, of one strategy or of all. */
    exitingQuantity(key, strategyId = null) {
        const claims = Array.from(this.exits.get(upper(key))?.values() || []);
        return sumQuantity(claims.filter((claim) => !strategyId || claim.strategyId === strategyId));
    }

    /** Is this owner selling right now? */
    isSelling(key, owner) {
        return Boolean(this.exits.get(upper(key))?.has(owner));
    }

    /** An exit of this strategy could not start and is repeated soon: no second one is needed. */
    exitWaits(key, strategyId) {
        return Array.from(this.pendingExits.values()).some((pending) => keyOf(pending) === key && pending.strategyId === strategyId && pending.retryAt > 0);
    }

    /**
     * Reserves contracts for one exit, so that two exits never sell the same ones.
     * Returns how many: 0 when this owner is already selling, or nothing is left to sell.
     */
    claimExit(key, { strategyId, owner, quantity = null }) {
        const claims = this.exits.get(key) || new Map();
        if (claims.has(owner) || this.unconfirmed.has(key)) return 0;
        const position = this.positions.get(key);
        const wanted = quantity == null ? Infinity : Number(quantity);
        let granted = wanted;
        if (position) {
            const own = strategyId ? this.getStrategyQuantity(key, strategyId) : position.quantity;
            granted = Math.min(wanted, own - this.exitingQuantity(key, strategyId), position.quantity - this.exitingQuantity(key));
        }
        if (!(granted > 0) || granted === Infinity) return 0;
        claims.set(owner, { strategyId, quantity: granted });
        this.exits.set(key, claims);
        return granted;
    }

    releaseExit(key, owner) {
        const claims = this.exits.get(key);
        claims?.delete(owner);
        if (claims?.size === 0) this.exits.delete(key);
    }

    buildExitOrderParams({ symbol, token, side, exchange, productType, quantity, exitPrice, strategyId = null, ruleId = null, legId = null }) {
        const key = upper(symbol);
        const price = Number(exitPrice || 0);
        const limitPrice = price > 0
            ? marketableLimitPrice(price, side, 0.05, this.getSlippageLimits())
            : 0;
        return {
            variety: 'NORMAL',
            tradingsymbol: key,
            symboltoken: token,
            transactiontype: side,
            exchange,
            ordertype: 'LIMIT',
            automated: true,
            producttype: productType || 'INTRADAY',
            duration: 'DAY',
            quantity: String(quantity),
            price: limitPrice > 0 ? String(limitPrice) : '0',
            squareoff: '0',
            stoploss: '0',
            ...(strategyId ? { strategyId } : {}),
            ...(ruleId ? { ruleId } : {}),
            ...(legId ? { legId } : {})
        };
    }

    /**
     * Closes a position, or the part of it that belongs to one strategy (one leg). Every exit of the
     * app goes through here: stops, universal exit, Exit All and the exits of both algos.
     *
     * owner: names the leg, so that one leg is never sold twice. silent: the strategy books the exit itself.
     * contract: { token, exchange, productType, side, accountId }: the account that sells (default: the main
     * one), and the rest for a position that is not tracked.
     *
     * Resolves once the first order is answered: null when there is nothing (more) to sell or the exit
     * cannot start now, else { quantity, sent, ended }. `sent` is the answer (see MultiAccountManager.executeExit),
     * `ended` resolves to the outcome of the whole exit, after it was booked here.
     */
    async exitPosition({ symbol, strategyId = null, ruleId = null, legId = null, tradeId = null, owner = null, quantity = null, reason, price = 0, timing = null, silent = false, contract = {} }) {
        const accountId = contract.accountId || 'PRIMARY';
        const name = upper(symbol);
        const key = positionKey(name, accountId);
        const exit = { symbol: name, accountId, strategyId, ruleId, legId, tradeId, owner: owner || this.newExitOwner(strategyId), quantity: 0, reason, silent };
        const waiting = this.pendingExits.get(pendingKey(exit));
        if (waiting?.retryAt > Date.now()) return null;
        exit.quantity = this.claimExit(key, { strategyId, owner: exit.owner, quantity });
        if (exit.quantity === 0) return null;

        const conditionMatchedAt = Date.now();
        const conditionMatchedPerf = performance.now();
        const position = this.positions.get(key) || { side: 'BUY', ...contract };
        const side = opposite(position.side);
        const exitPrice = Number(price || position.lastLtp || position.entryPrice || 0);
        // The signal may be from the end of the last candle; the order starts at the price of now.
        const params = this.buildExitOrderParams({ ...position, symbol: name, side, quantity: exit.quantity, exitPrice: position.lastLtp || exitPrice, strategyId, ruleId, legId });
        const pending = waiting || { ...exit, at: conditionMatchedAt };
        const isRepeat = pending.retryAt > 0;
        pending.retryAt = 0;
        this.pendingExits.set(pendingKey(exit), pending);
        void this.save();

        let sent;
        try {
            const room = (this.positions.get(key)?.quantity || 0) - this.exitingQuantity(key);
            const cancelled = this.accountManager.cancelOrdersBeyond({ accountId, primaryRouter: this.brokerRouter, symbol: name, side, room });
            if (cancelled) await cancelled;
            sent = await this.accountManager.executeExit({
                accountId,
                riskService: this,
                primaryRouter: this.brokerRouter,
                marketQuote: exitPrice > 0 ? { ltp: exitPrice } : null,
                strategyId,
                ruleId,
                legId,
                tradeId,
                params
            });
        } catch (error) {
            logError('An exit could not be sent', { symbol: name, error: error?.stack || error?.message });
            sent = { pending: false, outcome: null, error: error?.message };
        }

        if (!sent.pending && !sent.outcome) {
            this.releaseExit(key, exit.owner);
            if (!isRepeat) this.record('EXIT_WAITS', `${name}: the exit cannot start now (${sent.error}); it is repeated`, { symbol: name, reason });
            pending.retryAt = Date.now() + EXIT_START_AGAIN_MS;
            return null;
        }
        const orderEnded = this.timelineTracker?.recordOrder({
            tradeId,
            strategyId: strategyId || 'risk',
            ruleId,
            legKey: legId,
            symbol: name,
            side,
            quantity: exit.quantity,
            reason,
            orderType: params.ordertype,
            triggerPrice: exitPrice,
            triggerSetAt: timing?.triggerSetAt ?? null,
            tickReceivedAt: timing?.tickReceivedAt ?? conditionMatchedAt,
            tickReceivedPerf: timing?.tickReceivedPerf ?? null,
            conditionMatchedAt: timing?.conditionMatchedAt ?? conditionMatchedAt,
            conditionMatchedPerf: timing?.conditionMatchedPerf ?? conditionMatchedPerf
        }, sent);
        const finish = (outcome) => {
            orderEnded?.(outcome);
            this.finishExit(exit, outcome);
            return outcome;
        };
        const failed = (error) => {
            logError('An exit could not be followed', { symbol: name, error: error?.stack || error?.message });
            return { status: 'NOT_FILLED', filledQty: 0, avgPrice: 0, fillAt: Date.now(), reason: 'FAILED' };
        };
        return {
            quantity: exit.quantity,
            sent,
            ended: sent.pending ? sent.settled.catch(failed).then(finish) : Promise.resolve(finish(sent.outcome))
        };
    }

    newExitOwner(strategyId) {
        this.exitNumber += 1;
        return `risk:${strategyId || 'all'}:${Date.now().toString(36)}-${this.exitNumber}`;
    }

    finishExit(exit, outcome) {
        const { strategyId, legId, quantity, reason, silent } = exit;
        const key = keyOf(exit);
        const { filledQty, avgPrice, fillAt, filledAtLtp } = outcome;
        this.releaseExit(key, exit.owner);
        // Market closed: the rest stays open and is sold at the next price of this contract.
        const goesOn = outcome.reason === 'MARKET_CLOSED' || outcome.reason === 'FAILED';
        const pending = this.pendingExits.get(pendingKey(exit));
        if (!goesOn) this.pendingExits.delete(pendingKey(exit));
        else if (pending) pending.retryAt = Date.now() + EXIT_START_AGAIN_MS;
        const part = { strategyId, legId, reason, at: fillAt, silent };
        if (filledQty > 0) this.reducePosition(key, { ...part, quantity: filledQty, price: avgPrice > 0 ? avgPrice : null, filledAtLtp });
        if (filledQty < quantity && outcome.reason === 'NOTHING_LEFT_TO_CLOSE') {
            // Somebody else closed the rest, e.g. in the broker's own app.
            this.reducePosition(key, { ...part, quantity: quantity - filledQty, price: null });
        }
        if (filledQty > 0 && reason === 'SL_HIT' && !this.perLegStrategies.has(strategyId)) this.onSlExit();
        if (filledQty > 0 && reason === 'PROFIT_LOCK_EXIT') this.onProfitableExit({ strategyId, legId });
        void this.save();
    }

    /** Exits that a restart or the end of the trading day interrupted go on at the next price of their contract. */
    repeatPendingExits(symbol) {
        if (this.pendingExits.size === 0) return;
        const name = upper(symbol);
        for (const [id, pending] of this.pendingExits) {
            const key = keyOf(pending);
            if (pending.symbol !== name || this.unconfirmed.has(key) || this.exits.get(key)?.has(pending.owner) || Date.now() < (pending.retryAt || 0)) continue;
            const position = this.positions.get(key);
            if (!position) {
                this.pendingExits.delete(id);
                continue;
            }
            void this.exitPosition({ ...pending, silent: false, price: position.lastLtp, contract: { accountId: pending.accountId } });
        }
    }

    /**
     * Closes every position and cancels every waiting order, also those placed by hand.
     * Resolves when all of it has ended.
     */
    async closeEverything(reason, { onCancelled = () => {} } = {}) {
        const exits = [];
        const closeAll = () => {
            for (const { symbol, accountId, strategyOwners, lastLtp, entryPrice } of this.positions.values()) {
                for (const { strategyId, ruleId, legId } of Object.values(strategyOwners)) {
                    exits.push(this.exitPosition({ symbol, strategyId, ruleId, legId, reason, price: lastLtp || entryPrice, contract: { accountId } }));
                }
            }
        };
        const cancelled = this.accountManager.cancelOpenOrders(reason);
        closeAll();
        onCancelled(await cancelled);
        // An entry that was cancelled may have bought a part before.
        await new Promise((resolve) => setImmediate(resolve));
        closeAll();
        await Promise.all((await Promise.all(exits)).map((exit) => exit?.ended));
    }

    /**
     * Exit All. Answers when everything is closed, else after a few seconds: what is still open then
     * goes on by itself. Resolves to { closed, waiting, cancelled }: contracts, contracts, orders.
     */
    async exitAll(reason = 'MANUAL_RISK_EXIT') {
        const before = Array.from(this.positions.values());
        let cancelled = 0;
        const work = this.closeEverything(reason, { onCancelled: (orders) => { cancelled = orders.length; } })
            .catch((error) => logError('Exit All failed', { error: error?.stack || error?.message }));
        let timer;
        await Promise.race([work, new Promise((resolve) => { timer = setTimeout(resolve, EXIT_ALL_ANSWER_MS); })]);
        clearTimeout(timer);
        const symbols = (positions) => positions.map((position) => position.symbol);
        return { closed: symbols(before.filter((position) => !this.positions.has(keyOf(position)))), waiting: symbols(Array.from(this.positions.values())), cancelled };
    }

    // ---------------------------------------------------------------- day P&L and universal exit

    /**
     * Live day P&L from the broker's position rows, moved to the latest streamed price:
     * row P&L + net qty x (live price - broker price). null when the rows are not there.
     */
    liveDayPnlFromPositions(positionsResponse) {
        const rows = Array.isArray(positionsResponse?.data) ? positionsResponse.data : null;
        if (!rows) return null;
        let total = 0;
        for (const row of rows) {
            let pnl = Number(row?.pnl);
            if (!Number.isFinite(pnl)) continue;
            const net = Number(row?.netqty ?? 0);
            const brokerLtp = Number(row?.ltp);
            const live = Number(this.getLiveLtp?.(String(row?.tradingsymbol || '').toUpperCase()));
            if (net !== 0 && brokerLtp > 0 && live > 0) pnl += net * (live - brokerLtp);
            total += pnl;
        }
        return total;
    }

    /** Angel's position list has no charges, so they are worked out from what was bought and sold. */
    liveCharges(positionsResponse) {
        const rates = this.getChargeRates();
        let total = 0;
        for (const row of positionsResponse.data) {
            for (const [side, qty, price] of [['BUY', row?.buyqty, row?.buyavgprice], ['SELL', row?.sellqty, row?.sellavgprice]]) {
                const quantity = Math.abs(Number(qty || 0));
                if (quantity > 0 && Number(price) > 0) total += calculateOrderCharges({ side, price: Number(price), quantity, rates }).total;
            }
        }
        return round2(total);
    }

    /** Asks for positions and funds in the background. The live broker decides how often Angel is really asked. */
    readLiveAccount() {
        const account = this.liveAccount;
        if (account.reading || Date.now() - account.askedAt < UNIVERSAL_CHECK_MS) return;
        account.reading = true;
        account.askedAt = Date.now();
        void this.brokerRouter.getAccountSummary().then(({ positions, rms }) => {
            // Not answered: what is known stays.
            if (positions) account.positions = positions;
            if (rms) account.rms = rms;
        }).catch(() => {}).finally(() => { account.reading = false; });
    }

    /** Day P&L at the prices of this moment. It keeps its last value while the broker does not answer. */
    refreshDayPnl() {
        if (this.brokerRouter.isPaperMode()) {
            const { grossDayPnl, chargesPaid, netDayPnl } = this.brokerRouter.paperBroker.summary();
            this.dayPnl = { gross: grossDayPnl, charges: chargesPaid, net: netDayPnl };
            return;
        }
        this.readLiveAccount();
        const gross = this.liveDayPnlFromPositions(this.liveAccount.positions);
        if (gross == null) return;
        const charges = this.liveCharges(this.liveAccount.positions);
        this.dayPnl = { gross, charges, net: round2(gross - charges) };
    }

    /**
     * Trading capital for "% of capital" targets. Paper: the balance the user set. Live: the first funds
     * value of the day, so that the target does not move while margin is used. 0 = not known yet.
     */
    getDayCapital() {
        this.resetDayIfNeeded();
        if (this.brokerRouter.isPaperMode()) return this.brokerRouter.paperBroker.summary().startingCoins;
        if (!(this.liveCapital > 0)) {
            this.readLiveAccount();
            const funds = this.liveAccount.rms?.data;
            this.liveCapital = Number(funds?.net) || Number(funds?.availablecash) || 0;
        }
        return Math.max(0, this.liveCapital);
    }

    /** Max loss and max profit of the day, after charges. Reached: close everything and stop for today. */
    checkUniversalExit({ now = false } = {}) {
        if (!now && Date.now() - this.lastUniversalCheck < UNIVERSAL_CHECK_MS) return;
        this.lastUniversalCheck = Date.now();
        this.refreshDayPnl();
        const settings = this.getSettings();
        if (!settings.ue_enabled || !this.dayPnl || UNIVERSAL_REASONS.has(this.haltReason)) return;

        const { net, gross, charges } = this.dayPnl;
        const maxLoss = Number(settings.ue_max_loss || 0);
        const maxProfit = Number(settings.ue_max_profit || 0);
        const profitMode = settings.ue_profit_mode === 'PERCENT' ? 'PERCENT' : 'AMOUNT';
        const effectiveMaxProfit = profitMode === 'PERCENT' ? (this.getDayCapital() * maxProfit) / 100 : maxProfit;
        const lossHit = maxLoss > 0 && net <= -maxLoss;
        const profitHit = effectiveMaxProfit > 0 && net >= effectiveMaxProfit;
        if (!lossHit && !profitHit) return;

        const reason = lossHit ? 'UNIVERSAL_MAX_LOSS' : 'UNIVERSAL_MAX_PROFIT';
        this.record(reason, `Universal exit triggered; net day P&L is ₹${net.toFixed(2)} (gross ₹${gross.toFixed(2)}, charges ₹${charges.toFixed(2)})`, {
            dayPnl: net, grossDayPnl: gross, chargesPaid: charges, netDayPnl: net, maxLoss, maxProfit, profitMode, effectiveMaxProfit
        });
        // Halted first, so that no rule buys again while the positions are being closed.
        this.halt(reason);
        this.record('ALGO_STOPPED', 'Algo stopped for the rest of the day by the universal exit', { reason });
        this.closeEverything('UNIVERSAL_EXIT').catch((error) => logError('Universal exit failed', { error: error?.stack || error?.message }));
    }

    // ---------------------------------------------------------------- size of an entry

    validateAndSizeEntry({ accountId = 'PRIMARY', symboltoken = '', exchange = 'NSE', side = 'BUY', entryPrice = 0, candle = null, lots = 1 } = {}) {
        this.resetDayIfNeeded();
        if (this.halted) {
            return { allowed: false, reason: this.haltReason || 'RISK_LOCKED' };
        }

        const settings = this.getSettings();
        const price = Number(entryPrice || candle?.close || 0);
        if (!Number.isFinite(price) || price <= 0) {
            return { allowed: false, reason: 'INVALID_ENTRY_PRICE' };
        }

        if (settings.csl_enabled && this.consecutiveSlHits >= Number(settings.csl_max_count || 3)) {
            this.halt('CONSECUTIVE_SL_LIMIT');
            return { allowed: false, reason: 'CONSECUTIVE_SL_LIMIT' };
        }

        let lotSize = 1;
        if (this.instrumentService?.getByExchangeToken) {
            const instrument = this.instrumentService.getByExchangeToken(exchange, symboltoken);
            lotSize = Math.max(1, Number(instrument?.lotSize || 1));
        }

        const requestedLots = Math.max(1, Math.floor(Number(lots) || 1));
        const units = requestedLots * lotSize;

        if (Number.isFinite(this.maxValue) && units * price > this.maxValue) {
            return { allowed: false, reason: 'ORDER_VALUE_LIMIT' };
        }
        if (Number.isFinite(this.maxQty) && units > this.maxQty) {
            return { allowed: false, reason: 'ORDER_QTY_LIMIT' };
        }

        const isSell = String(side).toUpperCase() === 'SELL';
        const stopLoss = this.initialStopLoss(isSell ? 'SELL' : 'BUY', price, settings);
        const plTrigger = Number(settings.pl_trigger_amount || 0);
        const target = settings.pl_enabled && plTrigger > 0
            ? (isSell ? price - plTrigger : price + plTrigger)
            : null;

        return { allowed: true, units, stopLoss, target, lotSize, accountId };
    }
}
