import EventEmitter from 'node:events';
import crypto from 'node:crypto';
import { logInfo, logError } from '../logger.js';
import { env } from '../config.js';
import { DEFAULT_RISK_SETTINGS, RiskStore, getIstTradingDate } from './riskStore.js';

function round2(n) {
    return Math.round(n * 100) / 100;
}

function isPositiveResponse(res) {
    return Boolean(res && (res.status === true || res.status === 'success' || res.data?.orderid));
}

/**
 * PositionGuardService & Risk Management Engine:
 * Evaluates on every live WebSocket tick in strict priority order:
 * Universal Exit > Consecutive SL Stop > Profit Lock > SL > CTC.
 */
export class PositionGuardService extends EventEmitter {
    activeGuards = new Map();
    historyGuards = [];
    exitingIds = new Set();
    universalExitLock = false;

    sessionManager;
    instrumentService;
    store;
    accountId;
    strategyId;

    constructor(sessionManager, instrumentService, store = null, { accountId = 'default', strategyId = 'default' } = {}) {
        super();
        this.sessionManager = sessionManager;
        this.instrumentService = instrumentService;
        this.store = store || new RiskStore(':memory:');
        this.accountId = accountId;
        this.strategyId = strategyId;
        this.hydrateFromStore();
    }

    hydrateFromStore() {
        const { active, history } = this.store.loadGuards(this.accountId, this.strategyId);
        for (const g of active) {
            this.activeGuards.set(g.id, g);
        }
        this.historyGuards = history;
    }

    getSettings() {
        return this.store.getSettings(this.accountId, this.strategyId);
    }

    updateSettings(patch) {
        const current = this.getSettings();
        const next = this.store.saveSettings({
            ...current,
            ...patch,
            accountId: this.accountId,
            strategyId: this.strategyId
        });
        this.emit('risk:settings', next);
        return next;
    }

    getDailyState() {
        return this.store.getDailyState(this.accountId, this.strategyId, getIstTradingDate());
    }

    getLogs(limit = 100) {
        return this.store.getLogs(this.accountId, this.strategyId, limit);
    }

    recordLog({ rule, symbol = null, side = null, price = null, pnl = null, mode = null, detail = '' }) {
        const settings = this.getSettings();
        const entry = this.store.appendLog({
            accountId: this.accountId,
            strategyId: this.strategyId,
            timestamp: Date.now(),
            rule,
            symbol,
            side,
            price,
            pnl: pnl !== null && pnl !== undefined ? round2(pnl) : null,
            mode: mode || (settings.paperMode ? 'PAPER' : 'LIVE'),
            detail
        });
        this.emit('risk:log', entry);
        return entry;
    }

    computeDailyPnl() {
        const state = this.getDailyState();
        let unrealizedPnl = 0;
        for (const g of this.activeGuards.values()) {
            if (g.status === 'ACTIVE') {
                unrealizedPnl += Number(g.currentPnl || 0);
            }
        }
        const realizedPnl = Number(state.realizedPnl || 0);
        return {
            realizedPnl: round2(realizedPnl),
            unrealizedPnl: round2(unrealizedPnl),
            totalDailyPnl: round2(realizedPnl + unrealizedPnl)
        };
    }

    getRiskStatus() {
        const settings = this.getSettings();
        const state = this.getDailyState();
        const pnl = this.computeDailyPnl();
        return {
            accountId: this.accountId,
            strategyId: this.strategyId,
            tradingDate: state.tradingDate,
            algoState: state.algoState,
            stopReason: state.stopReason,
            stopRule: state.stopRule,
            manualOverrideAt: state.manualOverrideAt,
            consecutiveSlHits: state.consecutiveSlHits,
            maxConsecutiveSlHits: settings.maxConsecutiveSlHits,
            ...pnl,
            paperMode: settings.paperMode,
            activeGuards: Array.from(this.activeGuards.values()),
            settings
        };
    }

    canPlaceNewOrder() {
        const settings = this.getSettings();
        const state = this.getDailyState();

        if (state.algoState === 'STOPPED') {
            return {
                allowed: false,
                reason: state.stopReason || `Algo is STOPPED (${state.stopRule || 'RISK_LIMIT'}) for ${state.tradingDate}.`,
                rule: state.stopRule
            };
        }

        if (settings.consecutiveSlEnabled && state.consecutiveSlHits >= settings.maxConsecutiveSlHits) {
            return {
                allowed: false,
                reason: `Consecutive SL limit reached (${state.consecutiveSlHits}/${settings.maxConsecutiveSlHits}). No new trades until next trading day.`,
                rule: 'CONSECUTIVE_SL_LIMIT'
            };
        }

        return { allowed: true };
    }

    overrideStop({ confirm, reason = 'Manual override by user' }) {
        if (confirm !== true) {
            throw new Error('Explicit confirmation required to override stopped algo.');
        }
        const state = this.getDailyState();
        const next = this.store.saveDailyState({
            ...state,
            algoState: 'RUNNING',
            stopReason: null,
            stopRule: null,
            consecutiveSlHits: 0,
            manualOverrideAt: Date.now()
        });
        this.recordLog({
            rule: 'MANUAL_OVERRIDE',
            detail: reason
        });
        this.emit('risk:status', this.getRiskStatus());
        return next;
    }

    onFeedStateChange(feedState) {
        if (!feedState) return;
        const st = feedState.state;
        if (st === 'DISCONNECTED' || st === 'RECONNECTING' || st === 'STALE') {
            const activeWithBrokerSl = Array.from(this.activeGuards.values()).filter((g) => g.brokerSlOrderId).length;
            const detail = activeWithBrokerSl > 0
                ? `WebSocket ${st}: falling back to ${activeWithBrokerSl} broker-side SL-M order(s).`
                : `WebSocket ${st}: live tick evaluation paused until feed reconnects.`;
            this.recordLog({ rule: 'WS_DISCONNECT_ALERT', detail });
            this.emit('risk:alert', {
                severity: 'warning',
                rule: 'WS_DISCONNECT_ALERT',
                message: detail,
                timestamp: Date.now()
            });
        }
    }

    /**
     * Register a new guarded position on trade entry.
     * Supports both explicit legacy params (maxLoss, enableC2C, c2cTriggerPct) and saved Risk Settings.
     */
    addGuard({
        symbol,
        side,
        quantity,
        entryPrice,
        productType = 'INTRADAY',
        maxLoss = null,
        enableC2C = null,
        c2cTriggerPct = null,
        orderId = null,
        paperMode = null,
        skipBrokerSl = false
    }) {
        const settings = this.getSettings();
        const isPaper = paperMode !== null ? Boolean(paperMode) : Boolean(settings.paperMode);
        const id = `guard-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
        const qty = Number(quantity);
        const entry = Number(entryPrice);
        const upperSide = String(side).toUpperCase();
        const isBuy = upperSide === 'BUY';

        // 1. Calculate initial SL price
        let slPrice = null;
        if (maxLoss && maxLoss > 0 && qty > 0) {
            const lossPerShare = maxLoss / qty;
            const rawSl = isBuy ? Math.max(0.05, entry - lossPerShare) : entry + lossPerShare;
            slPrice = round2(rawSl);
        } else if (settings.slEnabled && Number(settings.slValue) > 0) {
            const dist = settings.slMode === 'PERCENT'
                ? entry * (Number(settings.slValue) / 100)
                : Number(settings.slValue);
            const rawSl = isBuy ? Math.max(0.05, entry - dist) : entry + dist;
            slPrice = round2(rawSl);
        }

        // 2. Calculate CTC trigger price & target SL (with optional brokerage buffer)
        const ctcEnabled = enableC2C !== null ? Boolean(enableC2C) : Boolean(settings.ctcEnabled);
        let c2cTriggerPrice = null;
        let ctcTargetSl = entry;
        if (ctcEnabled) {
            if (c2cTriggerPct !== null && c2cTriggerPct !== undefined) {
                const triggerPct = Math.max(0.1, Number(c2cTriggerPct) || 0.5);
                const rawTrigger = isBuy ? entry * (1 + triggerPct / 100) : entry * (1 - triggerPct / 100);
                c2cTriggerPrice = round2(rawTrigger);
            } else {
                const pts = Math.max(0.05, Number(settings.ctcTriggerPoints) || 30);
                const rawTrigger = isBuy ? entry + pts : Math.max(0.05, entry - pts);
                c2cTriggerPrice = round2(rawTrigger);
                const buffer = Math.max(0, Number(settings.ctcBufferPoints) || 0);
                ctcTargetSl = round2(isBuy ? entry + buffer : Math.max(0.05, entry - buffer));
            }
        }

        const guard = {
            id,
            accountId: this.accountId,
            strategyId: this.strategyId,
            symbol: symbol.toUpperCase(),
            side: upperSide,
            quantity: qty,
            entryPrice: entry,
            productType,
            paperMode: isPaper,
            maxLoss: maxLoss ? Number(maxLoss) : null,
            slEnabled: slPrice !== null,
            slPrice,
            initialSlPrice: slPrice,
            brokerSlOrderId: null,
            enableC2C: ctcEnabled,
            c2cTriggerPct: c2cTriggerPct !== null ? Number(c2cTriggerPct) : null,
            ctcTriggerPoints: Number(settings.ctcTriggerPoints || 0),
            ctcBufferPoints: Number(settings.ctcBufferPoints || 0),
            c2cTriggerPrice,
            ctcTargetSl,
            c2cActivated: false,
            profitLockEnabled: Boolean(settings.profitLockEnabled),
            profitLockTrigger: Number(settings.profitLockTrigger || 0),
            profitLockAmount: Number(settings.profitLockAmount || 0),
            profitLockTrailing: Boolean(settings.profitLockTrailing),
            lockedProfitFloor: null,
            highestPriceSeen: entry,
            lowestPriceSeen: entry,
            currentLtp: entry,
            currentPnl: 0,
            status: 'ACTIVE',
            orderId,
            createdAt: Date.now(),
            closedAt: null,
            closeReason: null,
            exitPrice: null
        };

        this.activeGuards.set(id, guard);
        this.store.saveGuard(guard);
        logInfo('Registered Position Guard', {
            id,
            symbol: guard.symbol,
            side: guard.side,
            entryPrice: guard.entryPrice,
            slPrice: guard.slPrice,
            c2cTriggerPrice: guard.c2cTriggerPrice,
            paperMode: guard.paperMode
        });

        this.recordLog({
            rule: 'GUARD_CREATED',
            symbol: guard.symbol,
            side: guard.side,
            price: entry,
            pnl: 0,
            mode: guard.paperMode ? 'PAPER' : 'LIVE',
            detail: `SL=${slPrice ?? 'OFF'}, CTC=${ctcEnabled ? c2cTriggerPrice : 'OFF'}, ProfitLock=${guard.profitLockEnabled ? `${guard.profitLockTrigger}/${guard.profitLockAmount}` : 'OFF'}`
        });

        if (guard.slPrice && !guard.paperMode && !skipBrokerSl && env.ENABLE_TRADING) {
            void this.placeBrokerSlOrder(guard);
        }

        this.emit('guard:created', guard);
        this.emit('risk:status', this.getRiskStatus());
        return guard;
    }

    async placeBrokerSlOrder(guard) {
        try {
            await this.sessionManager.getValidSession();
            const sdk = this.sessionManager.getSdk();
            const symRef = this.instrumentService.getBySymbol(guard.symbol);
            if (!symRef || typeof sdk?.placeOrder !== 'function') return null;

            const exitSide = guard.side === 'BUY' ? 'SELL' : 'BUY';
            const params = {
                variety: 'STOPLOSS',
                tradingsymbol: symRef.symbol,
                symboltoken: symRef.token,
                transactiontype: exitSide,
                exchange: symRef.exchange,
                ordertype: 'STOPLOSS_MARKET',
                producttype: guard.productType,
                duration: 'DAY',
                price: '0',
                triggerprice: String(guard.slPrice),
                squareoff: '0',
                stoploss: '0',
                quantity: String(guard.quantity)
            };
            const res = await sdk.placeOrder(params);
            if (isPositiveResponse(res)) {
                guard.brokerSlOrderId = res.data?.orderid || res.data?.uniqueorderid || null;
                this.store.saveGuard(guard);
                this.recordLog({
                    rule: 'BROKER_SL_PLACED',
                    symbol: guard.symbol,
                    side: exitSide,
                    price: guard.slPrice,
                    detail: `Broker SL-M order placed (ID: ${guard.brokerSlOrderId})`
                });
                return guard.brokerSlOrderId;
            }
            this.recordLog({
                rule: 'BROKER_SL_REJECTED',
                symbol: guard.symbol,
                side: exitSide,
                price: guard.slPrice,
                detail: `Broker SL-M rejected: ${res?.message || 'Unknown error'}`
            });
        } catch (err) {
            logError('Failed to place broker-side SL-M order', err);
            this.recordLog({
                rule: 'BROKER_SL_ERROR',
                symbol: guard.symbol,
                price: guard.slPrice,
                detail: err instanceof Error ? err.message : 'Broker SL-M error'
            });
        }
        return null;
    }

    async modifyBrokerSlOrder(guard, newSlPrice) {
        if (!guard.brokerSlOrderId || guard.paperMode || !env.ENABLE_TRADING) return false;
        const symRef = this.instrumentService.getBySymbol(guard.symbol);
        if (!symRef) return false;

        const exitSide = guard.side === 'BUY' ? 'SELL' : 'BUY';
        const params = {
            variety: 'STOPLOSS',
            orderid: guard.brokerSlOrderId,
            ordertype: 'STOPLOSS_MARKET',
            producttype: guard.productType,
            duration: 'DAY',
            price: '0',
            triggerprice: String(newSlPrice),
            quantity: String(guard.quantity),
            tradingsymbol: symRef.symbol,
            symboltoken: symRef.token,
            exchange: symRef.exchange,
            transactiontype: exitSide
        };

        for (let attempt = 1; attempt <= 2; attempt += 1) {
            try {
                await this.sessionManager.getValidSession();
                const sdk = this.sessionManager.getSdk();
                if (typeof sdk?.modifyOrder !== 'function') return false;
                const res = await sdk.modifyOrder(params);
                if (isPositiveResponse(res)) {
                    this.recordLog({
                        rule: 'BROKER_SL_MODIFIED',
                        symbol: guard.symbol,
                        price: newSlPrice,
                        detail: `Broker SL-M updated to ₹${newSlPrice} (ID: ${guard.brokerSlOrderId})`
                    });
                    return true;
                }
                if (attempt === 2) {
                    const msg = `Broker SL-M modify rejected: ${res?.message || 'Unknown error'}`;
                    this.recordLog({ rule: 'BROKER_SL_MODIFY_FAILED', symbol: guard.symbol, price: newSlPrice, detail: msg });
                    this.emit('risk:alert', { severity: 'error', rule: 'BROKER_SL_MODIFY_FAILED', message: msg, timestamp: Date.now() });
                }
            } catch (err) {
                if (attempt === 2) {
                    const msg = err instanceof Error ? err.message : 'Broker SL-M modify failed';
                    this.recordLog({ rule: 'BROKER_SL_MODIFY_FAILED', symbol: guard.symbol, price: newSlPrice, detail: msg });
                    this.emit('risk:alert', { severity: 'error', rule: 'BROKER_SL_MODIFY_FAILED', message: msg, timestamp: Date.now() });
                }
            }
        }
        return false;
    }

    async cancelBrokerSlOrder(guard) {
        if (!guard.brokerSlOrderId || guard.paperMode || !env.ENABLE_TRADING) return;
        try {
            await this.sessionManager.getValidSession();
            const sdk = this.sessionManager.getSdk();
            if (typeof sdk?.cancelOrder === 'function') {
                await sdk.cancelOrder({ variety: 'STOPLOSS', orderid: guard.brokerSlOrderId });
            }
        } catch (err) {
            logError('Failed to cancel broker SL-M order before market exit', err);
        }
    }

    /**
     * Evaluate all 5 rules on every live WebSocket tick.
     * Priority: Universal Exit > Consecutive SL Stop > Profit Lock > SL > CTC
     */
    async onTick(symbolRef, tick) {
        if (!tick?.ltp || tick.ltp <= 0) return;
        const sym = (symbolRef?.symbol || symbolRef || '').toUpperCase();
        const ltp = Number(tick.ltp);

        const settings = this.getSettings();
        const state = this.getDailyState();
        const matchingGuards = [];

        // Update live LTP and unrealized P&L on matching active guards first
        for (const guard of this.activeGuards.values()) {
            if (guard.symbol !== sym || guard.status !== 'ACTIVE') continue;
            guard.currentLtp = ltp;
            const diff = guard.side === 'BUY' ? (ltp - guard.entryPrice) : (guard.entryPrice - ltp);
            guard.currentPnl = round2(diff * guard.quantity);
            if (guard.side === 'BUY') {
                guard.highestPriceSeen = Math.max(guard.highestPriceSeen, ltp);
            } else {
                guard.lowestPriceSeen = Math.min(guard.lowestPriceSeen, ltp);
            }
            matchingGuards.push(guard);
        }

        if (matchingGuards.length === 0) return;

        // PRIORITY 1: Universal Exit (daily kill switch)
        if (settings.universalExitEnabled && !this.universalExitLock && state.algoState !== 'STOPPED') {
            const { totalDailyPnl } = this.computeDailyPnl();
            const lossHit = Number(settings.maxDailyLoss) > 0 && totalDailyPnl <= -Math.abs(Number(settings.maxDailyLoss));
            const profitHit = settings.maxDailyProfitEnabled && Number(settings.maxDailyProfit) > 0 && totalDailyPnl >= Number(settings.maxDailyProfit);

            if (lossHit || profitHit) {
                const reason = lossHit
                    ? `Max daily loss ₹${settings.maxDailyLoss} hit (Daily P&L: ₹${totalDailyPnl.toFixed(2)})`
                    : `Max daily profit ₹${settings.maxDailyProfit} reached (Daily P&L: ₹${totalDailyPnl.toFixed(2)})`;
                await this.triggerUniversalExit(ltp, totalDailyPnl, reason, sym);
                return;
            }
        }

        // PRIORITY 2: Consecutive SL Stop (blocks new trades; existing positions still managed below)
        if (settings.consecutiveSlEnabled && state.consecutiveSlHits >= settings.maxConsecutiveSlHits && state.algoState !== 'STOPPED') {
            const stopReason = `Consecutive SL hit limit (${state.consecutiveSlHits}/${settings.maxConsecutiveSlHits}) reached. No new trades for ${state.tradingDate}.`;
            this.store.saveDailyState({
                ...state,
                algoState: 'STOPPED',
                stopReason,
                stopRule: 'CONSECUTIVE_SL_LIMIT'
            });
            this.recordLog({
                rule: 'CONSECUTIVE_SL_STOP',
                symbol: sym,
                price: ltp,
                detail: stopReason
            });
            this.emit('risk:status', this.getRiskStatus());
        }

        // Evaluate per-position rules in strict priority: Profit Lock > SL > CTC
        for (const guard of matchingGuards) {
            if (guard.status !== 'ACTIVE' || this.exitingIds.has(guard.id)) continue;

            // PRIORITY 3: Profit Lock
            if (guard.profitLockEnabled && guard.profitLockTrigger > 0) {
                if (guard.lockedProfitFloor === null && guard.currentPnl >= guard.profitLockTrigger) {
                    guard.lockedProfitFloor = guard.profitLockAmount;
                    this.store.saveGuard(guard);
                    this.recordLog({
                        rule: 'PROFIT_LOCK_ARMED',
                        symbol: guard.symbol,
                        side: guard.side,
                        price: ltp,
                        pnl: guard.currentPnl,
                        detail: `Floor locked at ₹${guard.lockedProfitFloor} (trigger ₹${guard.profitLockTrigger})`
                    });
                } else if (guard.lockedProfitFloor !== null && guard.profitLockTrailing && guard.currentPnl > guard.profitLockTrigger) {
                    const candidateFloor = round2(guard.profitLockAmount + (guard.currentPnl - guard.profitLockTrigger));
                    if (candidateFloor > guard.lockedProfitFloor) {
                        guard.lockedProfitFloor = candidateFloor;
                        this.store.saveGuard(guard);
                    }
                }

                if (guard.lockedProfitFloor !== null && guard.currentPnl <= guard.lockedProfitFloor) {
                    logInfo(`[PROFIT LOCK HIT] ${guard.symbol} P&L ₹${guard.currentPnl} <= floor ₹${guard.lockedProfitFloor}`);
                    await this.executeAutoExit(guard, ltp, 'PROFIT_LOCK_HIT');
                    continue;
                }
            }

            // PRIORITY 4: Stop Loss (or CTC-moved SL)
            const slTouched = guard.slPrice !== null && (
                guard.side === 'BUY' ? ltp <= guard.slPrice : ltp >= guard.slPrice
            );
            if (slTouched) {
                const reason = guard.c2cActivated ? 'COST_TO_COST_HIT' : 'STOP_LOSS_HIT';
                logInfo(`[AUTO EXIT TRIGGERED] ${guard.symbol} hit ${reason} at ₹${ltp} (SL: ₹${guard.slPrice})`);
                await this.executeAutoExit(guard, ltp, reason);
                continue;
            }

            // PRIORITY 5: CTC (Cost-to-Cost / Breakeven)
            const ctcReached = guard.enableC2C && !guard.c2cActivated && guard.c2cTriggerPrice !== null && (
                guard.side === 'BUY' ? ltp >= guard.c2cTriggerPrice : ltp <= guard.c2cTriggerPrice
            );
            if (ctcReached) {
                const targetSl = guard.ctcTargetSl ?? guard.entryPrice;
                const neverBackwards = guard.slPrice === null
                    ? targetSl
                    : (guard.side === 'BUY' ? Math.max(guard.slPrice, targetSl) : Math.min(guard.slPrice, targetSl));

                guard.c2cActivated = true;
                guard.slPrice = round2(neverBackwards);
                this.store.saveGuard(guard);

                logInfo(`[C2C ACTIVATED] ${guard.symbol} in profit. SL moved to ₹${guard.slPrice}`, {
                    ltp,
                    trigger: guard.c2cTriggerPrice
                });
                this.recordLog({
                    rule: 'CTC_ACTIVATED',
                    symbol: guard.symbol,
                    side: guard.side,
                    price: ltp,
                    pnl: guard.currentPnl,
                    detail: `SL moved to ₹${guard.slPrice} (trigger ₹${guard.c2cTriggerPrice})`
                });
                this.emit('guard:c2c_activated', {
                    guardId: guard.id,
                    symbol: guard.symbol,
                    entryPrice: guard.entryPrice,
                    slPrice: guard.slPrice,
                    ltp
                });

                await this.modifyBrokerSlOrder(guard, guard.slPrice);
            }
        }

        this.emit('risk:status', this.getRiskStatus());
    }

    async triggerUniversalExit(triggerPrice, dailyPnl, reason, triggerSymbol = null) {
        if (this.universalExitLock) return;
        this.universalExitLock = true;
        try {
            const state = this.getDailyState();
            this.store.saveDailyState({
                ...state,
                algoState: 'STOPPED',
                stopReason: reason,
                stopRule: 'UNIVERSAL_EXIT'
            });

            this.recordLog({
                rule: 'UNIVERSAL_EXIT',
                symbol: triggerSymbol,
                price: triggerPrice,
                pnl: dailyPnl,
                detail: reason
            });

            // Square off ALL active positions
            const activeList = Array.from(this.activeGuards.values());
            for (const guard of activeList) {
                await this.executeAutoExit(guard, guard.currentLtp || triggerPrice, 'UNIVERSAL_EXIT', { skipCounterUpdate: true });
            }

            // Cancel ALL pending orders at broker
            const settings = this.getSettings();
            if (!settings.paperMode && env.ENABLE_TRADING) {
                await this.cancelAllPendingBrokerOrders();
            }

            this.emit('risk:universal_exit', { reason, dailyPnl, timestamp: Date.now() });
            this.emit('risk:status', this.getRiskStatus());
        } finally {
            this.universalExitLock = false;
        }
    }

    async cancelAllPendingBrokerOrders() {
        try {
            await this.sessionManager.getValidSession();
            const sdk = this.sessionManager.getSdk();
            if (typeof sdk?.getOrderBook !== 'function' || typeof sdk?.cancelOrder !== 'function') return;
            const book = await sdk.getOrderBook();
            const pending = Array.isArray(book?.data)
                ? book.data.filter((o) => ['open', 'trigger pending', 'after market order req received'].includes(String(o.status || '').toLowerCase()))
                : [];
            for (const ord of pending) {
                try {
                    await sdk.cancelOrder({ variety: ord.variety || 'NORMAL', orderid: ord.orderid });
                    this.recordLog({
                        rule: 'ORDER_CANCELLED',
                        symbol: ord.tradingsymbol,
                        detail: `Cancelled pending order ${ord.orderid} due to Universal Exit`
                    });
                } catch (err) {
                    logError('Failed to cancel pending order during Universal Exit', err);
                }
            }
        } catch (err) {
            logError('Failed to query order book during Universal Exit', err);
        }
    }

    /**
     * Automatically square off the position at market price with duplicate-exit lock and retry
     */
    async executeAutoExit(guard, exitPrice, reason, { skipCounterUpdate = false } = {}) {
        if (this.exitingIds.has(guard.id) || guard.status !== 'ACTIVE') {
            return null;
        }
        this.exitingIds.add(guard.id);

        try {
            const pnl = round2((guard.side === 'BUY' ? exitPrice - guard.entryPrice : guard.entryPrice - exitPrice) * guard.quantity);

            guard.status = reason;
            guard.closedAt = Date.now();
            guard.exitPrice = exitPrice;
            guard.closeReason = reason;
            guard.currentPnl = pnl;

            this.activeGuards.delete(guard.id);
            this.historyGuards.unshift({ ...guard });
            if (this.historyGuards.length > 50) this.historyGuards.pop();
            this.store.saveGuard(guard);

            const exitSide = guard.side === 'BUY' ? 'SELL' : 'BUY';

            if (env.ENABLE_TRADING && !guard.paperMode) {
                await this.cancelBrokerSlOrder(guard);
                await this.routeExitOrderWithRetry(guard, exitSide, exitPrice, reason);
            } else {
                logInfo(`[SIMULATED AUTO-EXIT] ${guard.symbol} squared off at ₹${exitPrice} (${reason})`);
            }

            // Update realized P&L and Consecutive SL counter
            const state = this.getDailyState();
            const settings = this.getSettings();
            const nextRealized = round2(state.realizedPnl + pnl);
            let nextConsecutive = state.consecutiveSlHits;
            let nextAlgoState = state.algoState;
            let nextStopReason = state.stopReason;
            let nextStopRule = state.stopRule;

            if (!skipCounterUpdate) {
                if (reason === 'STOP_LOSS_HIT') {
                    nextConsecutive += 1;
                    if (settings.consecutiveSlEnabled && nextConsecutive >= settings.maxConsecutiveSlHits) {
                        nextAlgoState = 'STOPPED';
                        nextStopRule = 'CONSECUTIVE_SL_LIMIT';
                        nextStopReason = `Consecutive SL hit limit (${nextConsecutive}/${settings.maxConsecutiveSlHits}) reached. No new trades for ${state.tradingDate}.`;
                    }
                } else {
                    const rule = settings.consecutiveSlResetRule || 'NON_LOSS';
                    const isWinNonLoss = pnl > 0 || reason === 'COST_TO_COST_HIT' || reason === 'PROFIT_LOCK_HIT';
                    const isStrictProfit = pnl > 0;
                    if ((rule === 'NON_LOSS' && isWinNonLoss) || (rule === 'STRICT_PROFIT' && isStrictProfit)) {
                        nextConsecutive = 0;
                    }
                }
            }

            this.store.saveDailyState({
                ...state,
                realizedPnl: nextRealized,
                consecutiveSlHits: nextConsecutive,
                algoState: nextAlgoState,
                stopReason: nextStopReason,
                stopRule: nextStopRule
            });

            this.recordLog({
                rule: reason,
                symbol: guard.symbol,
                side: exitSide,
                price: exitPrice,
                pnl,
                mode: guard.paperMode ? 'PAPER' : 'LIVE',
                detail: `Exited ${guard.quantity} qty @ ₹${exitPrice} (SL=${guard.slPrice ?? 'N/A'})`
            });

            this.emit('guard:closed', {
                guardId: guard.id,
                symbol: guard.symbol,
                reason,
                exitPrice,
                pnl
            });
            this.emit('risk:status', this.getRiskStatus());
            return guard;
        } finally {
            this.exitingIds.delete(guard.id);
        }
    }

    async routeExitOrderWithRetry(guard, exitSide, exitPrice, reason, maxAttempts = 3) {
        const symRef = this.instrumentService.getBySymbol(guard.symbol);
        if (!symRef) return false;

        const orderParams = {
            variety: 'NORMAL',
            tradingsymbol: symRef.symbol,
            symboltoken: symRef.token,
            transactiontype: exitSide,
            exchange: symRef.exchange,
            ordertype: 'MARKET',
            producttype: guard.productType,
            duration: 'DAY',
            price: '0',
            squareoff: '0',
            stoploss: '0',
            quantity: String(guard.quantity)
        };

        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
            try {
                await this.sessionManager.getValidSession();
                const sdk = this.sessionManager.getSdk();
                logInfo('Routing Auto-Exit Square Off Order to SmartAPI', orderParams);
                const res = await sdk.placeOrder(orderParams);
                logInfo('Auto-Exit Order Response', res);
                if (isPositiveResponse(res)) {
                    return true;
                }
                const errMsg = res?.message || 'Exit order rejected by broker';
                this.recordLog({
                    rule: 'EXIT_ORDER_REJECTED',
                    symbol: guard.symbol,
                    side: exitSide,
                    price: exitPrice,
                    detail: `Attempt ${attempt}/${maxAttempts} (${reason}): ${errMsg}`
                });
            } catch (err) {
                const errMsg = err instanceof Error ? err.message : 'Exit order failed';
                logError(`Exit order attempt ${attempt}/${maxAttempts} failed`, err);
                this.recordLog({
                    rule: 'EXIT_ORDER_FAILED',
                    symbol: guard.symbol,
                    side: exitSide,
                    price: exitPrice,
                    detail: `Attempt ${attempt}/${maxAttempts} (${reason}): ${errMsg}`
                });
            }
        }

        const alertMsg = `CRITICAL: Exit order for ${guard.symbol} (${reason}) failed after ${maxAttempts} attempts! Check broker terminal.`;
        this.emit('risk:alert', {
            severity: 'critical',
            rule: 'EXIT_ORDER_FAILED',
            symbol: guard.symbol,
            message: alertMsg,
            timestamp: Date.now()
        });
        return false;
    }

    /**
     * Manually move SL to Entry Price (Cost-to-Cost) immediately
     */
    moveToCostToCost(guardId) {
        const guard = this.activeGuards.get(guardId);
        if (!guard || guard.status !== 'ACTIVE') return null;

        const targetSl = guard.ctcTargetSl ?? guard.entryPrice;
        const nextSl = guard.slPrice === null
            ? targetSl
            : (guard.side === 'BUY' ? Math.max(guard.slPrice, targetSl) : Math.min(guard.slPrice, targetSl));

        guard.c2cActivated = true;
        guard.slPrice = round2(nextSl);
        this.store.saveGuard(guard);
        void this.modifyBrokerSlOrder(guard, guard.slPrice);

        this.recordLog({
            rule: 'CTC_MANUAL',
            symbol: guard.symbol,
            side: guard.side,
            price: guard.currentLtp,
            pnl: guard.currentPnl,
            detail: `Manual CTC moved SL to ₹${guard.slPrice}`
        });

        this.emit('guard:c2c_activated', {
            guardId,
            symbol: guard.symbol,
            entryPrice: guard.entryPrice,
            slPrice: guard.slPrice,
            ltp: guard.currentLtp
        });
        this.emit('risk:status', this.getRiskStatus());
        return guard;
    }

    /**
     * Cancel an active guard
     */
    cancelGuard(guardId) {
        const guard = this.activeGuards.get(guardId);
        if (!guard) return false;
        guard.status = 'CANCELLED';
        guard.closedAt = Date.now();
        this.activeGuards.delete(guardId);
        this.historyGuards.unshift({ ...guard });
        this.store.saveGuard(guard);
        void this.cancelBrokerSlOrder(guard);
        this.emit('guard:cancelled', { guardId });
        this.emit('risk:status', this.getRiskStatus());
        return true;
    }

    getAll() {
        return {
            active: Array.from(this.activeGuards.values()),
            history: this.historyGuards
        };
    }
}

export { DEFAULT_RISK_SETTINGS };
