// Algo 2: the price at the moment it is switched on is the Initial, one for the call and one for the put. A side is
// bought when its own price goes above its Initial (green), and sold when the price is back at the Initial or below it.
// Green again: it buys again. A green that cannot be bought is only reported: the next buy waits until the price was back
// at the Initial. No side waits for the other one. The universal profit sells everything and ends the day.
// Switched off, or at 15:15, the open trades are sold.
// Every price here is a real traded price. Heikin-Ashi values are only drawn on its chart.
import { performance } from 'node:perf_hooks';
import { calculateOrderCharges, sumTradeLogCharges } from '../../../shared/charges.js';
import { logError, logInfo } from '../logger.js';
import { istClock } from '../services/istTime.js';
import { AlgoManager, upper } from './algoManager.js';
import { HA_HOLD_STRATEGY_ID } from './haHoldRuleStore.js';
import { legOptionType } from '../services/ruleContracts.js';
import { minuteOf } from './legTrades.js';

const MAX_ALERTS = 100;
const MAX_MISSES = 200;
// What keeps a side from buying for a while. A green in that time is over: it is not bought later at a higher price.
const STOPPED_TEXT = {
    RISK_LOCKED: 'The risk rules had stopped trading when the price went above the Initial',
    WAITING_BROKER_SYNC: 'The app was still checking the broker when the price went above the Initial'
};

const round2 = (value) => Math.round(value * 100) / 100;

/** What the user chose for a rule. Another choice starts with a new Initial. */
const choiceOf = ({ strikeSelection, tradingsymbol }) => (strikeSelection.enabled ? JSON.stringify(Object.entries(strikeSelection).sort()) : tradingsymbol);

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
        // leg key -> { price, at, contract, choice, down, over }: the Initial of a leg from the moment it is switched on
        // until it is switched off. `down`: the price was at or below the Initial, so going above it is a new green.
        // `over`: switched off while its trade was still being sold.
        this.initials = new Map();
        // leg key -> contract: switched on, but there was no live price of it yet. The first one is the Initial.
        this.waitingForPrice = new Map();
        // Today's greens that bought nothing: { at, legKey, symbol, price, text }, one per leg and minute, for the chart.
        this.misses = [];
    }

    extraState() {
        return { universalHit: this.universalHit, initials: Object.fromEntries(this.initials ?? []), misses: this.misses };
    }

    restoreDay(saved) {
        this.universalHit = saved?.universalHit ?? null;
        this.misses = saved?.misses ?? [];
        for (const [legKey, initial] of Object.entries(saved?.initials || {})) {
            const rule = this.ruleOfLeg(legKey);
            if (rule) this.setInitial(rule, legKey, initial);
        }
    }

    startDay() {
        this.universalHit = null;
        this.misses = [];
        for (const rule of this.ruleStore.rules) this.forgetInitials(rule);
    }

    // ---------------------------------------------------------------- the Initial

    /** The leg stays on this contract, also when the at-the-money strike moves. */
    setInitial(rule, legKey, initial) {
        const type = legOptionType(rule, legKey);
        this.initials.set(legKey, initial);
        if (type) this.contracts.pin(rule.id, type, initial.contract);
    }

    dropInitial(rule, legKey) {
        this.initials.delete(legKey);
        this.waitingForPrice.delete(legKey);
        for (const type of ['CE', 'PE']) {
            if (legKey === rule.id || legKey === `${rule.id}:${type}`) this.contracts.unpin(rule.id, type);
        }
    }

    /** Of all legs the rule can have, without those that hold a trade. */
    forgetInitials(rule, goesOn = () => false) {
        for (const legKey of [rule.id, `${rule.id}:CE`, `${rule.id}:PE`]) {
            if (!this.holdsPosition(legKey) && !goesOn(legKey)) this.dropInitial(rule, legKey);
        }
    }

    /** Switched on, resumed or saved with another strike: the price of this moment is the new Initial. Switched off: sells. */
    restartRule(rule, reason) {
        const active = this.isRuleActive(rule);
        const saved = reason === 'RULE_SAVED' && active;
        const legKeys = this.getLegKeys(rule);
        // The key of a rule with one side is also asked for a rule with two: it must not free the sides that go on.
        this.forgetInitials(rule, (legKey) => (legKeys.includes(legKey)
            ? saved && this.initials.get(legKey)?.choice === choiceOf(rule)
            : legKeys.some((key) => this.holdsPosition(key) || (saved && this.initials.get(key)?.choice === choiceOf(rule)))));
        if (!active) {
            for (const legKey of legKeys) {
                const initial = this.initials.get(legKey);
                if (initial) initial.over = true;
            }
        }
        void this.trades.save();
        super.restartRule(rule, reason);
        const next = active ? this.setInitials(rule) : Promise.all(legKeys.map((legKey) => this.sellSwitchedOff(rule, legKey)));
        next.catch((error) => logError('Algo 2 could not be switched', { ruleId: rule.id, error: error?.stack || error?.message }));
    }

    /**
     * Gives every free leg that may trade now its Initial: the last live price. The call and the put get their strikes
     * at the same moment and keep them, also when the at-the-money strike moves.
     */
    async setInitials(rule) {
        const needsOne = (legKey) => !this.initials.has(legKey) && !this.waitingForPrice.has(legKey)
            && this.legState(rule, legKey, this.minutesOfDay()) === 'SCANNING_GREEN_ENTRY';
        if (this.stopAll || !this.getLegKeys(rule).some(needsOne)) return;
        const found = rule.strikeSelection.enabled ? await this.contractsFor(rule) : null;
        // Saved again or deleted while its contracts were looked up.
        if (!this.ruleStore.rules.includes(rule)) return;
        const contractOf = (legKey) => (found ? found[legOptionType(rule, legKey)] : this.resolveInstrument(rule));
        const legKeys = this.getLegKeys(rule).filter((legKey) => needsOne(legKey) && contractOf(legKey));
        if (legKeys.length === 0) return;
        for (const legKey of legKeys) {
            const type = legOptionType(rule, legKey);
            const contract = contractOf(legKey);
            if (type) this.contracts.pin(rule.id, type, contract);
            const price = this.latestLtp(contract.symbol);
            if (price > 0) this.startLeg(rule, legKey, contract, price);
            else this.waitingForPrice.set(legKey, contract);
        }
        this.emitStatus();
    }

    /** From now on this leg is green above `price`. */
    startLeg(rule, legKey, { symbol, token, exchange, exchangeType, lotSize, optionType }, price) {
        this.waitingForPrice.delete(legKey);
        this.setInitial(rule, legKey, {
            price, at: Date.now(), choice: choiceOf(rule), down: true, contract: { symbol, token, exchange, exchangeType, lotSize, optionType }
        });
        logInfo(`ALGO2 INITIAL ${legKey} ${symbol} ltp=${price}`);
        void this.trades.save();
    }

    /** Switched off with an open trade: it is sold at once. The clock tries again until it is sold. */
    async sellSwitchedOff(rule, legKey) {
        if (this.isRuleActive(rule) || !this.trades.open.has(legKey)) return;
        await this.waitForPaperOrders([{ rule, order: this.exitLeg(rule, legKey, 'SWITCHED_OFF') }]);
    }

    /** The next buy needs a new green. */
    tradeOpened(rule, legKey) {
        const initial = this.initials.get(legKey);
        if (initial) initial.down = false;
        void this.trades.save();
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

    /** Green: the price goes above the Initial, the first time and after every sale. */
    entrySignal(rule, candle, tickMode, symbol, direction, trigger, legKey) {
        const initial = this.initials.get(legKey);
        if (!tickMode || !initial) return false;
        trigger.initial = initial.price;
        return initial.down && candle.close > initial.price;
    }

    /**
     * This green bought nothing, whatever the reason is: the screen says why and the chart gets a cross. It is not tried
     * again. The next buy waits until the price was back at the Initial.
     */
    greenMissed(legKey, symbol, at, price) {
        const initial = this.initials.get(legKey);
        // The price may have come back while the order was on its way.
        const now = this.latestLtp(symbol);
        if (initial) initial.down = now > 0 && now <= initial.price;
        this.trades.retryNow([legKey]);
        if (!this.misses.some((miss) => miss.legKey === legKey && minuteOf(miss.at) === minuteOf(at))) {
            this.misses.push({ at, legKey, symbol, price, text: this.trades.notes.get(legKey)?.text || '' });
            if (this.misses.length > MAX_MISSES) this.misses.shift();
        }
        void this.trades.save();
        this.emitStatus();
    }

    /** The side is green now. */
    async enterLeg(rule, legKey, order) {
        const at = Date.now();
        const { symbol } = order.contract;
        const price = this.latestLtp(symbol);
        const missed = () => this.greenMissed(legKey, symbol, at, price);
        const entry = await super.enterLeg(rule, legKey, order);
        if (entry.blocked) missed();
        else void entry.ended.then((trade) => { if (!trade) missed(); });
        return entry;
    }

    /** No entry waits for a candle. */
    usesCandleEntry() {
        return false;
    }

    /** One second of the clock: a rule that is on gets its Initials when trading begins, one that is off sells what is left. */
    async stepLeg(rule, legKey, nowMinutes) {
        await super.stepLeg(rule, legKey, nowMinutes);
        await this.sellSwitchedOff(rule, legKey);
    }

    newTrade(fillPrice, { legKey, price }) {
        return { initialPoint: this.initials.get(legKey)?.price ?? price };
    }

    // ---------------------------------------------------------------- when to sell

    /** Back at the Initial or below it. Every buy happens above it. */
    exitReason({ initialPoint }, price) {
        return price <= initialPoint ? 'INITIAL_STOP' : null;
    }

    tradeLevels(rule, entry) {
        if (!entry) return {};
        return { tradeId: entry.tradeId, initialPoint: entry.initialPoint, stopPrice: entry.initialPoint, targetPrice: null };
    }

    /** Every price of a contract comes here before its candles: all exits are decided here, also while buying is paused or halted. */
    async processTick(symbol, ltp, receivedAt, { tickReceivedPerf = null } = {}) {
        this.resetDayIfNeeded();
        const name = upper(symbol);
        for (const [legKey, contract] of this.waitingForPrice) {
            const rule = this.ruleOfLeg(legKey);
            if (contract.symbol !== name || !rule || this.legState(rule, legKey, this.minutesOfDay()) !== 'SCANNING_GREEN_ENTRY') continue;
            this.startLeg(rule, legKey, contract, ltp);
            this.emitStatus();
        }
        for (const [legKey, initial] of this.initials) {
            if (initial.contract.symbol !== name || this.holdsPosition(legKey)) continue;
            if (ltp <= initial.price) {
                if (initial.down) continue;
                initial.down = true;
                void this.trades.save();
            } else if (initial.down) {
                const text = this.stopAll
                    ? 'Trading was stopped (Global STOP ALL) when the price went above the Initial'
                    : STOPPED_TEXT[this.legState(this.ruleOfLeg(legKey), legKey, this.minutesOfDay())];
                if (!text) continue;
                this.trades.notBought(legKey, text);
                this.greenMissed(legKey, name, receivedAt, ltp);
            }
        }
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
            const reason = this.exitReason(entry, ltp);
            if (reason) orders.push({ rule, order: this.exitLeg(rule, legKey, reason, { price: ltp, candleTime: minuteOf(receivedAt), eventMeta }) });
        }
        await this.waitForPaperOrders(orders);
    }

    // ---------------------------------------------------------------- universal profit

    /** The money put into the trades of today: the biggest buy of each side. Buying a side again uses the same money. */
    investedToday() {
        const bySide = new Map();
        const add = (legKey, value) => bySide.set(legKey, Math.max(bySide.get(legKey) || 0, value));
        for (const { side, legKey, price, quantity } of this.trades.log) {
            if (side === 'BUY') add(legKey, price * quantity);
        }
        for (const [legKey, { entryPrice, quantity }] of this.trades.open) add(legKey, entryPrice * quantity);
        return round2(Array.from(bySide.values()).reduce((sum, value) => sum + value, 0));
    }

    /**
     * What all trades of Algo 2 together must earn today, after charges, in rupees. A goal in % is a part of the money
     * put into the trades. null: no goal, or nothing was bought yet.
     */
    universalTarget() {
        const { universal_profit_mode: mode, universal_profit_value: value } = this.ruleStore.getSettings().risk;
        if (!(value > 0)) return null;
        if (mode !== 'PERCENT') return value;
        const invested = this.investedToday();
        return invested > 0 ? round2((invested * value) / 100) : null;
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
        for (const { symbol, entryPrice, quantity } of this.trades.open.values()) {
            const price = prices[symbol] || Number(this.latestQuote(symbol)?.ltp) || 0;
            if (price > 0) {
                gross += (price - entryPrice) * quantity;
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
    tradeClosed(rule, legKey, reason) {
        const initial = this.initials.get(legKey);
        // Switched off, or another strike was chosen, while the trade was open.
        if (!this.isRuleActive(rule) || initial?.over || initial?.choice !== choiceOf(rule)) this.dropInitial(rule, legKey);
        // The price can be above the Initial again before the sale is filled: that is a new green.
        else if (reason === 'INITIAL_STOP') initial.down = true;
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
        for (const rule of this.ruleStore.rules) await this.setInitials(rule);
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
        void this.trades.save();
        this.updateAllRules('SETTINGS_SAVED');
        this.emitStatus();
        return this.getStatus();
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
        return {
            ok: true,
            strategyId: this.strategyId,
            ...super.getStatus(),
            alerts: this.alerts.slice(0, 30),
            universalProfit: {
                mode,
                value,
                targetRupees: this.universalTarget(),
                invested: this.investedToday(),
                dayPnl: netDayPnl,
                grossDayPnl,
                chargesPaid: charges,
                netDayPnl,
                realizedPnl: this.trades.realizedPnlToday,
                reached: this.universalHit,
                hit: this.universalHit
            },
            chargeRates: this.riskService.getChargeRates(),
            misses: this.misses,
            // leg key -> { price, at, symbol } of the legs that are on, for the screens
            initials: Object.fromEntries(Array.from(this.initials, ([legKey, { price, at, contract }]) => [legKey, { price, at, symbol: contract.symbol }])),
            settings
        };
    }

    sendStatus(status, lastEvent, riskReason) {
        this.emit('haHold:status', { type: 'haHold:status', ...status, lastEvent, riskReason });
    }
}
