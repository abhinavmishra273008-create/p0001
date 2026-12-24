import { logInfo, logWarn } from '../logger.js';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { EventEmitter } from 'node:events';
import { calculateOrderCharges, normalizeChargeRates } from '../../../shared/charges.js';
import { marketableLimitPrice } from '../accounts/signalManager.js';

// Exit retry pacing: a refused exit retries after 2s; an exit with an unknown outcome is
// re-checked against broker positions after their 5s cache has expired.
const FAILED_EXIT_RETRY_MS = 2_000;
const UNCERTAIN_EXIT_RECHECK_MS = 6_000;
// A live entry's fill price normally arrives within a second or two (order stream or 1 s poll);
// past this the interim price is kept so CTC / profit lock are never held back for long.
const PENDING_FILL_MAX_MS = 20_000;

function istDayKey(now = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(now);
    const get = (type) => parts.find((p) => p.type === type)?.value;
    return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Capital from a broker account summary (paper or live), else the account snapshot. */
export function capitalFromSummary(summary, snapshot = null) {
    const value = Number(
        summary?.data?.startingCoins
        ?? summary?.data?.balance
        ?? summary?.data?.availableFunds
        ?? summary?.rms?.data?.net
        ?? summary?.rms?.data?.availablecash
        ?? snapshot?.margin?.netMargin
        ?? snapshot?.margin?.availableCash
        ?? 0
    );
    return Number.isFinite(value) ? value : 0;
}

export class RiskManagementService extends EventEmitter {
    constructor({ brokerRouter, settingsStore, accountService, accountManager = null, orderStore = null, maxQty = 0, maxValue = 0, instrumentService = null, getLiveLtp = null, timelineTracker = null, maxSlippagePct = 1.0, maxSlippagePts = 0 } = {}) {
        super();
        // symbol -> latest streamed price; keeps the universal day P&L live between broker polls.
        this.getLiveLtp = typeof getLiveLtp === 'function' ? getLiveLtp : null;
        this.timelineTracker = timelineTracker || null;
        this.maxSlippagePct = Number.isFinite(Number(maxSlippagePct)) && Number(maxSlippagePct) > 0 ? Number(maxSlippagePct) : 1.0;
        this.maxSlippagePts = Number.isFinite(Number(maxSlippagePts)) && Number(maxSlippagePts) >= 0 ? Number(maxSlippagePts) : 0;
        this.retryingExits = false;
        this.brokerRouter = brokerRouter;
        this.settingsStore = settingsStore;
        this.accountService = accountService;
        this.accountManager = accountManager;
        this.orderStore = orderStore;
        this.maxQty = Number(maxQty) > 0 ? Number(maxQty) : Infinity;
        this.maxValue = Number(maxValue) > 0 ? Number(maxValue) : Infinity;
        this.instrumentService = instrumentService;
        this.positions = new Map();
        this.pendingExits = new Map();
        this.exitingSymbols = new Set();
        this.inFlightByStrategy = new Map(); // symbol -> Set<strategyId>
        this.consecutiveSlHits = 0;
        this.halted = false;
        this.haltReason = null;
        this.dayKey = istDayKey();
        this.lastUniversalCheck = 0;
        this.lastDayPnl = 0;
        this.lastGrossDayPnl = 0;
        this.lastChargesPaid = 0;
        this.chargeRates = normalizeChargeRates();
        this.eventLog = [];

        this.stateFile = path.join(process.cwd(), '.data', 'risk-state.json');
        this.persistTimer = null;
        this.persistQueue = Promise.resolve();
    }

    async init() {
        try {
            const parsed = JSON.parse(await readFile(this.stateFile, 'utf8'));
            if (parsed?.dayKey === this.dayKey) {
                this.halted = Boolean(parsed.halted);
                this.haltReason = parsed.haltReason || null;
                this.consecutiveSlHits = Number(parsed.consecutiveSlHits || 0);
                this.positions = new Map((parsed.positions || []).map((item) => [item.symbol, item]));
                this.pendingExits = new Map((parsed.pendingExits || []).map((item) => [item.symbol, item]));
            }
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                logWarn('Risk state could not be restored; resetting safely', { error: error?.message });
                try {
                    await rename(this.stateFile, `${this.stateFile}.corrupt-${Date.now()}`);
                } catch {
                    // persistNow can replace the unreadable file if rename is unavailable.
                }
            }
            await this.persistNow();
        }
    }

    resetDayIfNeeded(now = new Date()) {
        const key = istDayKey(now);
        if (key !== this.dayKey) {
            this.dayKey = key;
            this.consecutiveSlHits = 0;
            this.halted = false;
            this.haltReason = null;
            this.pendingExits.clear();
            this.record('DAY_RESET', 'New trading day started; risk counters and halt state reset');
        }
    }

    getSettings() {
        const stored = this.settingsStore?.getSettings?.('default', 'default')?.settings;
        return stored?.risk || {};
    }

    setOrderStore(store) {
        this.orderStore = store || null;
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

    buildExitOrderParams({ symbol, token, side, exchange, productType, quantity, exitPrice, strategyId = null, ruleId = null, legId = null }) {
        const key = String(symbol || '').toUpperCase();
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

    canTrade() {
        this.resetDayIfNeeded();
        return !this.halted;
    }

    /**
     * Synchronous backend guard for max daily loss before any new entry.
     * Uses the worst of lastDayPnl and live open P&L so a loss breach blocks immediately
     * without waiting for the 1s async broker poll.
     */
    enforceDailyLossLimitSync() {
        this.resetDayIfNeeded();
        if (this.halted) return { blocked: true, reason: this.haltReason || 'RISK_LOCKED' };
        const settings = this.getSettings();
        const maxLoss = Number(settings.ue_max_loss || 0);
        if (!settings.ue_enabled || !(maxLoss > 0)) return { blocked: false };
        let openPnl = 0;
        for (const pos of this.positions.values()) {
            const live = Number(this.getLiveLtp?.(pos.symbol) || pos.lastLtp || pos.entryPrice || 0);
            if (live > 0) openPnl += this.calculatePnl(pos, live);
        }
        const observedDayPnl = Number.isFinite(this.lastDayPnl) && this.lastDayPnl !== 0
            ? Math.min(this.lastDayPnl, openPnl < 0 ? openPnl : this.lastDayPnl)
            : openPnl;
        if (observedDayPnl <= -maxLoss) {
            this.halted = true;
            this.haltReason = 'UNIVERSAL_MAX_LOSS';
            this.record('UNIVERSAL_MAX_LOSS', `Max daily loss breached synchronously (₹${observedDayPnl.toFixed(2)} <= -₹${maxLoss})`, {
                dayPnl: observedDayPnl, maxLoss
            });
            this.emit('risk:locked', { reason: 'UNIVERSAL_MAX_LOSS' });
            return { blocked: true, reason: 'UNIVERSAL_MAX_LOSS', dayPnl: observedDayPnl };
        }
        return { blocked: false };
    }

    isExiting(symbol) {
        return this.exitingSymbols.has(String(symbol || '').toUpperCase());
    }

    tryAcquireExit(symbol) {
        const key = String(symbol || '').toUpperCase();
        if (!key || this.exitingSymbols.has(key)) return false;
        this.exitingSymbols.add(key);
        return true;
    }

    releaseExit(symbol) {
        this.exitingSymbols.delete(String(symbol || '').toUpperCase());
    }

    acquireStrategyInFlight(symbol, strategyId = 'algo1') {
        const key = String(symbol || '').toUpperCase();
        if (!key || !strategyId) return;
        let set = this.inFlightByStrategy.get(key);
        if (!set) {
            set = new Set();
            this.inFlightByStrategy.set(key, set);
        }
        set.add(String(strategyId));
    }

    releaseStrategyInFlight(symbol, strategyId = 'algo1') {
        const key = String(symbol || '').toUpperCase();
        const set = this.inFlightByStrategy.get(key);
        if (!set) return;
        set.delete(String(strategyId));
        if (set.size === 0) this.inFlightByStrategy.delete(key);
    }

    getStrategyQuantity(symbol, strategyId = 'algo1') {
        const key = String(symbol || '').toUpperCase();
        const pos = this.positions.get(key);
        if (!pos) return 0;
        const owner = pos.strategyOwners?.[strategyId];
        if (owner) return Math.max(0, Number(owner.quantity) || 0);
        if (!pos.strategyOwners || Object.keys(pos.strategyOwners).length === 0) {
            return strategyId === (pos.strategyId || 'algo1') ? Math.max(0, Number(pos.quantity) || 0) : 0;
        }
        return 0;
    }

    /**
     * Checks whether any OTHER strategy already holds a position or has an in-flight order on `symbol`.
     */
    hasOtherStrategyExposure(symbol, strategyId = 'algo1') {
        const key = String(symbol || '').toUpperCase();
        if (!key) return { blocked: false, otherStrategyId: null, reason: null };
        const pos = this.positions.get(key);
        if (pos) {
            const owners = pos.strategyOwners && Object.keys(pos.strategyOwners).length > 0
                ? Object.values(pos.strategyOwners)
                : [{ strategyId: pos.strategyId || 'algo1', quantity: pos.quantity }];
            const other = owners.find((o) => o && o.strategyId && o.strategyId !== strategyId && Number(o.quantity) > 0);
            if (other) {
                return { blocked: true, otherStrategyId: other.strategyId, reason: 'OTHER_STRATEGY_HOLDS_POSITION' };
            }
        }
        const inFlight = this.inFlightByStrategy.get(key);
        if (inFlight) {
            for (const otherId of inFlight) {
                if (otherId !== strategyId) {
                    return { blocked: true, otherStrategyId: otherId, reason: 'OTHER_STRATEGY_ORDER_IN_FLIGHT' };
                }
            }
        }
        return { blocked: false, otherStrategyId: null, reason: null };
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

    syncOpenPositionsWithSettings() {
        const settings = this.getSettings();
        for (const position of this.positions.values()) {
            // Switching CTC or profit lock off forgets its armed state, so switching it back on
            // starts again from the trigger instead of exiting on a stale arm.
            if (!settings.ctc_enabled) position.ctcArmed = false;
            if (!settings.pl_enabled) position.profitLockArmed = false;
            position.stopLoss = position.ctcArmed
                ? this.ctcStopPrice(position, settings)
                : this.initialStopLoss(position.side, position.entryPrice, settings);
        }
        this.schedulePersist();
        this.emit('risk:settings_updated', this.getStatus());
    }

    resetHalt() {
        this.halted = false;
        this.haltReason = null;
        this.consecutiveSlHits = 0;
        this.record('RISK_UNLOCKED', 'Risk halt manually reset; automation and trading resumed');
        this.emit('risk:unlocked', this.getStatus());
        return this.getStatus();
    }

    getStatus() {
        this.resetDayIfNeeded();
        const positions = Array.from(this.positions.values()).map((pos) => ({
            ...pos,
            pnl: Number(this.calculatePnl(pos, pos.lastLtp || pos.entryPrice).toFixed(2))
        }));
        const openPnl = positions.reduce((sum, pos) => sum + (Number(pos.pnl) || 0), 0);
        const snapPnl = Number(this.accountService?.getSnapshot?.()?.dayPnl || 0);
        const dayPnl = Number.isFinite(this.lastDayPnl) && this.lastDayPnl !== 0
            ? this.lastDayPnl
            : (snapPnl !== 0 ? snapPnl : openPnl);
        return {
            ok: true,
            halted: this.halted,
            haltReason: this.haltReason,
            consecutiveSlHits: this.consecutiveSlHits,
            dayKey: this.dayKey,
            dayPnl: Number(dayPnl.toFixed(2)),
            grossDayPnl: Number((this.lastGrossDayPnl || dayPnl).toFixed(2)),
            chargesPaid: Number((this.lastChargesPaid || 0).toFixed(2)),
            netDayPnl: Number(dayPnl.toFixed(2)),
            chargeRates: this.getChargeRates(),
            slippageLimits: this.getSlippageLimits(),
            positions,
            pendingExits: Array.from(this.pendingExits.values()),
            settings: this.getSettings(),
            events: this.eventLog.slice(0, 100)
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
        this.schedulePersist();
        logInfo(`RISK ${type}: ${message}`, extra);
    }

    /** Initial stop for a position: entry ∓ SL points, or null when the SL is off (disabled or 0 points). */
    initialStopLoss(side, entryPrice, settings = this.getSettings()) {
        const slPoints = Number(settings.sl_points || 0);
        if (!settings.sl_enabled || !(slPoints > 0)) return null;
        const stop = side === 'SELL' ? entryPrice + slPoints : entryPrice - slPoints;
        return Number(stop.toFixed(2));
    }

    /**
     * Records a filled order. A same-side order adds to the tracked position (average price);
     * an opposite-side order reduces it, closes it, or flips it to the other side with the
     * excess quantity. A manual SELL that closes a BUY must never be tracked as a new short.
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
        pendingFill = null,
        entryPriceSource = null,
        strategyId = 'algo1',
        ruleId = null,
        legId = null,
        manageOwnStops = false
    }) {
        this.resetDayIfNeeded();
        const key = String(symbol || '').toUpperCase();
        const normalizedSide = String(side).toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
        let qty = Math.abs(Number(quantity) || 0);
        const entry = Number(entryPrice) || 0;
        const ownerKey = String(strategyId || 'algo1');
        if (!key || qty <= 0) return;

        const existing = this.positions.get(key);
        if (existing && existing.side !== normalizedSide) {
            const remaining = Number(existing.quantity) - qty;
            if (remaining > 0) {
                existing.quantity = remaining;
                if (existing.strategyOwners?.[ownerKey]) {
                    const nextOwnerQty = Math.max(0, Number(existing.strategyOwners[ownerKey].quantity || 0) - qty);
                    if (nextOwnerQty > 0) existing.strategyOwners[ownerKey].quantity = nextOwnerQty;
                    else delete existing.strategyOwners[ownerKey];
                }
                this.record('POSITION_REDUCED', `${key} reduced by ${qty}; ${remaining} still open`, { symbol: key, quantity: remaining, strategyId: ownerKey });
                void this.persistNow();
                return;
            }
            this.removePosition(key, 'POSITION_CLOSED', entry > 0 ? entry : null);
            if (remaining === 0) {
                void this.persistNow();
                return;
            }
            qty = -remaining; // the order was larger than the position: the excess opens the other side
        }
        if (entry <= 0) return;

        // A live entry whose fill price is not known yet starts at the interim price (the LTP the
        // signal saw); applyFill() swaps in the broker's average price when the fill arrives.
        const pending = pendingFill?.orderId
            ? { orderId: String(pendingFill.orderId), uniqueOrderId: pendingFill.uniqueOrderId ? String(pendingFill.uniqueOrderId) : null, interimPrice: entry, quantity: qty, strategyId: ownerKey, at: Date.now() }
            : null;
        const source = pending ? 'INTERIM_LTP' : (entryPriceSource || 'ORDER_PRICE');
        const current = this.positions.get(key);
        if (current) {
            const totalQty = current.quantity + qty;
            current.entryPrice = ((current.entryPrice * current.quantity) + (entry * qty)) / totalQty;
            current.quantity = totalQty;
            current.pendingFill = pending;
            current.entryPriceSource = source;
            if (!current.strategyOwners) {
                const prevOwner = current.strategyId || 'algo1';
                current.strategyOwners = {
                    [prevOwner]: {
                        strategyId: prevOwner,
                        ruleId: current.ruleId || null,
                        legId: current.legId || null,
                        quantity: current.quantity - qty,
                        entryPrice: current.entryPrice,
                        manageOwnStops: Boolean(current.manageOwnStops)
                    }
                };
            }
            const prevSame = current.strategyOwners[ownerKey];
            if (prevSame) {
                const ownerTotal = Number(prevSame.quantity || 0) + qty;
                prevSame.entryPrice = ((Number(prevSame.entryPrice || entry) * Number(prevSame.quantity || 0)) + (entry * qty)) / ownerTotal;
                prevSame.quantity = ownerTotal;
                if (ruleId) prevSame.ruleId = ruleId;
                if (legId) prevSame.legId = legId;
                prevSame.manageOwnStops = Boolean(manageOwnStops);
            } else {
                current.strategyOwners[ownerKey] = {
                    strategyId: ownerKey,
                    ruleId: ruleId || null,
                    legId: legId || null,
                    quantity: qty,
                    entryPrice: entry,
                    manageOwnStops: Boolean(manageOwnStops)
                };
            }
        } else {
            this.positions.set(key, {
                symbol: key,
                side: normalizedSide,
                quantity: qty,
                entryPrice: entry,
                exchange,
                token: String(token),
                productType,
                accountId: accountId || 'PRIMARY',
                strategyId: ownerKey,
                ruleId: ruleId || null,
                legId: legId || null,
                manageOwnStops: Boolean(manageOwnStops),
                strategyOwners: {
                    [ownerKey]: {
                        strategyId: ownerKey,
                        ruleId: ruleId || null,
                        legId: legId || null,
                        quantity: qty,
                        entryPrice: entry,
                        manageOwnStops: Boolean(manageOwnStops)
                    }
                },
                registeredAt: Date.now(),
                ctcArmed: false,
                profitLockArmed: false,
                pendingFill: pending,
                entryPriceSource: source
            });
        }

        const position = this.positions.get(key);
        if (!position.ctcArmed && !manageOwnStops) position.stopLoss = this.initialStopLoss(position.side, position.entryPrice);
        this.record('POSITION_TRACKED', `${position.side} ${key} tracked for risk management`, {
            symbol: key, entryPrice: position.entryPrice, quantity: position.quantity, stopLoss: position.stopLoss,
            strategyId: ownerKey, ruleId: ruleId || null, legId: legId || null,
            entryPriceSource: source,
            ...(pending ? { note: `interim price (LTP at order time) until order ${pending.orderId} reports its fill; CTC and profit lock wait for the fill` } : {})
        });
        void this.persistNow();
    }

    /**
     * The broker reported the average fill price of a pending live entry. The interim price is
     * replaced (weighted by that order's quantity when the position was added to), the stop
     * moves with it, and CTC / profit lock may arm from now on. False if no such order is pending.
     */
    applyFill({ symbol, orderId = null, uniqueOrderId = null, avgPrice }) {
        const key = String(symbol || '').toUpperCase();
        const position = this.positions.get(key);
        const pending = position?.pendingFill;
        const fill = Number(avgPrice);
        if (!pending || !(fill > 0)) return false;
        const matches = (orderId != null && String(orderId) === pending.orderId)
            || (uniqueOrderId != null && pending.uniqueOrderId && String(uniqueOrderId) === pending.uniqueOrderId);
        if (!matches) return false;
        const interim = position.entryPrice;
        const orderQty = Math.min(Number(pending.quantity) || position.quantity, position.quantity);
        position.entryPrice = orderQty >= position.quantity
            ? fill
            : Number((((position.entryPrice * position.quantity) - (pending.interimPrice * orderQty) + (fill * orderQty)) / position.quantity).toFixed(4));
        const pendingStrategyId = pending.strategyId || position.strategyId || 'algo1';
        if (position.strategyOwners?.[pendingStrategyId]) {
            position.strategyOwners[pendingStrategyId].entryPrice = fill;
        }
        position.pendingFill = null;
        position.entryPriceSource = 'BROKER_FILL';
        if (!position.ctcArmed && !position.manageOwnStops) position.stopLoss = this.initialStopLoss(position.side, position.entryPrice);
        this.record('ENTRY_FILL_CONFIRMED', `${key} filled at ${fill} (interim ${interim}); stop ${position.stopLoss ?? 'off'}`, {
            symbol: key, orderId: pending.orderId, interimPrice: interim, fillPrice: fill,
            entryPrice: position.entryPrice, stopLoss: position.stopLoss, strategyId: pendingStrategyId, waitedMs: Date.now() - Number(pending.at || Date.now())
        });
        this.emit('risk:fill_confirmed', {
            symbol: key,
            orderId: pending.orderId,
            uniqueOrderId: pending.uniqueOrderId,
            avgPrice: fill,
            strategyId: pendingStrategyId
        });
        void this.persistNow();
        return true;
    }

    /**
     * Adjusts a tracked pending position when the broker reports a partial fill (either
     * still open or partially filled before cancel/reject).
     */
    applyPartialFill({ symbol, orderId = null, uniqueOrderId = null, filledQty = 0, expectedQty = 0, avgPrice = 0, orderStatus = 'open', isFinal = false }) {
        const key = String(symbol || '').toUpperCase();
        const position = this.positions.get(key);
        const pending = position?.pendingFill;
        const filled = Math.max(0, Math.floor(Number(filledQty) || 0));
        if (!position || !pending || filled <= 0) return false;
        const matches = (orderId != null && String(orderId) === pending.orderId)
            || (uniqueOrderId != null && pending.uniqueOrderId && String(uniqueOrderId) === pending.uniqueOrderId);
        if (!matches) return false;

        const pendingStrategyId = pending.strategyId || position.strategyId || 'algo1';
        const prevOrderQty = Number(pending.quantity || position.quantity);
        if (isFinal && filled < prevOrderQty) {
            const delta = prevOrderQty - filled;
            position.quantity = Math.max(filled, position.quantity - delta);
            pending.quantity = filled;
            if (position.strategyOwners?.[pendingStrategyId]) {
                position.strategyOwners[pendingStrategyId].quantity = Math.max(
                    filled,
                    Number(position.strategyOwners[pendingStrategyId].quantity || filled) - delta
                );
            }
        }
        if (Number(avgPrice) > 0) {
            position.entryPrice = Number(avgPrice);
            if (position.strategyOwners?.[pendingStrategyId]) {
                position.strategyOwners[pendingStrategyId].entryPrice = Number(avgPrice);
            }
            if (!position.ctcArmed && !position.manageOwnStops) {
                position.stopLoss = this.initialStopLoss(position.side, position.entryPrice);
            }
        }
        position.partialFill = { filledQty: filled, expectedQty: expectedQty || prevOrderQty, orderStatus, isFinal };
        this.record('PARTIAL_FILL', `${key} partially filled (${filled}/${expectedQty || prevOrderQty}) status=${orderStatus}`, {
            symbol: key, orderId: pending.orderId, filledQty: filled, expectedQty: expectedQty || prevOrderQty, avgPrice: Number(avgPrice) || null, orderStatus, isFinal, strategyId: pendingStrategyId
        });
        this.emit('risk:partial_fill', {
            symbol: key,
            orderId: pending.orderId,
            uniqueOrderId: pending.uniqueOrderId,
            filledQty: filled,
            expectedQty: expectedQty || prevOrderQty,
            avgPrice: Number(avgPrice) > 0 ? Number(avgPrice) : null,
            orderStatus,
            isFinal,
            strategyId: pendingStrategyId
        });
        void this.persistNow();
        return true;
    }

    /**
     * Immediately removes a phantom pending entry when the broker rejects or cancels the
     * order with 0 filled shares (prevents phantom stops / phantom SELL orders).
     */
    cancelPendingEntry({ symbol, orderId = null, uniqueOrderId = null, reason = 'ORDER_REJECTED', text = '' }) {
        const key = String(symbol || '').toUpperCase();
        const position = this.positions.get(key);
        const pending = position?.pendingFill;
        if (!position || !pending) return false;
        const matches = (orderId != null && String(orderId) === pending.orderId)
            || (uniqueOrderId != null && pending.uniqueOrderId && String(uniqueOrderId) === pending.uniqueOrderId);
        if (!matches) return false;

        const pendingStrategyId = pending.strategyId || position.strategyId || 'algo1';
        const unfilledQty = Number(pending.quantity || position.quantity);
        const remainingQty = Math.max(0, Number(position.quantity || 0) - unfilledQty);
        if (remainingQty <= 0) {
            this.positions.delete(key);
            this.pendingExits.delete(key);
        } else {
            position.quantity = remainingQty;
            position.pendingFill = null;
            if (position.strategyOwners?.[pendingStrategyId]) {
                const nextOwnerQty = Math.max(0, Number(position.strategyOwners[pendingStrategyId].quantity || 0) - unfilledQty);
                if (nextOwnerQty > 0) position.strategyOwners[pendingStrategyId].quantity = nextOwnerQty;
                else delete position.strategyOwners[pendingStrategyId];
            }
        }
        this.record('ENTRY_ORDER_FAILED', `${key} pending entry removed immediately (${reason}${text ? `: ${text}` : ''})`, {
            symbol: key, orderId: pending.orderId, reason, text, strategyId: pendingStrategyId
        });
        this.emit('risk:order_failed', {
            symbol: key,
            orderId: pending.orderId,
            uniqueOrderId: pending.uniqueOrderId,
            reason,
            text,
            strategyId: pendingStrategyId,
            at: Date.now()
        });
        void this.persistNow();
        return true;
    }

    /** No fill price will come (gave up polling, rejected or cancelled): keep the interim price, unblock CTC / profit lock. */
    abandonPendingFill({ symbol, orderId = null, reason = 'FILL_NOT_CONFIRMED' }) {
        const key = String(symbol || '').toUpperCase();
        const position = this.positions.get(key);
        const pending = position?.pendingFill;
        if (!pending || (orderId != null && String(orderId) !== pending.orderId)) return false;
        position.pendingFill = null;
        position.entryPriceSource = 'INTERIM_LTP_UNCONFIRMED';
        logWarn(`RISK ${key}: ${reason}; entry price stays at the interim ${position.entryPrice}`, { symbol: key, orderId: pending.orderId });
        this.record('ENTRY_FILL_UNCONFIRMED', `${key} ${reason}; using interim entry ${position.entryPrice}`, { symbol: key, orderId: pending.orderId, reason });
        const payload = {
            symbol: key,
            orderId: pending.orderId,
            reason,
            interimPrice: position.entryPrice,
            strategyId: pending.strategyId || position.strategyId || 'algo1',
            at: Date.now()
        };
        this.emit('risk:order_timeout', payload);
        this.emit('risk:fill_abandoned', payload);
        return true;
    }

    /**
     * True when an order only reduces or closes a tracked position (never opens or adds
     * exposure). Such orders stay allowed while trading is halted, so a trader can always exit.
     */
    isReducingOrder(symbol, side, quantity) {
        const position = this.positions.get(String(symbol || '').toUpperCase());
        if (!position) return false;
        const orderSide = String(side || '').toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
        const qty = Math.abs(Number(quantity) || 0);
        return position.side !== orderSide && qty > 0 && qty <= Number(position.quantity || 0);
    }

    removeStrategyPosition(symbol, strategyId = 'algo1', quantity = null, reason = 'ALGO_EXIT', exitPrice = null) {
        const key = String(symbol || '').toUpperCase();
        const position = this.positions.get(key);
        if (!position) return;
        const ownerKey = String(strategyId || 'algo1');
        const owners = position.strategyOwners;
        if (!owners || Object.keys(owners).length <= 1) {
            if (!owners || owners[ownerKey] || (position.strategyId || 'algo1') === ownerKey) {
                this.removePosition(key, reason, exitPrice);
            }
            return;
        }
        const owner = owners[ownerKey];
        if (!owner) return;
        const removeQty = quantity != null ? Math.min(Number(quantity) || 0, Number(owner.quantity) || 0) : Number(owner.quantity) || 0;
        if (removeQty <= 0) return;
        const refPrice = Number(exitPrice || position.lastLtp || 0);
        if (reason !== 'SL_HIT' && refPrice > 0) {
            const ownerPnl = position.side === 'BUY'
                ? (refPrice - Number(owner.entryPrice || position.entryPrice)) * removeQty
                : (Number(owner.entryPrice || position.entryPrice) - refPrice) * removeQty;
            if (ownerPnl > 0) this.onProfitableExit();
        }
        owner.quantity = Math.max(0, Number(owner.quantity || 0) - removeQty);
        if (owner.quantity <= 0) delete owners[ownerKey];
        const remainingTotal = Object.values(owners).reduce((sum, o) => sum + Math.max(0, Number(o?.quantity || 0)), 0);
        if (remainingTotal <= 0) {
            this.removePosition(key, reason, exitPrice);
            return;
        }
        position.quantity = remainingTotal;
        const remainingOwners = Object.values(owners);
        if (remainingOwners.length === 1) {
            position.strategyId = remainingOwners[0].strategyId;
            position.ruleId = remainingOwners[0].ruleId || null;
            position.legId = remainingOwners[0].legId || null;
            position.manageOwnStops = Boolean(remainingOwners[0].manageOwnStops);
        }
        this.record(reason, `${key} strategy ${ownerKey} closed (${removeQty}); ${remainingTotal} still held by other strategy`, {
            symbol: key, strategyId: ownerKey, closedQty: removeQty, remainingQty: remainingTotal
        });
        void this.persistNow();
    }

    removePosition(symbol, reason, exitPrice = null) {
        const key = String(symbol).toUpperCase();
        const position = this.positions.get(key);
        if (position) {
            const refPrice = Number(exitPrice || position.lastLtp || 0);
            if (reason !== 'SL_HIT' && refPrice > 0 && this.calculatePnl(position, refPrice) > 0) {
                this.onProfitableExit();
            }
            this.positions.delete(key);
            this.pendingExits.delete(key);
            this.record(reason, `${key} position closed`, { symbol: key, side: position.side });
            this.emit('risk:position_closed', {
                symbol: key,
                side: position.side,
                quantity: position.quantity,
                reason,
                exitPrice: Number(exitPrice) > 0 ? Number(exitPrice) : null,
                closedAt: Date.now()
            });
        }
    }

    calculatePnl(position, ltp) {
        if (!position) return 0;
        const quantity = Number(position.quantity) || 0;
        return position.side === 'BUY'
            ? (Number(ltp) - position.entryPrice) * quantity
            : (position.entryPrice - Number(ltp)) * quantity;
    }

    async placeExit(position, reason, ltp, timing = null) {
        if (!position) return false;
        const targetRouter = (position.accountId && position.accountId !== 'PRIMARY' && this.accountManager?.getAccount?.(position.accountId)?.brokerRouter)
            || this.brokerRouter;
        if (!targetRouter) return false;

        const key = String(position.symbol || '').toUpperCase();
        if (!this.tryAcquireExit(key)) return false;

        const conditionMatchedAt = Date.now();
        const conditionMatchedPerf = performance.now();
        const side = position.side === 'BUY' ? 'SELL' : 'BUY';
        const exitPrice = Number(ltp || position.lastLtp || position.entryPrice || 0);
        const orderParams = this.buildExitOrderParams({
            symbol: key,
            token: position.token,
            side,
            exchange: position.exchange,
            productType: position.productType,
            quantity: position.quantity,
            exitPrice,
            strategyId: position.strategyId || null,
            ruleId: position.ruleId || null,
            legId: position.legId || null
        });
        let intent = null;
        if (this.orderStore) {
            const intentId = crypto.randomUUID();
            const idempotencyKey = `risk-exit:${position.accountId || 'PRIMARY'}:${key}:${side}:${position.quantity}:${reason}:${Math.floor(Date.now() / 2000)}`;
            intent = await this.orderStore.createIntent({
                intentId,
                accountId: position.accountId || 'PRIMARY',
                idempotencyKey,
                params: orderParams
            });
            if (intent.intentId !== intentId && ['SUBMITTED', 'COMPLETE', 'OPEN', 'UNKNOWN'].includes(intent.status)) {
                logWarn(`RISK EXIT_DUPLICATE_BLOCKED: ${key} exit skipped (intent ${intent.status})`, { reason, intentId: intent.intentId });
                this.releaseExit(key);
                return false;
            }
        }
        try {
            const orderSentAt = Date.now();
            const orderSentPerf = performance.now();
            const result = await targetRouter.placeOrder(orderParams, {
                isExit: true,
                marketQuote: exitPrice > 0 ? { ltp: exitPrice } : null
            });
            const brokerAcceptedAt = Date.now();
            const brokerAcceptedPerf = performance.now();
            const success = result && (result.status === true || result.status === 'success' || result.data?.orderid);
            if (!success) {
                if (this.orderStore && intent) await this.orderStore.markRejected(intent.intentId, result);
                // The broker refused the order: nothing was placed, so a retry is safe.
                this.pendingExits.set(key, { ...position, reason, ltp, at: Date.now(), uncertain: false });
                logWarn(`RISK EXIT_RETRY: ${key} exit failed`, { reason, ltp, detail: result?.message });
                this.timelineTracker?.record?.({
                    strategyId: position.strategyId || 'risk',
                    ruleId: position.ruleId || null,
                    legKey: position.legId || null,
                    symbol: key,
                    side,
                    quantity: position.quantity,
                    reason,
                    orderType: orderParams.ordertype,
                    status: 'REJECTED',
                    error: result?.message || 'Broker rejected risk exit',
                    triggerSetAt: timing?.triggerSetAt ?? null,
                    tickReceivedAt: timing?.tickReceivedAt ?? conditionMatchedAt,
                    tickReceivedPerf: timing?.tickReceivedPerf ?? null,
                    conditionMatchedAt,
                    conditionMatchedPerf,
                    orderSentAt,
                    orderSentPerf,
                    brokerAcceptedAt,
                    brokerAcceptedPerf,
                    triggerPrice: exitPrice,
                    orderPrice: Number(orderParams.price) || null
                });
                return false;
            }
            if (this.orderStore && intent) await this.orderStore.markSubmitted(intent.intentId, result?.data?.orderid || null, result);
            const rawFill = Number(result?.data?.fillPrice || 0);
            const restingLimit = Boolean(result?.data?.pending) && !(rawFill > 0);
            const filledPrice = rawFill > 0 ? rawFill : (restingLimit ? Number(orderParams.price) || exitPrice : exitPrice);
            this.timelineTracker?.record?.({
                orderId: result?.data?.orderid || null,
                strategyId: position.strategyId || 'risk',
                ruleId: position.ruleId || null,
                legKey: position.legId || null,
                symbol: key,
                side,
                quantity: position.quantity,
                reason,
                orderType: orderParams.ordertype,
                status: restingLimit ? 'RESTING_LIMIT' : 'SUBMITTED',
                triggerSetAt: timing?.triggerSetAt ?? null,
                tickReceivedAt: timing?.tickReceivedAt ?? conditionMatchedAt,
                tickReceivedPerf: timing?.tickReceivedPerf ?? null,
                conditionMatchedAt,
                conditionMatchedPerf,
                orderSentAt,
                orderSentPerf,
                brokerAcceptedAt,
                brokerAcceptedPerf,
                fillAt: rawFill > 0 ? brokerAcceptedAt : null,
                fillPerf: rawFill > 0 ? brokerAcceptedPerf : null,
                triggerPrice: exitPrice,
                orderPrice: Number(orderParams.price) || null,
                fillPrice: rawFill > 0 ? rawFill : null
            });
            this.completeExit(position, reason, filledPrice);
            return true;
        } catch (error) {
            // Timeout / network error: reconcile orderbook first; if still unknown, check broker positions before retrying.
            if (this.orderStore && intent) {
                const rec = await this.orderStore.markUnknownAndReconcile(
                    intent.intentId,
                    () => targetRouter.getOrderBook ? targetRouter.getOrderBook() : Promise.resolve({ data: [] })
                ).catch(() => null);
                if (rec && ['SUBMITTED', 'COMPLETE'].includes(rec.status)) {
                    this.completeExit(position, reason, Number(rec.averagePrice || 0) || exitPrice);
                    return true;
                }
            }
            this.pendingExits.set(key, { ...position, reason, ltp, at: Date.now(), uncertain: true });
            logWarn(`RISK EXIT_RETRY: ${key} exit threw`, { reason, ltp, error: error?.message });
            return false;
        } finally {
            this.releaseExit(key);
        }
    }

    completeExit(position, reason, exitPrice) {
        const key = String(position.symbol || '').toUpperCase();
        this.removePosition(key, reason, exitPrice);
        this.emit('risk:force_exit', {
            symboltoken: position.token,
            symbol: key,
            accountId: position.accountId || 'PRIMARY',
            reason,
            exitPrice: Number(exitPrice) > 0 ? Number(exitPrice) : null,
            closedAt: Date.now()
        });
        if (reason === 'SL_HIT') this.onSlExit();
        if (reason === 'PROFIT_LOCK_EXIT') this.onProfitableExit();
    }

    /** true / false = broker still holds / no longer holds the position; null = could not tell. */
    async brokerHoldsPosition(position) {
        const router = (position.accountId && position.accountId !== 'PRIMARY' && this.accountManager?.getAccount?.(position.accountId)?.brokerRouter)
            || this.brokerRouter;
        try {
            const res = await router?.getPositions?.();
            const rows = Array.isArray(res?.data) ? res.data : null;
            if (!rows) return null;
            const key = String(position.symbol || '').toUpperCase();
            const row = rows.find((r) => String(r?.tradingsymbol || r?.symbol || '').toUpperCase() === key);
            const net = Number(row?.netqty ?? row?.quantity ?? 0);
            return position.side === 'SELL' ? net < 0 : net > 0;
        } catch {
            return null;
        }
    }

    onSlExit() {
        this.consecutiveSlHits += 1;
        this.record('CONSECUTIVE_SL', `Consecutive SL count = ${this.consecutiveSlHits}`);
        const settings = this.getSettings();
        if (settings.csl_enabled && this.consecutiveSlHits >= Number(settings.csl_max_count || 3)) {
            this.halted = true;
            this.haltReason = 'CONSECUTIVE_SL_LIMIT';
            this.record('ALGO_STOPPED', 'Algo stopped for the rest of the day: consecutive SL limit reached', {
                consecutiveSlHits: this.consecutiveSlHits
            });
            this.emit('risk:locked', { reason: 'CONSECUTIVE_SL_LIMIT' });
        }
    }

    onProfitableExit() {
        this.consecutiveSlHits = 0;
    }

    async processTick(symbol, ltp, timing = null) {
        this.resetDayIfNeeded();
        // The universal (day P&L) check needs a broker API call. Run it alongside the
        // per-position stops so a slow broker response never delays an SL / CTC /
        // profit-lock exit: those fire on the very tick that hits them.
        const universal = this.halted ? null : this.startUniversalCheck();
        await this.checkPositionStops(symbol, ltp, timing);
        if (universal) await universal;
        await this.retryPendingExits();
    }

    startUniversalCheck() {
        if (!this.universalCheckInFlight) {
            this.universalCheckInFlight = this.checkUniversalExit()
                .catch((error) => logWarn('RISK universal check failed', { error: error?.message }))
                .finally(() => { this.universalCheckInFlight = null; });
        }
        return this.universalCheckInFlight;
    }

    async checkPositionStops(symbol, ltp, timing = null) {
        const key = String(symbol).toUpperCase();
        const position = this.positions.get(key);
        // A halt blocks new entries; positions still open keep their SL / CTC / profit lock.
        if (!position) return;

        const price = Number(ltp);
        if (!Number.isFinite(price) || price <= 0) return;
        position.lastLtp = price;

        // If every owner on this symbol manages its own per-strategy stops (e.g. haHold),
        // let that strategy's state machine handle SL/phase exits. Global universal exit / Exit-All
        // still close every position regardless of owner.
        const owners = position.strategyOwners ? Object.values(position.strategyOwners).filter((o) => Number(o?.quantity) > 0) : [];
        if (owners.length > 0 && owners.every((o) => o.manageOwnStops === true)) {
            return;
        }
        // When both algo1 and a self-managed strategy (haHold) share this symbol,
        // global SL/CTC/PL exits only algo1's quantity, never the other strategy's.
        const managedOwners = owners.filter((o) => !o.manageOwnStops);
        const selfManagedOwners = owners.filter((o) => o.manageOwnStops);
        const exitTarget = (selfManagedOwners.length > 0 && managedOwners.length > 0)
            ? {
                ...position,
                quantity: managedOwners.reduce((sum, o) => sum + Number(o.quantity || 0), 0),
                entryPrice: managedOwners[0].entryPrice || position.entryPrice,
                _partialStrategyId: managedOwners[0].strategyId
            }
            : position;
        const placeScopedExit = async (reason) => {
            if (exitTarget._partialStrategyId) {
                const ok = await this.placeStrategyPartialExit(exitTarget, exitTarget._partialStrategyId, reason, price, timing);
                return ok;
            }
            return this.placeExit(position, reason, price, timing);
        };
        const settings = this.getSettings();

        // SL fires before CTC/profit lock (supports dynamic SL updates on already-open positions).
        // Once cost-to-cost is active the CTC stop replaces the SL, so that exit is reported
        // as CTC and does not count towards the consecutive-SL limit.
        if (settings.sl_enabled && Number(settings.sl_points || 0) > 0 && !(settings.ctc_enabled && position.ctcArmed)) {
            const effectiveSl = position.stopLoss != null
                ? position.stopLoss
                : (position.side === 'BUY'
                    ? exitTarget.entryPrice - Number(settings.sl_points)
                    : exitTarget.entryPrice + Number(settings.sl_points));
            position.stopLoss = effectiveSl;
            const slHit = position.side === 'BUY'
                ? price <= effectiveSl
                : price >= effectiveSl;
            if (slHit) {
                this.record('SL_HIT', `${key} stop loss hit`, { symbol: key, price, stopLoss: effectiveSl });
                await placeScopedExit('SL_HIT');
                return;
            }
        }

        // Cost-to-cost: once price has moved `ctc_trigger_points` in favour, the stop moves
        // to entry ± `ctc_lock_points` (0 = exact cost). Never arm and exit on the same tick.
        // A trigger of 0 switches CTC off.
        // Arming CTC / profit lock is measured from the entry price, so a live entry waits for
        // its real fill price (the SL above keeps protecting on the interim price meanwhile).
        // A fill that never reports within PENDING_FILL_MAX_MS keeps the interim price.
        if (position.pendingFill && Date.now() - Number(position.pendingFill.at || 0) > PENDING_FILL_MAX_MS) {
            this.abandonPendingFill({ symbol: key, reason: 'FILL_NOT_CONFIRMED_IN_TIME' });
        }
        if (position.pendingFill) return;

        const ctcTrigger = Number(settings.ctc_trigger_points || 0);
        if (settings.ctc_enabled && (ctcTrigger > 0 || position.ctcArmed)) {
            const trigger = ctcTrigger;
            const inProfitAtTrigger = position.side === 'BUY'
                ? price >= exitTarget.entryPrice + trigger
                : price <= exitTarget.entryPrice - trigger;
            if (!position.ctcArmed && inProfitAtTrigger) {
                position.ctcArmed = true;
                position.stopLoss = this.ctcStopPrice(exitTarget, settings);
                this.record('CTC_ACTIVE', `${key} cost-to-cost active; stop moved to ${position.stopLoss}`, {
                    symbol: key, entryPrice: exitTarget.entryPrice, price, stopLoss: position.stopLoss
                });
            } else if (position.ctcArmed) {
                const ctcStop = this.ctcStopPrice(exitTarget, settings);
                position.stopLoss = ctcStop;
                const backToStop = position.side === 'BUY'
                    ? price <= ctcStop
                    : price >= ctcStop;
                if (backToStop) {
                    await placeScopedExit('CTC_COST_EXIT');
                    return;
                }
            }
        }

        // Profit lock: trigger arm, then exit only after a later tick falls to lock amount.
        // A trigger of 0 switches it off.
        const plTrigger = Number(settings.pl_trigger_amount || 0);
        if (settings.pl_enabled && (plTrigger > 0 || position.profitLockArmed)) {
            const pnl = this.calculatePnl(exitTarget, price);
            // Arms on one tick; any later tick at or below the lock amount exits at once.
            if (!position.profitLockArmed && pnl >= plTrigger) {
                position.profitLockArmed = true;
                this.record('LOCK_ARMED', `${key} profit lock armed`, { symbol: key, pnl, price });
            } else if (position.profitLockArmed && pnl <= Number(settings.pl_lock_amount || 0)) {
                await placeScopedExit('PROFIT_LOCK_EXIT');
            }
        }
    }

    async placeStrategyPartialExit(exitTarget, strategyId, reason, ltp, timing = null) {
        const targetRouter = (exitTarget.accountId && exitTarget.accountId !== 'PRIMARY' && this.accountManager?.getAccount?.(exitTarget.accountId)?.brokerRouter)
            || this.brokerRouter;
        if (!targetRouter) return false;
        const key = String(exitTarget.symbol || '').toUpperCase();
        if (!this.tryAcquireExit(key)) return false;
        const conditionMatchedAt = Date.now();
        const conditionMatchedPerf = performance.now();
        const side = exitTarget.side === 'BUY' ? 'SELL' : 'BUY';
        const exitPrice = Number(ltp || exitTarget.lastLtp || exitTarget.entryPrice || 0);
        const orderParams = this.buildExitOrderParams({
            symbol: key,
            token: exitTarget.token,
            side,
            exchange: exitTarget.exchange,
            productType: exitTarget.productType,
            quantity: exitTarget.quantity,
            exitPrice,
            strategyId,
            ruleId: exitTarget.ruleId || null,
            legId: exitTarget.legId || null
        });
        let intent = null;
        if (this.orderStore) {
            const intentId = crypto.randomUUID();
            const idempotencyKey = `risk-partial-exit:${exitTarget.accountId || 'PRIMARY'}:${strategyId}:${key}:${side}:${exitTarget.quantity}:${reason}:${Math.floor(Date.now() / 2000)}`;
            intent = await this.orderStore.createIntent({
                intentId,
                accountId: exitTarget.accountId || 'PRIMARY',
                idempotencyKey,
                params: orderParams
            });
            if (intent.intentId !== intentId && ['SUBMITTED', 'COMPLETE', 'OPEN', 'UNKNOWN'].includes(intent.status)) {
                logWarn(`RISK PARTIAL_EXIT_DUPLICATE_BLOCKED: ${key} (${strategyId}) skipped (intent ${intent.status})`, { reason, intentId: intent.intentId });
                this.releaseExit(key);
                return false;
            }
        }
        try {
            const orderSentAt = Date.now();
            const orderSentPerf = performance.now();
            const result = await targetRouter.placeOrder(orderParams, {
                isExit: true,
                marketQuote: exitPrice > 0 ? { ltp: exitPrice } : null
            });
            const brokerAcceptedAt = Date.now();
            const brokerAcceptedPerf = performance.now();
            const success = result && (result.status === true || result.status === 'success' || result.data?.orderid);
            if (!success) {
                if (this.orderStore && intent) await this.orderStore.markRejected(intent.intentId, result);
                this.pendingExits.set(key, { ...exitTarget, partial: true, strategyId, reason, ltp, at: Date.now(), uncertain: false });
                logWarn(`RISK PARTIAL_EXIT_RETRY: ${key} (${strategyId}) exit failed`, { reason, ltp, detail: result?.message });
                return false;
            }
            if (this.orderStore && intent) await this.orderStore.markSubmitted(intent.intentId, result?.data?.orderid || null, result);
            const rawFill = Number(result?.data?.fillPrice || 0);
            const filledPrice = rawFill > 0 ? rawFill : (Number(orderParams.price) || exitPrice);
            this.timelineTracker?.record?.({
                orderId: result?.data?.orderid || null,
                strategyId,
                ruleId: exitTarget.ruleId || null,
                legKey: exitTarget.legId || null,
                symbol: key,
                side,
                quantity: exitTarget.quantity,
                reason,
                orderType: orderParams.ordertype,
                status: rawFill > 0 ? 'SUBMITTED' : 'RESTING_LIMIT',
                triggerSetAt: timing?.triggerSetAt ?? null,
                tickReceivedAt: timing?.tickReceivedAt ?? conditionMatchedAt,
                tickReceivedPerf: timing?.tickReceivedPerf ?? null,
                conditionMatchedAt,
                conditionMatchedPerf,
                orderSentAt,
                orderSentPerf,
                brokerAcceptedAt,
                brokerAcceptedPerf,
                fillAt: rawFill > 0 ? brokerAcceptedAt : null,
                fillPerf: rawFill > 0 ? brokerAcceptedPerf : null,
                triggerPrice: exitPrice,
                orderPrice: Number(orderParams.price) || null,
                fillPrice: rawFill > 0 ? rawFill : null
            });
            this.pendingExits.delete(key);
            this.removeStrategyPosition(key, strategyId, exitTarget.quantity, reason, filledPrice);
            this.emit('risk:force_exit', {
                symboltoken: exitTarget.token,
                symbol: key,
                accountId: exitTarget.accountId || 'PRIMARY',
                strategyId,
                reason,
                exitPrice: filledPrice,
                closedAt: Date.now()
            });
            if (reason === 'SL_HIT') this.onSlExit();
            if (reason === 'PROFIT_LOCK_EXIT') this.onProfitableExit();
            return true;
        } catch (error) {
            if (this.orderStore && intent) {
                const rec = await this.orderStore.markUnknownAndReconcile(
                    intent.intentId,
                    () => targetRouter.getOrderBook ? targetRouter.getOrderBook() : Promise.resolve({ data: [] })
                ).catch(() => null);
                if (rec && ['SUBMITTED', 'COMPLETE'].includes(rec.status)) {
                    const filledPrice = Number(rec.averagePrice || 0) || exitPrice;
                    this.pendingExits.delete(key);
                    this.removeStrategyPosition(key, strategyId, exitTarget.quantity, reason, filledPrice);
                    this.emit('risk:force_exit', {
                        symboltoken: exitTarget.token,
                        symbol: key,
                        accountId: exitTarget.accountId || 'PRIMARY',
                        strategyId,
                        reason,
                        exitPrice: filledPrice,
                        closedAt: Date.now()
                    });
                    return true;
                }
            }
            this.pendingExits.set(key, { ...exitTarget, partial: true, strategyId, reason, ltp, at: Date.now(), uncertain: true });
            logWarn(`RISK PARTIAL_EXIT_RETRY: ${key} (${strategyId}) exit threw`, { reason, ltp, error: error?.message });
            return false;
        } finally {
            this.releaseExit(key);
        }
    }

    async retryPendingExits(now = Date.now()) {
        if (this.retryingExits || this.pendingExits.size === 0) return;
        this.retryingExits = true;
        try {
            for (const pending of Array.from(this.pendingExits.values())) {
                // Refused orders retry after 2s; uncertain ones wait for fresh broker positions (5s cache).
                const waitMs = pending.uncertain ? UNCERTAIN_EXIT_RECHECK_MS : FAILED_EXIT_RETRY_MS;
                if (now - Number(pending.at || 0) < waitMs) continue;
                const position = this.positions.get(pending.symbol) || pending;
                if (pending.uncertain) {
                    const holds = await this.brokerHoldsPosition(position);
                    if (holds === false) {
                        this.record('EXIT_CONFIRMED', `${pending.symbol} exit went through at the broker`, { symbol: pending.symbol });
                        this.completeExit(position, pending.reason, pending.ltp);
                        continue;
                    }
                    if (holds === null) {
                        pending.at = now; // could not check: try again later, never blind-retry
                        continue;
                    }
                }
                if (pending.partial && pending.strategyId) {
                    await this.placeStrategyPartialExit(pending, pending.strategyId, pending.reason, position.lastLtp || pending.ltp);
                } else {
                    await this.placeExit(position, pending.reason, position.lastLtp || pending.ltp);
                }
            }
        } finally {
            this.retryingExits = false;
        }
    }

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

    async checkUniversalExit() {
        const now = Date.now();
        if (now - this.lastUniversalCheck < 1000) return;
        this.lastUniversalCheck = now;
        const settings = this.getSettings();
        if (!settings.ue_enabled) return;

        let grossDayPnl = 0;
        let chargesPaid = 0;
        let netDayPnl = 0;
        let capital = 0;
        const snapshot = this.accountService?.getSnapshot?.();
        const rates = this.getChargeRates();
        try {
            const summary = await this.brokerRouter?.getAccountSummary?.();
            // Paper already reports grossDayPnl, chargesPaid, and netDayPnl; live returns position rows.
            if (summary?.data?.netDayPnl != null) {
                grossDayPnl = Number(summary.data.grossDayPnl ?? summary.data.dayPnl ?? 0);
                chargesPaid = Number(summary.data.chargesPaid ?? 0);
                netDayPnl = Number(summary.data.netDayPnl);
            } else {
                const livePnl = summary?.data?.dayPnl == null ? this.liveDayPnlFromPositions(summary?.positions) : null;
                grossDayPnl = Number(summary?.data?.dayPnl ?? livePnl ?? summary?.dayPnl ?? 0);
                if (!Number.isFinite(grossDayPnl) || (grossDayPnl === 0 && livePnl == null)) {
                    grossDayPnl = Number(snapshot?.dayPnl || 0);
                }
                chargesPaid = Number(summary?.data?.chargesPaid || 0);
                // If live broker does not report charges directly, estimate charges on open positions' entry leg
                if (chargesPaid === 0 && Array.isArray(summary?.positions?.data)) {
                    for (const row of summary.positions.data) {
                        const buyQty = Math.abs(Number(row?.buyqty || 0));
                        const buyPx = Number(row?.buyavgprice || 0);
                        const sellQty = Math.abs(Number(row?.sellqty || 0));
                        const sellPx = Number(row?.sellavgprice || 0);
                        if (buyQty > 0 && buyPx > 0) chargesPaid += calculateOrderCharges({ side: 'BUY', price: buyPx, quantity: buyQty, rates }).total;
                        if (sellQty > 0 && sellPx > 0) chargesPaid += calculateOrderCharges({ side: 'SELL', price: sellPx, quantity: sellQty, rates }).total;
                    }
                    chargesPaid = Math.round(chargesPaid * 100) / 100;
                }
                netDayPnl = Math.round((grossDayPnl - chargesPaid) * 100) / 100;
            }
            capital = capitalFromSummary(summary, snapshot);
        } catch {
            grossDayPnl = Number(snapshot?.dayPnl || 0);
            netDayPnl = grossDayPnl;
            capital = Number(snapshot?.margin?.netMargin ?? snapshot?.margin?.availableCash ?? 0);
        }
        // Universal Exit evaluates Net P&L (gross P&L minus brokerage + statutory charges).
        const dayPnl = netDayPnl;
        this.lastGrossDayPnl = grossDayPnl;
        this.lastChargesPaid = chargesPaid;
        this.lastDayPnl = dayPnl;

        const maxLoss = Number(settings.ue_max_loss || 0);
        const maxProfit = Number(settings.ue_max_profit || 0);
        const profitMode = settings.ue_profit_mode === 'PERCENT' ? 'PERCENT' : 'AMOUNT';
        const effectiveMaxProfit = profitMode === 'PERCENT'
            ? (capital > 0 && maxProfit > 0 ? (capital * maxProfit) / 100 : 0)
            : maxProfit;
        const lossHit = maxLoss > 0 && dayPnl <= -maxLoss;
        const profitHit = effectiveMaxProfit > 0 && dayPnl >= effectiveMaxProfit;
        if (!lossHit && !profitHit) return;

        const reason = lossHit ? 'UNIVERSAL_MAX_LOSS' : 'UNIVERSAL_MAX_PROFIT';
        this.record(reason, `Universal exit triggered; net day P&L is ₹${dayPnl.toFixed(2)} (gross ₹${grossDayPnl.toFixed(2)}, charges ₹${chargesPaid.toFixed(2)})`, {
            dayPnl,
            grossDayPnl,
            chargesPaid,
            netDayPnl: dayPnl,
            maxLoss,
            maxProfit,
            profitMode,
            effectiveMaxProfit
        });
        this.halted = true;
        this.haltReason = reason;

        for (const position of Array.from(this.positions.values())) {
            await this.placeExit(position, 'UNIVERSAL_EXIT', position.lastLtp || position.entryPrice);
        }
        this.record('ALGO_STOPPED', 'Algo stopped for the rest of the day after universal exit', { reason });
        this.emit('risk:locked', { reason });
    }

    /**
     * Trading capital for "% of capital" targets, read once per IST day (the first positive
     * value), so the target does not move as margin is used during the day. Paper: the
     * starting coins; live: the broker's funds, else the last account snapshot.
     */
    async getDayCapital() {
        this.resetDayIfNeeded();
        if (this.dayCapital?.day === this.dayKey && this.dayCapital.value > 0) return this.dayCapital.value;
        let value = 0;
        const snapshot = this.accountService?.getSnapshot?.();
        try {
            value = capitalFromSummary(await this.brokerRouter?.getAccountSummary?.(), snapshot);
        } catch {
            value = Number(snapshot?.margin?.netMargin ?? snapshot?.margin?.availableCash ?? 0) || 0;
        }
        if (value > 0) this.dayCapital = { day: this.dayKey, value };
        return value > 0 ? value : 0;
    }

    async exitAll(reason = 'MANUAL_RISK_EXIT') {
        for (const position of Array.from(this.positions.values())) {
            await this.placeExit(position, reason, position.lastLtp || position.entryPrice);
        }
    }

    schedulePersist() {
        if (this.persistTimer) return;
        this.persistTimer = setTimeout(() => {
            this.persistTimer = null;
            void this.persistNow();
        }, 3000);
        this.persistTimer.unref?.();
    }

    async persistNow() {
        if (process.env.NODE_ENV === 'test') return;
        const payload = {
            version: 1,
            dayKey: this.dayKey,
            halted: this.halted,
            haltReason: this.haltReason,
            consecutiveSlHits: this.consecutiveSlHits,
            positions: Array.from(this.positions.values()),
            pendingExits: Array.from(this.pendingExits.values()),
            updatedAt: new Date().toISOString()
        };
        const operation = this.persistQueue.catch(() => {}).then(async () => {
            await mkdir(path.dirname(this.stateFile), { recursive: true });
            const tempPath = `${this.stateFile}.${process.pid}-${crypto.randomUUID()}.tmp`;
            await writeFile(tempPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
            await rename(tempPath, this.stateFile);
        });
        this.persistQueue = operation.catch(() => {});
        await operation;
    }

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
            this.halted = true;
            this.haltReason = 'CONSECUTIVE_SL_LIMIT';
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
