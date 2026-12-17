import { logInfo, logWarn } from '../logger.js';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

// Exit retry pacing: a refused exit retries after 2s; an exit with an unknown outcome is
// re-checked against broker positions after their 5s cache has expired.
const FAILED_EXIT_RETRY_MS = 2_000;
const UNCERTAIN_EXIT_RECHECK_MS = 6_000;

function istDayKey(now = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(now);
    const get = (type) => parts.find((p) => p.type === type)?.value;
    return `${get('year')}-${get('month')}-${get('day')}`;
}

export class RiskManagementService extends EventEmitter {
    constructor({ brokerRouter, settingsStore, accountService, accountManager = null, maxQty = 0, maxValue = 0, instrumentService = null, getLiveLtp = null } = {}) {
        super();
        // symbol -> latest streamed price; keeps the universal day P&L live between broker polls.
        this.getLiveLtp = typeof getLiveLtp === 'function' ? getLiveLtp : null;
        this.retryingExits = false;
        this.brokerRouter = brokerRouter;
        this.settingsStore = settingsStore;
        this.accountService = accountService;
        this.accountManager = accountManager;
        this.maxQty = Number(maxQty) > 0 ? Number(maxQty) : Infinity;
        this.maxValue = Number(maxValue) > 0 ? Number(maxValue) : Infinity;
        this.instrumentService = instrumentService;
        this.positions = new Map();
        this.pendingExits = new Map();
        this.exitingSymbols = new Set();
        this.consecutiveSlHits = 0;
        this.halted = false;
        this.haltReason = null;
        this.dayKey = istDayKey();
        this.lastUniversalCheck = 0;
        this.lastDayPnl = 0;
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

    canTrade() {
        this.resetDayIfNeeded();
        return !this.halted;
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
            positions,
            pendingExits: Array.from(this.pendingExits.values()),
            settings: this.getSettings(),
            events: this.eventLog.slice(0, 100)
        };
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
    registerEntry({ symbol, side, quantity, entryPrice, exchange = 'NSE', token = '', productType = 'INTRADAY', accountId = 'PRIMARY' }) {
        this.resetDayIfNeeded();
        const key = String(symbol || '').toUpperCase();
        const normalizedSide = String(side).toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
        let qty = Math.abs(Number(quantity) || 0);
        const entry = Number(entryPrice) || 0;
        if (!key || qty <= 0) return;

        const existing = this.positions.get(key);
        if (existing && existing.side !== normalizedSide) {
            const remaining = Number(existing.quantity) - qty;
            if (remaining > 0) {
                existing.quantity = remaining;
                this.record('POSITION_REDUCED', `${key} reduced by ${qty}; ${remaining} still open`, { symbol: key, quantity: remaining });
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

        const current = this.positions.get(key);
        if (current) {
            const totalQty = current.quantity + qty;
            current.entryPrice = ((current.entryPrice * current.quantity) + (entry * qty)) / totalQty;
            current.quantity = totalQty;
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
                registeredAt: Date.now(),
                ctcArmed: false,
                profitLockArmed: false
            });
        }

        const position = this.positions.get(key);
        if (!position.ctcArmed) position.stopLoss = this.initialStopLoss(position.side, position.entryPrice);
        this.record('POSITION_TRACKED', `${position.side} ${key} tracked for risk management`, {
            symbol: key, entryPrice: position.entryPrice, quantity: position.quantity, stopLoss: position.stopLoss
        });
        void this.persistNow();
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
        }
    }

    calculatePnl(position, ltp) {
        if (!position) return 0;
        const quantity = Number(position.quantity) || 0;
        return position.side === 'BUY'
            ? (Number(ltp) - position.entryPrice) * quantity
            : (position.entryPrice - Number(ltp)) * quantity;
    }

    async placeExit(position, reason, ltp) {
        if (!position) return false;
        const targetRouter = (position.accountId && position.accountId !== 'PRIMARY' && this.accountManager?.getAccount?.(position.accountId)?.brokerRouter)
            || this.brokerRouter;
        if (!targetRouter) return false;

        const key = String(position.symbol || '').toUpperCase();
        if (!this.tryAcquireExit(key)) return false;

        const side = position.side === 'BUY' ? 'SELL' : 'BUY';
        try {
            const exitPrice = Number(ltp || position.lastLtp || position.entryPrice || 0);
            const result = await targetRouter.placeOrder({
                tradingsymbol: key,
                symboltoken: position.token,
                transactiontype: side,
                exchange: position.exchange,
                ordertype: 'MARKET',
                producttype: position.productType,
                quantity: position.quantity,
                price: Number.isFinite(exitPrice) && exitPrice > 0 ? exitPrice : 0
            }, { isExit: true });
            const success = result && (result.status === true || result.status === 'success' || result.data?.orderid);
            if (!success) {
                // The broker refused the order: nothing was placed, so a retry is safe.
                this.pendingExits.set(key, { ...position, reason, ltp, at: Date.now(), uncertain: false });
                logWarn(`RISK EXIT_RETRY: ${key} exit failed`, { reason, ltp, detail: result?.message });
                return false;
            }
            this.completeExit(position, reason, exitPrice);
            return true;
        } catch (error) {
            // Timeout / network error: the order may still have gone through. The retry
            // checks the broker's positions first so it never exits twice (reversing).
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
        this.emit('risk:force_exit', { symboltoken: position.token, symbol: key, accountId: position.accountId || 'PRIMARY', reason, exitPrice });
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

    async processTick(symbol, ltp) {
        this.resetDayIfNeeded();
        // The universal (day P&L) check needs a broker API call. Run it alongside the
        // per-position stops so a slow broker response never delays an SL / CTC /
        // profit-lock exit: those fire on the very tick that hits them.
        const universal = this.halted ? null : this.startUniversalCheck();
        await this.checkPositionStops(symbol, ltp);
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

    async checkPositionStops(symbol, ltp) {
        const key = String(symbol).toUpperCase();
        const position = this.positions.get(key);
        // A halt blocks new entries; positions still open keep their SL / CTC / profit lock.
        if (!position) return;

        const price = Number(ltp);
        if (!Number.isFinite(price) || price <= 0) return;
        position.lastLtp = price;
        const settings = this.getSettings();

        // SL fires before CTC/profit lock (supports dynamic SL updates on already-open positions).
        // Once cost-to-cost is active the CTC stop replaces the SL, so that exit is reported
        // as CTC and does not count towards the consecutive-SL limit.
        if (settings.sl_enabled && Number(settings.sl_points || 0) > 0 && !(settings.ctc_enabled && position.ctcArmed)) {
            const effectiveSl = position.stopLoss != null
                ? position.stopLoss
                : (position.side === 'BUY'
                    ? position.entryPrice - Number(settings.sl_points)
                    : position.entryPrice + Number(settings.sl_points));
            position.stopLoss = effectiveSl;
            const slHit = position.side === 'BUY'
                ? price <= effectiveSl
                : price >= effectiveSl;
            if (slHit) {
                this.record('SL_HIT', `${key} stop loss hit`, { symbol: key, price, stopLoss: effectiveSl });
                await this.placeExit(position, 'SL_HIT', price);
                return;
            }
        }

        // Cost-to-cost: once price has moved `ctc_trigger_points` in favour, the stop moves
        // to entry ± `ctc_lock_points` (0 = exact cost). Never arm and exit on the same tick.
        // A trigger of 0 switches CTC off.
        const ctcTrigger = Number(settings.ctc_trigger_points || 0);
        if (settings.ctc_enabled && (ctcTrigger > 0 || position.ctcArmed)) {
            const trigger = ctcTrigger;
            const inProfitAtTrigger = position.side === 'BUY'
                ? price >= position.entryPrice + trigger
                : price <= position.entryPrice - trigger;
            if (!position.ctcArmed && inProfitAtTrigger) {
                position.ctcArmed = true;
                position.stopLoss = this.ctcStopPrice(position, settings);
                this.record('CTC_ACTIVE', `${key} cost-to-cost active; stop moved to ${position.stopLoss}`, {
                    symbol: key, entryPrice: position.entryPrice, price, stopLoss: position.stopLoss
                });
            } else if (position.ctcArmed) {
                const ctcStop = this.ctcStopPrice(position, settings);
                position.stopLoss = ctcStop;
                const backToStop = position.side === 'BUY'
                    ? price <= ctcStop
                    : price >= ctcStop;
                if (backToStop) {
                    await this.placeExit(position, 'CTC_COST_EXIT', price);
                    return;
                }
            }
        }

        // Profit lock: trigger arm, then exit only after a later tick falls to lock amount.
        // A trigger of 0 switches it off.
        const plTrigger = Number(settings.pl_trigger_amount || 0);
        if (settings.pl_enabled && (plTrigger > 0 || position.profitLockArmed)) {
            const pnl = this.calculatePnl(position, price);
            // Arms on one tick; any later tick at or below the lock amount exits at once.
            if (!position.profitLockArmed && pnl >= plTrigger) {
                position.profitLockArmed = true;
                this.record('LOCK_ARMED', `${key} profit lock armed`, { symbol: key, pnl, price });
            } else if (position.profitLockArmed && pnl <= Number(settings.pl_lock_amount || 0)) {
                await this.placeExit(position, 'PROFIT_LOCK_EXIT', price);
            }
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
                await this.placeExit(position, pending.reason, position.lastLtp || pending.ltp);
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

        let dayPnl = 0;
        let capital = 0;
        const snapshot = this.accountService?.getSnapshot?.();
        try {
            const summary = await this.brokerRouter?.getAccountSummary?.();
            // Paper reports dayPnl directly; live returns the position rows, made live here.
            const livePnl = summary?.data?.dayPnl == null ? this.liveDayPnlFromPositions(summary?.positions) : null;
            dayPnl = Number(summary?.data?.dayPnl ?? livePnl ?? summary?.dayPnl ?? 0);
            if (!Number.isFinite(dayPnl) || (dayPnl === 0 && livePnl == null)) {
                dayPnl = Number(snapshot?.dayPnl || 0);
            }
            capital = Number(
                summary?.data?.startingCoins
                ?? summary?.data?.balance
                ?? summary?.data?.availableFunds
                ?? summary?.rms?.data?.net
                ?? summary?.rms?.data?.availablecash
                ?? snapshot?.margin?.netMargin
                ?? snapshot?.margin?.availableCash
                ?? 0
            );
        } catch {
            dayPnl = Number(snapshot?.dayPnl || 0);
            capital = Number(snapshot?.margin?.netMargin ?? snapshot?.margin?.availableCash ?? 0);
        }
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
        this.record(reason, `Universal exit triggered; day P&L is ₹${dayPnl.toFixed(2)}`, {
            dayPnl,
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
    }

    async persistNow() {
        if (process.env.NODE_ENV === 'test') return;
        await mkdir(path.dirname(this.stateFile), { recursive: true });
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
