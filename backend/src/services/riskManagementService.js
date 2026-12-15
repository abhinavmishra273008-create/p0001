import { logInfo, logWarn } from '../logger.js';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

function istDayKey(now = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(now);
    const get = (type) => parts.find((p) => p.type === type)?.value;
    return `${get('year')}-${get('month')}-${get('day')}`;
}

export class RiskManagementService extends EventEmitter {
    constructor({ brokerRouter, settingsStore, accountService, accountManager = null, maxQty = 0, maxValue = 0, instrumentService = null } = {}) {
        super();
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
        const slPoints = Number(settings.sl_points || 0);
        for (const position of this.positions.values()) {
            if (position.ctcArmed && settings.ctc_enabled) {
                position.stopLoss = this.ctcStopPrice(position, settings);
            } else if (settings.sl_enabled && slPoints > 0) {
                position.stopLoss = position.side === 'BUY'
                    ? Number((position.entryPrice - slPoints).toFixed(2))
                    : Number((position.entryPrice + slPoints).toFixed(2));
            } else {
                position.stopLoss = null;
            }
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

    registerEntry({ symbol, side, quantity, entryPrice, exchange = 'NSE', token = '', productType = 'INTRADAY', accountId = 'PRIMARY' }) {
        this.resetDayIfNeeded();
        const key = String(symbol).toUpperCase();
        const normalizedSide = String(side).toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
        const qty = Math.abs(Number(quantity) || 0);
        const entry = Number(entryPrice) || 0;
        if (!key || qty <= 0 || entry <= 0) return;

        const existing = this.positions.get(key);
        if (existing && existing.side === normalizedSide) {
            const totalQty = existing.quantity + qty;
            existing.entryPrice = ((existing.entryPrice * existing.quantity) + (entry * qty)) / totalQty;
            existing.quantity = totalQty;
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

        const settings = this.getSettings();
        const position = this.positions.get(key);
        position.stopLoss = settings.sl_enabled
            ? (normalizedSide === 'BUY' ? position.entryPrice - Number(settings.sl_points || 0) : position.entryPrice + Number(settings.sl_points || 0))
            : null;
        this.record('POSITION_TRACKED', `${normalizedSide} ${key} tracked for risk management`, {
            symbol: key, entryPrice: position.entryPrice, quantity: position.quantity, stopLoss: position.stopLoss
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
                this.pendingExits.set(key, { ...position, reason, ltp, at: Date.now() });
                logWarn(`RISK EXIT_RETRY: ${key} exit failed`, { reason, ltp, detail: result?.message });
                return false;
            }
            this.removePosition(key, reason, exitPrice);
            this.emit('risk:force_exit', { symboltoken: position.token, symbol: key, accountId: position.accountId || 'PRIMARY', reason, exitPrice });
            if (reason === 'SL_HIT') this.onSlExit();
            if (reason === 'PROFIT_LOCK_EXIT') this.onProfitableExit();
            return true;
        } catch (error) {
            this.pendingExits.set(key, { ...position, reason, ltp, at: Date.now() });
            logWarn(`RISK EXIT_RETRY: ${key} exit threw`, { reason, ltp, error: error?.message });
            return false;
        } finally {
            this.releaseExit(key);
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
        if (settings.ctc_enabled) {
            const trigger = Number(settings.ctc_trigger_points || 0);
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
        if (settings.pl_enabled) {
            const pnl = this.calculatePnl(position, price);
            if (!position.profitLockArmed && pnl >= Number(settings.pl_trigger_amount || 0)) {
                position.profitLockArmed = true;
                position.profitLockTick = true;
                this.record('LOCK_ARMED', `${key} profit lock armed`, { symbol: key, pnl, price });
            } else if (position.profitLockArmed) {
                if (position.profitLockTick) {
                    position.profitLockTick = false;
                } else if (pnl <= Number(settings.pl_lock_amount || 0)) {
                    await this.placeExit(position, 'PROFIT_LOCK_EXIT', price);
                }
            }
        }
    }

    async retryPendingExits() {
        for (const pending of Array.from(this.pendingExits.values())) {
            const position = this.positions.get(pending.symbol) || pending;
            await this.placeExit(position, pending.reason, pending.ltp);
        }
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
            dayPnl = Number(summary?.data?.dayPnl ?? summary?.dayPnl ?? 0);
            if (!Number.isFinite(dayPnl) || dayPnl === 0) {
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

        const stopLoss = settings.sl_enabled
            ? (String(side).toUpperCase() === 'SELL' ? price + Number(settings.sl_points || 0) : price - Number(settings.sl_points || 0))
            : null;
        const target = settings.pl_enabled
            ? (String(side).toUpperCase() === 'SELL' ? price - Number(settings.pl_trigger_amount || 0) : price + Number(settings.pl_trigger_amount || 0))
            : null;

        return { allowed: true, units, stopLoss, target, lotSize, accountId };
    }
}
