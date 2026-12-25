// Algo 2 ("HA Hold"): buys when the contract's own one-minute candle is green, and holds the trade until a target, a
// stop, the universal profit or the square-off time closes it. Every price here is a real traded price. Heikin-Ashi
// values are only drawn on its chart.
import { performance } from 'node:perf_hooks';
import { calculateOrderCharges, sumTradeLogCharges } from '../../../shared/charges.js';
import { candleDirection } from '../../../shared/indicators/candleColor.js';
import { logInfo } from '../logger.js';
import { istClock } from '../services/istTime.js';
import { AlgoManager, requestError, upper, waitAtMost } from './algoManager.js';
import { getHaHoldWarnings, HA_HOLD_STRATEGY_ID } from './haHoldRuleStore.js';
import { minuteOf } from './legTrades.js';

const MAX_ALERTS = 100;
// How long the answer to "Enter now" and "Exit now" waits for the fill.
const ANSWER_WAIT_MS = 10_000;

const round2 = (value) => Math.round(value * 100) / 100;

export class HaHoldManager extends AlgoManager {
    constructor(options) {
        super({
            strategyId: HA_HOLD_STRATEGY_ID,
            tradePrefix: 'A2',
            stateFile: 'ha-hold-state.json',
            // Its stops belong to the strategy, so the stops of the risk rules leave its trades alone.
            manageOwnStops: true,
            allowSameContractAcrossStrategies: () => options.ruleStore.getSettings().allowSameContractAcrossStrategies,
            ...options
        });
        this.alerts = [];
        // The universal profit of the day once it was reached. Nothing is bought any more after that.
        this.universalHit = null;
    }

    extraState() {
        return { universalHit: this.universalHit };
    }

    restoreDay(saved) {
        this.universalHit = saved?.universalHit ?? null;
    }

    startDay() {
        this.universalHit = null;
    }

    lockedState(rule) {
        const state = super.lockedState(rule);
        return this.universalHit && state !== 'DISABLED' && state !== 'PAUSED' ? 'PROFIT_TARGET_DONE' : state;
    }

    /** Candles are only needed while a rule can buy or a trade is open. */
    signalIntervalsInUse() {
        const busy = this.trades.open.size > 0 || this.ruleStore.rules.some((rule) => this.isRuleActive(rule));
        return new Set(busy ? ['ONE_MINUTE'] : []);
    }

    // ---------------------------------------------------------------- when to buy

    /**
     * The contract's own one-minute candle is green: its close is more than the buffer above its open.
     * CANDLE_GREEN_TICK judges the forming candle at every price, CANDLE_GREEN_CLOSE the candle that has just closed.
     */
    entrySignal(rule, candle, tickMode, symbol, direction, trigger) {
        const { mode, tickBufferPoints } = rule.entryTrigger;
        if ((mode === 'CANDLE_GREEN_TICK') !== tickMode) return false;
        // The candle that closes at the start time belongs to the time before it.
        if (this.minutesOfDay(candle.time * 1000) < this.getScheduleMinutes(rule).start) return false;
        trigger.mode = mode;
        return candleDirection(candle, { chartType: 'candle', buffer: tickBufferPoints }) === 'green';
    }

    /** `initialPoint` is the initial cost: the real price of the fill. */
    newTrade(fillPrice) {
        return { initialPoint: fillPrice, highPrice: 0, ctcStop: null };
    }

    // ---------------------------------------------------------------- when to sell

    /** The prices at which a trade is sold, null where there is none. */
    exitLevels({ haHold: { initialStopEnabled, stopBufferPts, targetPts } }, { initialPoint, ctcStop }) {
        const initialStop = initialStopEnabled && stopBufferPts !== null ? round2(initialPoint - stopBufferPts) : null;
        return {
            target: targetPts > 0 ? round2(initialPoint + targetPts) : null,
            // Once there is a C2C stop, it is above the initial one.
            stop: ctcStop ?? initialStop
        };
    }

    exitReason(rule, entry, price) {
        const { target, stop } = this.exitLevels(rule, entry);
        if (target !== null && price >= target) return 'PROFIT_TARGET_HIT';
        if (stop !== null && price <= stop) return entry.ctcStop === null ? 'INITIAL_STOP' : 'CTC_COST_EXIT';
        return null;
    }

    tradeLevels(rule, entry) {
        if (!entry) return {};
        const { target, stop } = this.exitLevels(rule, entry);
        return { tradeId: entry.tradeId, initialPoint: entry.initialPoint, stopPrice: stop, targetPrice: target };
    }

    /**
     * C2C (cost to cost). Once the price was above the initial cost, the stop is at the cost. From `trigger` points
     * above it, the stop is `lock` points above the cost. The price that moves the stop never sells.
     */
    updateCtcStop(rule, legKey, entry, price = 0) {
        const { ctc_enabled: on, ctc_trigger_points: trigger, ctc_lock_points: lock } = this.ruleStore.getSettings().risk;
        // While C2C is off nothing is remembered, so switching it on never sells a trade that is below its cost.
        entry.highPrice = on ? Math.max(entry.highPrice, price) : 0;
        const { initialPoint, highPrice, symbol } = entry;
        const locked = trigger > 0 && highPrice >= round2(initialPoint + trigger);
        const stop = highPrice > initialPoint ? round2(initialPoint + (locked ? lock : 0)) : null;
        if (stop === entry.ctcStop) return;
        entry.ctcStop = stop;
        void this.trades.save();
        if (stop !== null) {
            this.emitDecision({
                action: 'CTC_ARMED', ruleId: rule.id, legKey, symbol, reason: `STOP_MOVED_TO_${stop}`, price: price || highPrice, ...this.tradeLevels(rule, entry)
            });
        }
        this.emitStatus();
    }

    /** Every price of a contract comes here before its candles: all exits are decided here, also while buying is paused or halted. */
    async processTick(symbol, ltp, receivedAt, { tickReceivedPerf = null } = {}) {
        this.resetDayIfNeeded();
        const name = upper(symbol);
        const held = Array.from(this.trades.open).filter(([, entry]) => entry.symbol === name);
        if (held.length === 0) return;
        const eventMeta = { kind: 'tick', receivedAt, receivedPerf: tickReceivedPerf, startedPerf: performance.now() };
        if (this.universalReached({ [name]: ltp })) {
            await this.sellAll(eventMeta);
            return;
        }
        const orders = [];
        for (const [legKey, entry] of held) {
            // The price that filled the buy order never sells.
            if (receivedAt <= entry.enteredAt || this.inFlightRules.has(legKey)) continue;
            const rule = this.ruleOfLeg(legKey);
            const reason = this.exitReason(rule, entry, ltp);
            if (reason) orders.push({ rule, order: this.exitLeg(rule, legKey, reason, { price: ltp, candleTime: minuteOf(receivedAt), eventMeta }) });
            else this.updateCtcStop(rule, legKey, entry, ltp);
        }
        await this.waitForPaperOrders(orders);
    }

    // ---------------------------------------------------------------- universal profit

    /** What all trades of Algo 2 together must earn today, after charges, in rupees. null: no goal. */
    universalTarget() {
        const { universal_profit_mode: mode, universal_profit_value: value } = this.ruleStore.getSettings().risk;
        if (!(value > 0)) return null;
        if (mode !== 'PERCENT') return value;
        const capital = this.riskService.getDayCapital();
        return capital > 0 ? round2((capital * value) / 100) : null;
    }

    /**
     * The result of the day: closed trades, and open ones as if they were sold at their last price. `complete` is
     * false while the price of an open trade is not known.
     */
    dayResult(prices = {}) {
        const rates = this.riskService.getChargeRates();
        let gross = this.trades.realizedPnlToday;
        let charges = sumTradeLogCharges(this.trades.log, rates);
        let complete = true;
        for (const { symbol, initialPoint, quantity } of this.trades.open.values()) {
            const price = prices[symbol] || Number(this.latestQuote(symbol)?.ltp) || 0;
            if (price > 0) {
                gross += (price - initialPoint) * quantity;
                charges += calculateOrderCharges({ side: 'SELL', price, quantity, rates }).total;
            } else {
                complete = false;
            }
        }
        return { grossDayPnl: round2(gross), charges: round2(charges), netDayPnl: round2(gross - charges), complete };
    }

    /** Is the goal of the day reached? It stays reached until the next day, or until the goal is changed. */
    universalReached(prices = {}) {
        if (this.universalHit) return true;
        const target = this.universalTarget();
        if (target === null) return false;
        const { grossDayPnl, charges, netDayPnl, complete } = this.dayResult(prices);
        if (!complete || netDayPnl < target) return false;
        const { universal_profit_mode: mode, universal_profit_value: value } = this.ruleStore.getSettings().risk;
        this.universalHit = { at: Date.now(), pnl: netDayPnl, grossPnl: grossDayPnl, charges, netPnl: netDayPnl, target, mode, value };
        void this.trades.save();
        this.emitDecision({
            action: 'UNIVERSAL_PROFIT_HIT', ruleId: null, legKey: null, symbol: null, price: null, reason: `NET_PNL_${netDayPnl}>=TARGET_${target}(gross=${grossDayPnl},chg=${charges})`
        });
        this.updateAllRules('UNIVERSAL_PROFIT');
        this.emitStatus({ type: 'UNIVERSAL_PROFIT' });
        return true;
    }

    /** A closed trade can be the one that reaches the goal. The open ones are sold with the next price or second. */
    tradeClosed() {
        this.universalReached();
    }

    /** Sells every open trade at the same time. What cannot be sold now is tried again with the next price or second. */
    async sellAll(eventMeta = null) {
        await this.waitForPaperOrders(Array.from(this.trades.open.keys(), (legKey) => {
            const rule = this.ruleOfLeg(legKey);
            return { rule, order: this.exitLeg(rule, legKey, 'HA_UNIVERSAL_PROFIT', { eventMeta }) };
        }));
    }

    async refreshScheduleStates() {
        await super.refreshScheduleStates();
        if (!this.stopAll && this.trades.open.size > 0 && this.universalReached()) await this.sellAll();
    }

    // ---------------------------------------------------------------- settings

    async saveSettings(patch) {
        const before = this.ruleStore.getSettings().risk;
        const { risk } = await this.ruleStore.saveSettings(patch);
        if (risk.universal_profit_mode !== before.universal_profit_mode || risk.universal_profit_value !== before.universal_profit_value) {
            this.universalHit = null;
            this.universalReached();
        }
        for (const [legKey, entry] of this.trades.open) this.updateCtcStop(this.ruleOfLeg(legKey), legKey, entry);
        void this.trades.save();
        this.updateAllRules('SETTINGS_SAVED');
        this.emitStatus();
        return this.getStatus();
    }

    // ---------------------------------------------------------------- "Enter now" and "Exit now"

    /** Why "Enter now" cannot buy, for the state of the leg. */
    whyNotNow(rule, state) {
        const { startTime, noNewEntryAfter } = rule.schedule;
        const outsideWindow = `This rule buys only from ${startTime} to ${noNewEntryAfter}.`;
        return {
            IN_POSITION: 'This leg already has an open trade.',
            ENTERING: 'A buy order of this leg is on its way.',
            EXITING: 'This leg is being sold.',
            DISABLED: this.isMasterEnabled() ? 'This rule is switched off.' : 'Algo 2 is switched off.',
            PAUSED: 'Buying is paused after Exit All. Press Resume first.',
            RISK_LOCKED: `Trading is halted by the risk rules (${this.riskService.haltReason}).`,
            WAITING_BROKER_SYNC: 'The app is still comparing its trades with the broker. Try again in a few seconds.',
            PROFIT_TARGET_DONE: 'The universal profit of today is reached, so Algo 2 buys nothing more today.',
            MAX_TRADES_DONE: `This rule has made its ${rule.maxEntriesPerDay} trade(s) of today.`,
            WAITING_FOR_START_TIME: outsideWindow,
            NO_NEW_ENTRIES: outsideWindow,
            SQUARED_OFF: outsideWindow
        }[state];
    }

    /**
     * Buys at once instead of waiting for a green candle. All limits of the rule count, except the re-entry delay.
     * Resolves to { status: 'FILLED' | 'PARTIAL' | 'WAITING' | 'REJECTED', symbol, quantity, price, orderId, error }.
     */
    async manualStartEntry(ruleId, { optionType = null } = {}) {
        this.resetDayIfNeeded();
        const rule = this.ruleStore.rules.find(({ id }) => id === ruleId);
        if (!rule) throw requestError(404, 'This rule is not saved yet. Save it first.');
        const legKey = this.isDualLegRule(rule) ? `${rule.id}:${optionType === 'PE' ? 'PE' : 'CE'}` : rule.id;
        const contract = await this.contractOfLeg(rule, legKey);
        const refused = (error) => ({ status: 'REJECTED', symbol: contract?.symbol || null, error });
        const state = this.legState(rule, legKey, this.minutesOfDay());
        if (state !== 'SCANNING_GREEN_ENTRY') return refused(this.whyNotNow(rule, state));
        if (!contract) return refused(this.noContractText(rule, legKey));

        const order = await this.enterLeg(rule, legKey, { contract, reason: 'MANUAL_ENTRY' });
        if (order.blocked) return refused(order.error);
        const answer = { symbol: contract.symbol, quantity: order.quantity, orderId: order.sent.orderId };
        const entry = await waitAtMost(order.ended, ANSWER_WAIT_MS);
        if (entry === undefined) return { ...answer, status: 'WAITING' };
        if (entry === null) return refused(this.trades.notes.get(legKey)?.text);
        return { ...answer, status: entry.quantity < order.quantity ? 'PARTIAL' : 'FILLED', quantity: entry.quantity, price: entry.entryPrice };
    }

    /** Sells one open trade at once. The answer has the same shape. */
    async manualExitLeg(legKey) {
        const symbol = this.trades.open.get(legKey)?.symbol || null;
        const refused = (error) => ({ status: 'REJECTED', symbol, error });
        if (!symbol) return refused('This leg has no open trade.');
        const exit = await this.exitLeg(this.ruleOfLeg(legKey), legKey, 'MANUAL_EXIT');
        if (!exit) return refused('It is being sold already, or no order can be sent at this moment. Try again in a few seconds.');
        const answer = { symbol, quantity: exit.quantity, orderId: exit.sent.orderId };
        const outcome = await waitAtMost(exit.ended, ANSWER_WAIT_MS);
        if (!outcome) return { ...answer, status: 'WAITING' };
        if (!(outcome.filledQty > 0)) return refused(`Nothing was sold (${outcome.text || outcome.reason}). The trade is still open.`);
        return { ...answer, status: outcome.filledQty < exit.quantity ? 'PARTIAL' : 'FILLED', quantity: outcome.filledQty, price: outcome.avgPrice };
    }

    // ---------------------------------------------------------------- log & status

    emitAlert(code, message, meta = {}) {
        super.emitAlert(code, message, meta);
        this.alerts.unshift({ at: Date.now(), istTime: istClock(), strategyId: this.strategyId, code, message, ...meta });
        this.alerts.length = Math.min(this.alerts.length, MAX_ALERTS);
    }

    logDecision(event) {
        const { action, legKey, symbol, price, reason, text } = event;
        // A candle that may not buy yet is only for replays.
        if ((action === 'SKIP' || action === 'BLOCKED') && !text) return;
        logInfo(`ALGO2 ${action} ${legKey || ''} ${symbol || ''} ltp=${price ?? '-'} reason=${reason}${text ? ` (${text})` : ''}`, event);
    }

    getStatus() {
        const settings = this.ruleStore.getSettings();
        const { universal_profit_mode: mode, universal_profit_value: value } = settings.risk;
        const { grossDayPnl, charges, netDayPnl } = this.dayResult();
        const warningsByRule = {};
        for (const rule of this.ruleStore.rules) {
            const warnings = getHaHoldWarnings(rule);
            if (warnings.length > 0) warningsByRule[rule.id] = warnings;
        }
        return {
            ok: true,
            strategyId: this.strategyId,
            ...super.getStatus(),
            alerts: this.alerts.slice(0, 30),
            warningsByRule,
            universalProfit: {
                mode,
                value,
                targetRupees: this.universalTarget(),
                capital: (mode === 'PERCENT' && this.riskService.getDayCapital()) || null,
                dayPnl: netDayPnl,
                grossDayPnl,
                chargesPaid: charges,
                netDayPnl,
                realizedPnl: this.trades.realizedPnlToday,
                reached: this.universalHit,
                hit: this.universalHit
            },
            chargeRates: this.riskService.getChargeRates(),
            settings
        };
    }

    sendStatus(status, lastEvent, riskReason) {
        this.emit('haHold:status', { type: 'haHold:status', ...status, lastEvent, riskReason });
    }
}
