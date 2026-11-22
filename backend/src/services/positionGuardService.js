import EventEmitter from 'node:events';
import crypto from 'node:crypto';
import { logInfo, logError } from '../logger.js';
import { env } from '../config.js';

/**
 * PositionGuardService manages automated Risk Management:
 * 1. Initial Stop-Loss based on maximum amount of money user is willing to lose (₹).
 * 2. Automated Cost-to-Cost (C2C): Once trade moves into profit, Stop Loss is moved
 *    to Entry Price (Cost-to-Cost), allowing profits to run while guaranteeing capital protection.
 */
export class PositionGuardService extends EventEmitter {
    // Map of guardId -> Guarded Position
    activeGuards = new Map();
    historyGuards = [];

    sessionManager;
    instrumentService;

    constructor(sessionManager, instrumentService) {
        super();
        this.sessionManager = sessionManager;
        this.instrumentService = instrumentService;
    }

    /**
     * Register a new guarded position on trade entry
     */
    addGuard({
        symbol,
        side,
        quantity,
        entryPrice,
        productType = 'INTRADAY',
        maxLoss = null,        // Max money to lose in rupees (e.g. ₹500)
        enableC2C = false,     // Move SL to Entry Price when in profit
        c2cTriggerPct = 0.5,   // % profit to activate C2C (default 0.5%)
        orderId = null
    }) {
        const id = `guard-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
        const qty = Number(quantity);
        const entry = Number(entryPrice);

        // Calculate initial Stop Loss price from maxLoss money (rounded to 2 decimal places)
        let slPrice = null;
        if (maxLoss && maxLoss > 0 && qty > 0) {
            const lossPerShare = maxLoss / qty;
            const rawSl = side === 'BUY'
                ? Math.max(0.05, entry - lossPerShare)
                : entry + lossPerShare;
            slPrice = Math.round(rawSl * 100) / 100;
        }

        // Calculate C2C activation price (profit threshold rounded to 2 decimals)
        const triggerPct = Math.max(0.1, Number(c2cTriggerPct) || 0.5);
        const rawTrigger = side === 'BUY'
            ? entry * (1 + triggerPct / 100)
            : entry * (1 - triggerPct / 100);
        const c2cTriggerPrice = Math.round(rawTrigger * 100) / 100;

        const guard = {
            id,
            symbol: symbol.toUpperCase(),
            side,
            quantity: qty,
            entryPrice: entry,
            productType,
            maxLoss: maxLoss ? Number(maxLoss) : null,
            slPrice,
            initialSlPrice: slPrice,
            enableC2C: Boolean(enableC2C),
            c2cTriggerPct: triggerPct,
            c2cTriggerPrice,
            c2cActivated: false,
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
        logInfo('Registered Position Guard (SL & C2C)', {
            id,
            symbol: guard.symbol,
            entryPrice: guard.entryPrice,
            slPrice: guard.slPrice,
            maxLoss: guard.maxLoss,
            enableC2C: guard.enableC2C,
            c2cTriggerPrice: guard.c2cTriggerPrice
        });

        this.emit('guard:created', guard);
        return guard;
    }

    /**
     * Process incoming live tick from SmartStream
     */
    async onTick(symbolRef, tick) {
        if (!tick?.ltp || tick.ltp <= 0) return;
        const sym = (symbolRef?.symbol || symbolRef || '').toUpperCase();
        const ltp = Number(tick.ltp);

        for (const [id, guard] of this.activeGuards.entries()) {
            if (guard.symbol !== sym || guard.status !== 'ACTIVE') continue;

            guard.currentLtp = ltp;
            const diff = guard.side === 'BUY' ? (ltp - guard.entryPrice) : (guard.entryPrice - ltp);
            guard.currentPnl = diff * guard.quantity;

            if (guard.side === 'BUY') {
                guard.highestPriceSeen = Math.max(guard.highestPriceSeen, ltp);

                // 1. Cost-to-Cost (C2C) Activation
                if (guard.enableC2C && !guard.c2cActivated && ltp >= guard.c2cTriggerPrice) {
                    guard.c2cActivated = true;
                    // Move Stop Loss up to Entry Price (Cost-to-Cost)
                    guard.slPrice = guard.entryPrice;
                    logInfo(`[C2C ACTIVATED] ${guard.symbol} in profit. SL moved to entry ₹${guard.entryPrice}`, {
                        ltp,
                        trigger: guard.c2cTriggerPrice
                    });
                    this.emit('guard:c2c_activated', {
                        guardId: id,
                        symbol: guard.symbol,
                        entryPrice: guard.entryPrice,
                        ltp
                    });
                }

                // 2. Stop Loss or Cost-to-Cost Trigger Check
                if (guard.slPrice && ltp <= guard.slPrice) {
                    const reason = guard.c2cActivated ? 'COST_TO_COST_HIT' : 'STOP_LOSS_HIT';
                    logInfo(`[AUTO EXIT TRIGGERED] ${guard.symbol} hit ${reason} at ₹${ltp} (SL: ₹${guard.slPrice})`);
                    await this.executeAutoExit(guard, ltp, reason);
                }
            } else {
                // Short (SELL) position
                guard.lowestPriceSeen = Math.min(guard.lowestPriceSeen, ltp);

                // 1. Cost-to-Cost (C2C) Activation for Short
                if (guard.enableC2C && !guard.c2cActivated && ltp <= guard.c2cTriggerPrice) {
                    guard.c2cActivated = true;
                    guard.slPrice = guard.entryPrice;
                    logInfo(`[C2C ACTIVATED] Short ${guard.symbol} in profit. SL moved to entry ₹${guard.entryPrice}`, {
                        ltp,
                        trigger: guard.c2cTriggerPrice
                    });
                    this.emit('guard:c2c_activated', {
                        guardId: id,
                        symbol: guard.symbol,
                        entryPrice: guard.entryPrice,
                        ltp
                    });
                }

                // 2. Stop Loss or Cost-to-Cost Trigger Check for Short
                if (guard.slPrice && ltp >= guard.slPrice) {
                    const reason = guard.c2cActivated ? 'COST_TO_COST_HIT' : 'STOP_LOSS_HIT';
                    logInfo(`[AUTO EXIT TRIGGERED] Short ${guard.symbol} hit ${reason} at ₹${ltp} (SL: ₹${guard.slPrice})`);
                    await this.executeAutoExit(guard, ltp, reason);
                }
            }
        }
    }

    /**
     * Automatically square off the position at market price
     */
    async executeAutoExit(guard, exitPrice, reason) {
        guard.status = reason;
        guard.closedAt = Date.now();
        guard.exitPrice = exitPrice;
        guard.closeReason = reason;

        this.activeGuards.delete(guard.id);
        this.historyGuards.unshift({ ...guard });
        if (this.historyGuards.length > 50) this.historyGuards.pop();

        // Opposite side order to square off
        const exitSide = guard.side === 'BUY' ? 'SELL' : 'BUY';

        if (env.ENABLE_TRADING) {
            try {
                await this.sessionManager.getValidSession();
                const sdk = this.sessionManager.getSdk();
                const symRef = this.instrumentService.getBySymbol(guard.symbol);

                if (symRef) {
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

                    logInfo('Routing Auto-Exit Square Off Order to SmartAPI', orderParams);
                    const res = await sdk.placeOrder(orderParams);
                    logInfo('Auto-Exit Order Response', res);
                }
            } catch (err) {
                logError('Failed to route Auto-Exit order to SmartAPI', err);
            }
        } else {
            logInfo(`[SIMULATED AUTO-EXIT] ${guard.symbol} squared off at ₹${exitPrice} (${reason})`);
        }

        this.emit('guard:closed', {
            guardId: guard.id,
            symbol: guard.symbol,
            reason,
            exitPrice,
            pnl: (guard.side === 'BUY' ? exitPrice - guard.entryPrice : guard.entryPrice - exitPrice) * guard.quantity
        });
    }

    /**
     * Manually move SL to Entry Price (Cost-to-Cost) immediately
     */
    moveToCostToCost(guardId) {
        const guard = this.activeGuards.get(guardId);
        if (!guard || guard.status !== 'ACTIVE') return null;

        guard.c2cActivated = true;
        guard.slPrice = guard.entryPrice;
        this.emit('guard:c2c_activated', {
            guardId,
            symbol: guard.symbol,
            entryPrice: guard.entryPrice,
            ltp: guard.currentLtp
        });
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
        this.emit('guard:cancelled', { guardId });
        return true;
    }

    getAll() {
        return {
            active: Array.from(this.activeGuards.values()),
            history: this.historyGuards
        };
    }
}
