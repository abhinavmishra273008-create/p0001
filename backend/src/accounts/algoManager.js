// What Algo 1 and Algo 2 have in common: rules with one leg, or with two (the CE and the PE side of a strike rule),
// their contracts, switches, times and past candles, the way of a price through them, and the orders of the legs.
// When to buy and when to sell is decided in the algos themselves (signalManager.js and haHoldManager.js).
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { heikinAshiBars, priceChartBars } from '../../../shared/indicators/chartTypes.js';
import { logError, logWarn } from '../logger.js';
import { istDayKey, istMinutes } from '../services/istTime.js';
import { legOptionType, RuleContracts } from '../services/ruleContracts.js';
import { readsSpotCandles } from './algoRuleStore.js';
import { evaluateIndicatorState } from './indicatorEvaluator.js';
import { LegTrades } from './legTrades.js';
import { minutesOf } from './ruleSchedule.js';

const HOLDERS = { algo1: 'Algo 1 (or it was bought by hand)', haHold: 'Algo 2' };

// A CE+PE rule shows the first of these states that one of its legs has.
const PAIR_STATES = [
    'IN_POSITION', 'ENTERING', 'EXITING', 'PAUSED', 'RISK_LOCKED', 'WAITING_BROKER_SYNC', 'SCANNING_GREEN_ENTRY',
    'SQUARED_OFF', 'NO_NEW_ENTRIES', 'PROFIT_TARGET_DONE', 'WAITING_FOR_START_TIME', 'MAX_TRADES_DONE', 'DISABLED'
];

// Look-ups that fail for a moment only: a rule is saved although its strike cannot be chosen yet.
const PASSING_LOOK_UP_ERRORS = new Set(['NO_SPOT', 'FAILED']);

// Past candles the signal series should hold before its indicators match the chart's
// (EMA / RSI / Supertrend need a long run-in), and how often a failed load is retried.
const HISTORY_MIN_BARS = 200;
const HISTORY_RETRY_MS = 30_000;

export const upper = (symbol) => String(symbol || '').trim().toUpperCase();
export const requestError = (statusCode, message) => Object.assign(new Error(message), { statusCode });

/** The bar a decision was made on, for logs and replays. */
export const barOf = (candle) => candle && (({ time, open, high, low, close, volume }) => ({ time, open, high, low, close, volume: volume ?? 0 }))(candle);

/** Wait for `promise`, but never longer than `ms` (a slow broker must not hold a candle close). */
export function waitAtMost(promise, ms) {
    let timer;
    return Promise.race([
        promise.catch(() => {}),
        new Promise((resolve) => { timer = setTimeout(resolve, ms); timer.unref?.(); })
    ]).finally(() => clearTimeout(timer));
}

/** The times of an event as the execution timeline wants them. */
function timingOf(eventMeta, conditionMatchedAt, conditionMatchedPerf) {
    return {
        triggerSetAt: eventMeta?.boundaryMs ?? null,
        tickReceivedAt: eventMeta?.receivedAt ?? conditionMatchedAt,
        tickReceivedPerf: eventMeta?.receivedPerf ?? eventMeta?.startedPerf ?? null,
        conditionMatchedAt,
        conditionMatchedPerf
    };
}

/** How long an order took: from its price tick, from the end of its candle and from the start of the check, in ms. */
function orderDelays(eventMeta, { orderSentAt, orderSentPerf }) {
    const since = (from) => (orderSentAt && from != null ? orderSentAt - Number(from) : null);
    return {
        latencyMs: eventMeta?.receivedAt != null && orderSentAt ? Math.max(0, since(eventMeta.receivedAt)) : null,
        afterBoundaryMs: since(eventMeta?.boundaryMs),
        processingMs: orderSentPerf && eventMeta?.startedPerf != null ? Number((orderSentPerf - eventMeta.startedPerf).toFixed(2)) : null
    };
}

/**
 * An algo says when to buy and when to sell:
 *   entrySignal(rule, candle, tickMode, symbol, direction, trigger, legKey)   does its entry rule fire on this candle?
 *   tryLegExit(check)                    sells an open trade on a candle event if a rule says so
 *   sendStatus(event, riskReason)        tells the screens
 *   logDecision(decision)                writes an entry, an exit or a skipped entry to the log
 * and has more functions below where it differs.
 *
 * Events: 'algo:decision' (every entry, exit and skipped entry, with what it was based on), 'algo:transition'
 * (a leg changed its state) and 'trade:recorded' (a new line of the trade list).
 */
export class AlgoManager extends EventEmitter {
    /**
     * @param {string} opts.tradePrefix trade ids start with it
     * @param {string} opts.stateFile name of the file with the trades, next to the rule file
     * @param {boolean} [opts.manageOwnStops] the algo watches the stops of its trades itself
     * @param {number[]} [opts.refusedPausesMs] see LegTrades
     * @param {() => boolean} opts.allowSameContractAcrossStrategies may both algos hold the same contract?
     */
    constructor({
        strategyId,
        tradePrefix,
        stateFile,
        manageOwnStops = false,
        refusedPausesMs,
        allowSameContractAcrossStrategies,
        accountManager,
        primaryRouter,
        instrumentService,
        getLatestTicks,
        riskService,
        ruleStore,
        indicatorStore = null,
        candleAggregator = null,
        historicalCandleService = null,
        optionChainService = null,
        subscribeSymbol = null,
        timelineTracker = null
    }) {
        super();
        Object.assign(this, {
            strategyId,
            allowSameContractAcrossStrategies,
            accountManager,
            primaryRouter,
            instrumentService,
            getLatestTicks,
            riskService,
            ruleStore,
            indicatorStore,
            candleAggregator,
            historicalCandleService,
            subscribeSymbol
        });
        this.stopAll = false;
        this.startupSynced = true;
        // Leg key (and the id of a CE+PE rule) -> what the screens show. See legState().
        this.ruleStates = new Map();
        this.stateChanges = 0;
        this.stateChangesSent = 0;
        // Legs with an order on its way.
        this.inFlightRules = new Set();
        // Candle-close checks that arrived while that leg had an order in flight; run on release.
        this.deferredCloseChecks = new Map();
        this.lastFilterBlock = new Map();
        // legKey -> last SKIP decision key, so a skip is reported once per candle, not per tick.
        this.lastSkipDecision = new Map();
        // `${symbol}:${timeframe}` -> { at, day, ok, promise }: past-candle loads for signal series.
        this.historyWarmState = new Map();
        this.scheduleClock = null;
        this.dayKey = istDayKey();
        this.lastStatusBroadcast = 0;
        this.statusThrottleMs = 500;
        this.contracts = new RuleContracts({ instrumentService, optionChainService, getLatestTicks });
        // Open trades, today's trade list and counters, and the orders of the legs.
        this.trades = new LegTrades({
            strategyId,
            tradePrefix,
            filePath: path.join(path.dirname(ruleStore.filePath), stateFile),
            manageOwnStops,
            refusedPausesMs,
            accountManager,
            primaryRouter,
            riskService,
            timelineTracker,
            candleTimeOf: (legKey) => this.activeSignalCandleTime(legKey),
            extraState: () => this.extraState(),
            onRow: (row) => this.emit('trade:recorded', row),
            onAlert: (code, message, meta) => this.emitAlert(code, message, meta)
        });
    }

    // ---------------------------------------------------------------- where the algos differ

    /** What an algo saves besides its trades, and what it takes from the saved state of today (null when there is none). */
    extraState() {
        return {};
    }

    restoreDay() {}

    /** A new day: forget what counted for the old one. */
    startDay() {}

    ruleSaved() {}

    /** More fields of a new trade. */
    newTrade() {
        return {};
    }

    tradeOpened() {}

    tradeClosed() {}

    /** The levels of a trade, for the decision log. */
    tradeLevels() {
        return {};
    }

    /** The entry rule does not fire on this event. */
    noEntrySignal() {}

    tryLegExit() {
        return null;
    }

    /** Does an entry wait for a candle? If not, the clock starts it. */
    usesCandleEntry() {
        return true;
    }

    /** Does a rule read candles at all? */
    usesCandles() {
        return true;
    }

    /** Entry decisions that read many past bars. */
    entryNeedsHistory(rule) {
        return this.hasEntryFilters(rule);
    }

    /** The same for entries and exits. */
    needsMultiBarHistory(rule) {
        return this.hasEntryFilters(rule);
    }

    /** The candle stream a rule listens to. */
    signalInterval(rule) {
        return rule.timeframe;
    }

    /** Direction a leg trades the signal candles in. */
    legDirection() {
        return 'BULLISH';
    }

    reentryDelayMs(rule) {
        return (Number(rule.reentryDelaySec) || 0) * 1000;
    }

    emitAlert(code, message, meta = {}) {
        this.riskService.record(code, message, { strategyId: this.strategyId, ...meta });
    }

    // ---------------------------------------------------------------- start

    async init() {
        await this.ruleStore.load();
        this.restoreDay(await this.trades.load(this.dayKey));
        this.trades.matchPositions((legKey) => Boolean(this.ruleOfLeg(legKey)));
        for (const rule of this.ruleStore.rules) {
            this.updateRule(rule, 'INIT');
            this.prepare(rule);
        }
        this.riskService.on('risk:exit', (event) => this.handleRiskExit(event));
        this.riskService.on('risk:locked', (event) => this.handleRiskLocked(event));
        this.riskService.on('risk:unlocked', () => this.handleRiskUnlocked());
        this.riskService.on('risk:settings_updated', () => this.emitStatus());
        this.emitStatus();
    }

    // ---------------------------------------------------------------- rules & legs

    isMasterEnabled() {
        return this.ruleStore.masterEnabled !== false;
    }

    /** A rule buys only while the master switch AND its own switch are on. */
    isRuleActive(rule) {
        return Boolean(rule?.enabled) && this.isMasterEnabled();
    }

    isEntriesPaused() {
        return Boolean(this.ruleStore.entriesPaused);
    }

    isDualLegRule(rule) {
        return Boolean(rule?.strikeSelection?.enabled && rule.strikeSelection.optionType === 'BOTH');
    }

    getLegKeys(rule) {
        return this.isDualLegRule(rule) ? [`${rule.id}:CE`, `${rule.id}:PE`] : [rule.id];
    }

    /** The rule a leg belongs to. A leg with a trade or an order always has one: see keepOpenLegs(). */
    ruleOfLeg(legKey) {
        return this.ruleStore.rules.find((rule) => this.getLegKeys(rule).includes(legKey)) || null;
    }

    /** The leg has an open trade, or an order that opens or closes one. */
    holdsPosition(legKey) {
        return this.trades.open.has(legKey) || this.inFlightRules.has(legKey);
    }

    /** The account a rule trades in, null for the main one. */
    accountOf(rule) {
        return rule.accountId && this.accountManager.accounts.has(rule.accountId) ? rule.accountId : null;
    }

    getScheduleMinutes({ schedule }) {
        const noEntry = minutesOf(schedule.noNewEntryAfter);
        const squareOff = minutesOf(schedule.squareOffTime);
        return {
            start: minutesOf(schedule.startTime),
            noEntry,
            // "Square off open trades at end time" (Algo 2): sell already when new entries stop
            squareOff: schedule.squareOffAtEndTime === true ? Math.min(noEntry, squareOff) : squareOff
        };
    }

    maxEntriesReached(rule, legKey) {
        const max = Number(rule.maxEntriesPerDay) || 0;
        return max > 0 && (this.trades.entriesToday.get(legKey) || 0) >= max;
    }

    /**
     * Why this leg may not buy now, or null. MAX_ENTRIES: daily limit; ENTRY_PAUSE: the last try bought nothing
     * (LegTrades.notes says why); REENTRY_DELAY: the rule's delay since the last exit; SAME_CANDLE: the last exit was on
     * this signal candle and allowSameCandleReentry is off.
     */
    reentryBlockReason(rule, legKey, candleTime = null, nowMs = Date.now()) {
        if (this.maxEntriesReached(rule, legKey)) return 'MAX_ENTRIES';
        if (this.trades.isPausing(legKey, nowMs)) return 'ENTRY_PAUSE';
        if (nowMs - (this.trades.lastExitAt.get(legKey) || 0) < this.reentryDelayMs(rule)) return 'REENTRY_DELAY';
        if (candleTime !== null && !rule.allowSameCandleReentry && this.trades.lastExitedCandleTime.get(legKey) >= candleTime) return 'SAME_CANDLE';
        return null;
    }

    // ---------------------------------------------------------------- what the legs do now

    /** What keeps a rule from buying, whatever the time is: the state its free legs show, or null. */
    lockedState(rule) {
        if (!this.isRuleActive(rule)) return 'DISABLED';
        if (this.isEntriesPaused()) return 'PAUSED';
        if (!this.riskService.canTrade()) return 'RISK_LOCKED';
        return this.startupSynced ? null : 'WAITING_BROKER_SYNC';
    }

    /**
     * What a leg does now. It is worked out new every time from the switches, the clock and the trades, so nothing can
     * get stuck. Only a leg that is SCANNING_GREEN_ENTRY may buy.
     */
    legState(rule, legKey, nowMinutes) {
        if (this.trades.open.has(legKey)) return this.inFlightRules.has(legKey) ? 'EXITING' : 'IN_POSITION';
        if (this.inFlightRules.has(legKey)) return 'ENTERING';
        const locked = this.lockedState(rule);
        if (locked) return locked;
        const { start, noEntry, squareOff } = this.getScheduleMinutes(rule);
        if (nowMinutes >= squareOff) return 'SQUARED_OFF';
        if (this.maxEntriesReached(rule, legKey)) return 'MAX_TRADES_DONE';
        if (nowMinutes < start) return 'WAITING_FOR_START_TIME';
        return nowMinutes >= noEntry ? 'NO_NEW_ENTRIES' : 'SCANNING_GREEN_ENTRY';
    }

    /** May this leg buy at this moment? `rule` may have been saved again or deleted since the caller read it. */
    mayBuyNow(rule, legKey) {
        return this.ruleStore.rules.includes(rule)
            && this.legState(rule, legKey, this.minutesOfDay()) === 'SCANNING_GREEN_ENTRY'
            && !this.reentryBlockReason(rule, legKey);
    }

    /** Changes a shown state and reports it (with why) for logs and replays. */
    setState(key, state, reason) {
        const from = this.ruleStates.get(key) ?? null;
        if (from === state) return false;
        this.ruleStates.set(key, state);
        this.stateChanges += 1;
        this.emit('algo:transition', { at: Date.now(), legKey: key, from, to: state, reason });
        return true;
    }

    /** Brings the shown state of these legs up to date. */
    updateLegs(rule, legKeys, reason, nowMinutes = this.minutesOfDay()) {
        const changed = legKeys.filter((legKey) => this.setState(legKey, this.legState(rule, legKey, nowMinutes), reason));
        if (changed.length === 0 || !this.isDualLegRule(rule)) return;
        const states = this.getLegKeys(rule).map((legKey) => this.ruleStates.get(legKey));
        this.setState(rule.id, PAIR_STATES.find((state) => states.includes(state)), 'AGGREGATE');
    }

    updateRule(rule, reason, nowMinutes) {
        this.updateLegs(rule, this.getLegKeys(rule), reason, nowMinutes);
    }

    updateAllRules(reason, nowMinutes) {
        for (const rule of this.ruleStore.rules) this.updateRule(rule, reason, nowMinutes);
    }

    /** The rule was saved, or trading goes on: its legs may try again at once. */
    restartRule(rule, reason) {
        const legKeys = this.getLegKeys(rule);
        this.trades.clearNotes(legKeys);
        for (const legKey of legKeys) this.trades.lastExitedCandleTime.delete(legKey);
        this.updateRule(rule, reason);
        this.prepare(rule);
    }

    // ---------------------------------------------------------------- switches

    setStopAll(value) {
        this.stopAll = Boolean(value);
        this.emitStatus();
        return this.stopAll;
    }

    /** Not ready: the open positions of the broker were not compared yet after the start. */
    setStartupSynced(ready) {
        this.startupSynced = Boolean(ready);
        this.updateAllRules('STARTUP_SYNC');
        this.emitStatus();
        return this.startupSynced;
    }

    /** Exit All: nothing is bought until somebody presses Resume, also after a restart. Exits go on. */
    async pauseEntries(reason = 'MANUAL_EXIT_ALL') {
        await this.ruleStore.setEntriesPaused(true, reason);
        this.updateAllRules(`PAUSED:${reason}`);
        this.emitStatus({ type: 'PAUSED', reason });
        return this.getStatus();
    }

    async resumeEntries() {
        await this.ruleStore.setEntriesPaused(false);
        for (const rule of this.ruleStore.rules) this.restartRule(rule, 'RESUMED');
        this.emitStatus({ type: 'RESUMED' });
        return this.getStatus();
    }

    /** The master switch never changes the switch of a rule. */
    async setMasterEnabled(enabled) {
        const { rules } = this.ruleStore;
        if (enabled && !rules.some((rule) => rule.tradingsymbol || rule.strikeSelection?.enabled)) {
            throw requestError(400, 'There is no rule yet. Choose a symbol or an option strike, save the rule, and then switch the automation on.');
        }
        await this.ruleStore.setMasterEnabled(Boolean(enabled));
        for (const rule of rules) this.restartRule(rule, 'MASTER_SWITCH');
        this.emitStatus();
        return this.getStatus();
    }

    /** Refuse a change that would leave an open trade without its rule. */
    keepOpenLegs(ruleId, legKeys, message) {
        const lost = [ruleId, `${ruleId}:CE`, `${ruleId}:PE`].find((key) => !legKeys.includes(key) && this.holdsPosition(key));
        if (lost) throw requestError(409, message(this.trades.open.get(lost)?.symbol || `an order of ${lost}`));
    }

    async saveRule(rule) {
        const wanted = this.ruleStore.normalizeRule(rule);
        // The contract of the moment, for the screens. An active rule looks it up again all the time.
        const current = {};
        if (wanted.strikeSelection.enabled) {
            const found = await this.contracts.find(wanted.strikeSelection);
            const problem = Object.values(found.errors).find(({ code }) => !PASSING_LOOK_UP_ERRORS.has(code));
            // A rule that is off can always be saved: how else could it be switched off?
            if (problem && wanted.enabled) throw requestError(400, problem.error);
            current.resolvedContracts = { CE: found.CE, PE: found.PE };
            current.contract = found.CE || found.PE;
        } else {
            current.contract = this.resolveInstrument(wanted);
            if (!current.contract && wanted.enabled) {
                throw requestError(400, wanted.tradingsymbol
                    ? `Symbol not found: ${wanted.tradingsymbol}`
                    : 'Choose a trading symbol or an option strike before you switch the rule on.');
            }
        }
        const { contract, resolvedContracts } = current;
        const legKeys = this.getLegKeys(wanted);
        // From this check until the rule is stored nothing else can run, so no order can start in between.
        this.keepOpenLegs(wanted.id, legKeys, (what) => `${what} is still open. Close it before you change which side this rule trades.`);
        const saved = await this.ruleStore.saveRule({
            ...rule,
            resolvedContracts,
            ...(contract ? { tradingsymbol: contract.symbol, symboltoken: contract.token, exchange: contract.exchange } : {})
        });
        this.contracts.forget(saved.id);
        // The rule may have changed between one leg and two.
        for (const key of [saved.id, `${saved.id}:CE`, `${saved.id}:PE`]) {
            if (!legKeys.includes(key)) this.ruleStates.delete(key);
        }
        this.ruleSaved(saved);
        this.restartRule(saved, 'RULE_SAVED');
        this.emitStatus();
        return saved;
    }

    async deleteRule(id) {
        this.keepOpenLegs(id, [], (what) => `Cannot delete the rule "${id}" while ${what} is open. Close it first.`);
        await this.ruleStore.deleteRule(id);
        const legKeys = [id, `${id}:CE`, `${id}:PE`];
        for (const key of legKeys) this.ruleStates.delete(key);
        this.trades.forget(legKeys);
        this.contracts.forget(id);
        this.emitStatus();
        return this.getStatus();
    }

    // ---------------------------------------------------------------- instruments

    resolveInstrument({ tradingsymbol = '', symboltoken = '', exchange = 'NSE' } = {}) {
        return (symboltoken && this.instrumentService.getByExchangeToken(exchange, symboltoken))
            || (tradingsymbol && this.instrumentService.getBySymbol(tradingsymbol))
            || null;
    }

    getSpotInstrumentForUnderlying(underlying = 'NIFTY') {
        return this.contracts.spotInstrument(underlying);
    }

    /** The last quote of a contract, null when there was none yet. */
    latestQuote(symbol) {
        return this.getLatestTicks()[symbol]?.tick || null;
    }

    /** Its last price, 0 when nothing of it was seen for 10 seconds. */
    latestLtp(symbol) {
        const record = this.getLatestTicks()[symbol];
        return record && !record.stale ? Number(record.tick?.ltp) || 0 : 0;
    }

    /** The contract a strike selection picks now (the preview on the rule form asks this). */
    resolveStrikeForRule(rule) {
        return this.contracts.lookUp(rule.strikeSelection, rule.strikeSelection.optionType === 'PE' ? 'PE' : 'CE');
    }

    /** The contracts the legs of a strike rule would buy now: { CE, PE }, null where there is none. */
    async contractsFor(rule) {
        const before = this.contracts.known(rule.id);
        const found = await this.contracts.forRule(rule);
        if (found !== before) {
            // The at-the-money strike moves with the index: subscribe the new contracts.
            for (const type of ['CE', 'PE']) {
                if (found[type] && found[type].symbol !== before?.[type]?.symbol) void this.subscribe(found[type]);
            }
        }
        return found;
    }

    /** The contract a leg would buy now, null when it cannot be chosen (noContractText() says why). */
    async contractOfLeg(rule, legKey) {
        if (!rule.strikeSelection?.enabled) return this.resolveInstrument(rule);
        return (await this.contractsFor(rule))[legOptionType(rule, legKey)];
    }

    noContractText(rule, legKey) {
        return this.contracts.known(rule.id)?.errors[legOptionType(rule, legKey)]?.error || `Symbol not found: ${rule.tradingsymbol}`;
    }

    /** The instrument whose candles a leg is judged on: the index, the contract it holds, or the one it would buy. */
    getSignalSourceInstrument(rule, legKey = rule.id) {
        if (readsSpotCandles(rule)) return this.contracts.spotInstrument(rule.strikeSelection.underlying);
        const held = this.trades.open.get(legKey);
        if (held) return held;
        if (rule.strikeSelection?.enabled) return this.contracts.known(rule.id)?.[legOptionType(rule, legKey)] || null;
        return this.resolveInstrument(rule);
    }

    /** Time of the forming candle a leg is judged on right now. */
    activeSignalCandleTime(legKey) {
        const rule = this.ruleOfLeg(legKey);
        const symbol = rule && this.getSignalSourceInstrument(rule, legKey)?.symbol;
        return (symbol && this.candleAggregator?.getActiveCandle?.(symbol, rule.timeframe)?.time) || null;
    }

    async subscribe(instrument) {
        try {
            await this.subscribeSymbol?.(instrument);
        } catch (error) {
            logWarn(`Live prices of ${instrument.symbol} could not be subscribed`, { error: error?.message });
        }
    }

    /**
     * Every instrument automation needs live ticks for: signal and trade
     * instruments of active rules, the underlying spot of strike rules (ATM
     * tracking) and every open automated position. The server keeps these
     * subscribed even when no chart or watchlist row shows them.
     */
    getRequiredInstruments() {
        const needed = [...this.trades.open.values()];
        for (const rule of this.ruleStore.rules) {
            const legKeys = this.getLegKeys(rule);
            // A rule that was switched off still watches its open trades.
            if (!this.isRuleActive(rule) && !legKeys.some((legKey) => this.trades.open.has(legKey))) continue;
            needed.push(...legKeys.map((legKey) => this.getSignalSourceInstrument(rule, legKey)));
            if (rule.strikeSelection?.enabled) {
                const found = this.contracts.known(rule.id);
                needed.push(this.contracts.spotInstrument(rule.strikeSelection.underlying), found?.CE, found?.PE);
            }
        }
        return Array.from(new Map(needed.filter(Boolean).map((inst) => [inst.symbol, {
            symbol: inst.symbol, token: String(inst.token || ''), exchange: inst.exchange || '', exchangeType: inst.exchangeType
        }])).values());
    }

    /** Gets everything a rule needs before it trades, in the background. */
    prepare(rule) {
        if (!this.isRuleActive(rule) || this.isEntriesPaused()) return;
        this.prepareRuleData(rule).catch((error) => logError(`The data of rule "${rule.id}" could not be prepared`, { error: error?.stack || error?.message }));
    }

    /** Subscribe what a rule reads and trades, and load the past candles it is judged on. */
    async prepareRuleData(rule) {
        const strike = Boolean(rule.strikeSelection?.enabled);
        if (strike) {
            // ATM tracking needs the live price of every underlying, not only of those in the watchlist.
            const spot = this.contracts.spotInstrument(rule.strikeSelection.underlying);
            if (spot) await this.subscribe(spot);
            await this.contractsFor(rule);
        }
        const signals = this.getLegKeys(rule).map((legKey) => this.getSignalSourceInstrument(rule, legKey)).filter(Boolean);
        if (!strike) await Promise.all(signals.map((instrument) => this.subscribe(instrument)));
        // Entry filters and brick charts (Renko / Line Break / P&F) need past candles even when
        // the rule itself enters at the start time, or the first checks would have no values.
        if (!this.usesCandles(rule) && !this.hasEntryFilters(rule)) return;
        for (const instrument of new Set(signals)) {
            // Live ticks still aggregate candles if this fails; candle closes retry it.
            await this.ensureSignalHistory(instrument, rule.timeframe, { allowBroker: this.needsMultiBarHistory(rule), waitMs: 60_000 });
        }
    }

    // ---------------------------------------------------------------- candles

    hasEntryFilters(rule) {
        return (rule.entryFilters || []).some((filter) => filter.indicator && filter.enabled !== false);
    }

    /**
     * Make sure the signal series for this symbol / timeframe holds the same past candles
     * the chart shows (broker history + live bars). Without it the indicators are computed
     * on only the bars built since the server started, so their values differ from the
     * chart and crossovers the chart shows are never seen. A failed load (e.g. before the
     * broker login) is retried every HISTORY_RETRY_MS instead of never again. A complete load
     * counts for the whole day even when short (a new contract has few bars): it is not
     * refetched on every close. Candle events never wait on this; see historyReady().
     */
    async ensureSignalHistory(instrument, timeframe, { allowBroker = true, waitMs = 5_000 } = {}) {
        if (!instrument?.symbol || !timeframe || !this.historicalCandleService) return;
        const key = `${instrument.symbol}:${timeframe}`;
        const day = istDayKey();
        const state = this.historyWarmState.get(key);
        if (state?.ok && state.day === day) return;
        if (state?.promise) {
            await waitAtMost(state.promise, waitMs);
            return;
        }
        if (state && state.day === day && Date.now() - state.at < HISTORY_RETRY_MS) return;

        const promise = (async () => {
            let ok = false;
            try {
                const res = await this.historicalCandleService.getCandles({
                    exchange: instrument.exchange,
                    symbol: instrument.symbol,
                    symboltoken: instrument.token,
                    interval: timeframe,
                    allowBroker
                });
                const bars = Array.isArray(res) ? res : res?.candles;
                if (Array.isArray(bars) && bars.length > 0) {
                    this.candleAggregator?.seedFromHistory?.(instrument.symbol, timeframe, bars);
                    // Fresh broker / disk history is complete even when short (a new contract).
                    ok = Array.isArray(res) || res?.stale !== true || bars.length >= HISTORY_MIN_BARS;
                }
            } catch {
                // Retried after HISTORY_RETRY_MS; live ticks keep building bars meanwhile.
            }
            this.historyWarmState.set(key, { at: Date.now(), day, ok });
        })();
        this.historyWarmState.set(key, { at: Date.now(), day, ok: false, promise });
        await waitAtMost(promise, waitMs);
    }

    /** Past candles for this symbol / timeframe were loaded today (always true without a history service). */
    historyReady(symbol, timeframe) {
        if (!this.historicalCandleService) return true;
        const state = this.historyWarmState.get(`${symbol}:${timeframe}`);
        return Boolean(state?.ok && state.day === this.dayKey);
    }

    buildIndicatorSeries(symbol, timeframe, candle) {
        const history = this.candleAggregator?.getHistory?.(symbol, timeframe) || [];
        if (!candle || candle.time == null) return history;
        if (!history.length) return [candle];
        // History is kept sorted with one bar per time, so the usual cases (a new forming bar,
        // or the bar that just closed) need no map and sort: same result, a tick costs less.
        const last = history[history.length - 1];
        if (candle.time > last.time) return history.concat([candle]);
        if (candle.time === last.time) {
            const out = history.slice(0, -1);
            out.push(candle);
            return out;
        }
        const map = new Map(history.map((bar) => [bar.time, bar]));
        map.set(candle.time, candle);
        return Array.from(map.values()).sort((a, b) => a.time - b.time);
    }

    /** Heikin Ashi bars: the shared implementation the chart draws, so both see the same colours. */
    toHeikinAshiSeries(candles) {
        return heikinAshiBars(candles);
    }

    getChartSeriesAndBar(rule, candle, symbolOverride = null) {
        const symbol = symbolOverride || this.getSignalSourceInstrument(rule)?.symbol || rule.tradingsymbol || candle?.symbol;
        const rawSeries = this.buildIndicatorSeries(symbol, rule.timeframe, candle);
        const chartType = String(rule.chartType || 'candle').toLowerCase();
        // Renko / Line Break / Point & Figure: the rule reads bricks, lines or columns
        // (green = up, red = down) built from the same candles the chart uses.
        const priceBars = rawSeries.length > 0 ? priceChartBars(rawSeries, chartType, rule.chartParams) : null;
        if (priceBars) {
            return {
                chartType,
                series: priceBars,
                activeBar: priceBars[priceBars.length - 1] || null,
                prevBar: priceBars.length >= 2 ? priceBars[priceBars.length - 2] : null
            };
        }
        if (chartType === 'heikin' && rawSeries.length > 0) {
            const haSeries = this.toHeikinAshiSeries(rawSeries);
            return {
                chartType,
                series: haSeries,
                activeBar: haSeries[haSeries.length - 1],
                prevBar: haSeries.length >= 2 ? haSeries[haSeries.length - 2] : null
            };
        }
        return {
            chartType,
            series: rawSeries,
            activeBar: candle,
            prevBar: rawSeries.length >= 2 ? rawSeries[rawSeries.length - 2] : null
        };
    }

    /**
     * Entry filters: every enabled filter on the rule must agree with the trade direction
     * (BULLISH for a normal / CE entry, BEARISH for the PE side of a Spot flip) on the same
     * symbol, timeframe and chart type the rule trades on. Otherwise the entry is skipped
     * and the rule keeps scanning.
     *
     * rule.filterBar picks the bar the filters judge:
     *   auto    - the bar the signal uses (the forming candle on ticks, the closed one on a close)
     *   forming - the forming candle (on a close event that is the candle that just closed)
     *   closed  - only completed candles, also on tick events
     */
    entryFilterResult(rule, candle, legKey, symbolOverride = null, direction = 'BULLISH', { tickMode = true } = {}) {
        const filters = (Array.isArray(rule?.entryFilters) ? rule.entryFilters : []).filter((f) => f?.indicator && f.enabled !== false);
        if (!filters.length) return { ok: true, blocked: [], values: {}, bar: null };
        const indicator = this.indicatorStore?.getSettings?.('default', 'default')?.settings || {};
        const filterBar = ['forming', 'closed'].includes(rule?.filterBar) ? rule.filterBar : 'auto';
        const closedOnly = tickMode && filterBar === 'closed';
        const { series } = this.getChartSeriesAndBar(rule, closedOnly ? null : candle, symbolOverride);
        // The series ends with the forming candle only on a tick event that reads it.
        const formingBar = tickMode && !closedOnly && candle != null;
        const values = {};
        const blocked = filters.filter((f) => {
            const trace = {};
            const ok = evaluateIndicatorState({
                indicator: f.indicator,
                candles: series,
                indicatorSettings: indicator,
                direction,
                formingBar,
                trace
            });
            values[f.indicator] = { ok, ...trace };
            return !ok;
        }).map((f) => f.indicator);
        const reason = blocked.length ? `${blocked.join(', ')} not ${direction.toLowerCase()}` : null;
        // Tell the UI once per change, not on every tick.
        if (this.lastFilterBlock.get(legKey) !== reason) {
            this.lastFilterBlock.set(legKey, reason);
            if (reason) this.emitStatus({ type: 'FILTER_BLOCKED', ruleId: rule.id, legKey, symbol: symbolOverride || rule.tradingsymbol }, `Entry skipped: ${reason}`);
        }
        const last = series[series.length - 1];
        return { ok: blocked.length === 0, blocked, values, bar: filterBar, barTime: last?.time ?? null };
    }

    // ---------------------------------------------------------------- decisions

    /** Report an entry / exit / skip decision with the candle and values it was based on. */
    emitDecision(decision) {
        const event = { at: Date.now(), ...decision };
        this.emit('algo:decision', event);
        this.logDecision(event);
    }

    /** A SKIP is reported once per leg, reason and candle (ticks would repeat it many times). */
    emitSkipOnce(decision) {
        const key = `${decision.reason}:${decision.candle?.time ?? ''}`;
        if (this.lastSkipDecision.get(decision.legKey) === key) return;
        this.lastSkipDecision.set(decision.legKey, key);
        this.emitDecision({ action: 'SKIP', ...decision });
    }

    /** Index candles say when to trade. The price is always that of the contract itself. */
    priceOf(rule, { symbol }, candle) {
        return Number(candle && !readsSpotCandles(rule) ? candle.close : this.latestQuote(symbol)?.ltp) || 0;
    }

    // ---------------------------------------------------------------- orders

    /**
     * Buys `contract` for a free leg. Resolves to { quantity, sent, ended } with the answer of the broker, or to
     * { blocked, error } when no order was sent. `ended` resolves when the order is over, to the new open trade or to
     * null when nothing was bought (trades.notes says why). The leg is ENTERING until then.
     */
    async enterLeg(rule, legKey, { contract, candle = null, reason = rule.entryTrigger.mode, eventMeta = null, trace = {} }) {
        const conditionMatchedAt = Date.now();
        const conditionMatchedPerf = performance.now();
        const { symbol } = contract;
        const decision = { ruleId: rule.id, legKey, symbol, eventKind: eventMeta?.kind ?? null, candle: barOf(candle), ...trace };
        const blocked = (code, error) => {
            this.trades.notBought(legKey, error);
            this.emitSkipOnce({ ...decision, action: 'BLOCKED', reason: code, text: error });
            return { blocked: code, error };
        };
        if (this.stopAll) return blocked('STOPPED', 'Trading is stopped (Global STOP ALL)');
        if (!this.allowSameContractAcrossStrategies()) {
            const other = this.riskService.hasOtherStrategyExposure(symbol, this.strategyId);
            if (other.blocked) return blocked('OTHER_STRATEGY_HOLDS_CONTRACT', `${symbol} is held by ${HOLDERS[other.otherStrategyId]}, and only one algo may hold a contract at a time`);
        }
        const price = this.priceOf(rule, contract, candle);
        if (!(price > 0)) {
            void this.subscribe(contract);
            return blocked('NO_LIVE_PRICE', `There is no live price of ${symbol} yet`);
        }
        const accountId = this.accountOf(rule);
        const sizing = this.riskService.validateAndSizeEntry({
            accountId: accountId || 'PRIMARY', symboltoken: contract.token, exchange: contract.exchange, side: 'BUY', entryPrice: price, lots: rule.lots
        });
        if (!sizing.allowed) return blocked('RISK_BLOCKED', `The risk rules refuse the order (${sizing.reason})`);

        // Claimed before the first await, so that a price and the clock cannot both buy.
        this.inFlightRules.add(legKey);
        this.riskService.acquireStrategyInFlight(symbol, this.strategyId);
        this.updateLegs(rule, [legKey], 'ENTRY_ORDER_SENT');
        const lastNote = this.trades.notes.get(legKey)?.text;
        let finish;
        const ended = new Promise((resolve) => { finish = resolve; });
        const sent = await this.trades.buy({
            rule,
            legKey,
            instrument: contract,
            quantity: sizing.units,
            accountId,
            triggerPrice: price,
            stopLoss: this.trades.manageOwnStops ? null : sizing.stopLoss,
            marketQuote: this.latestQuote(symbol),
            reason,
            candleTime: candle?.time ?? this.activeSignalCandleTime(legKey),
            timing: timingOf(eventMeta, conditionMatchedAt, conditionMatchedPerf),
            describe: (fillPrice) => ({ optionType: legOptionType(rule, legKey), ...this.newTrade(fillPrice, { legKey, price }) }),
            onEnd: (entry) => {
                const error = entry ? null : this.trades.notes.get(legKey).text;
                this.riskService.releaseStrategyInFlight(symbol, this.strategyId);
                this.releaseLeg(legKey, entry ? 'ENTRY_FILLED' : `NOT_BOUGHT:${error}`);
                if (entry) this.tradeOpened(rule, legKey, candle);
                this.emitStatus({ type: 'ENTRY', legKey, symbol, units: entry?.quantity || 0, price: entry?.entryPrice || null, result: entry ? 'SUBMITTED' : 'REJECTED', error });
                finish(entry);
            }
        });
        // An order that is not sent for the same reason again and again is reported once.
        if (sent.orderSentAt || sent.error !== lastNote) {
            this.emitDecision({
                ...decision, action: 'ENTRY', reason, price, quantity: sizing.units, result: sent.status, error: sent.error,
                ...orderDelays(eventMeta, sent), ...this.tradeLevels(rule, this.trades.open.get(legKey))
            });
        }
        return { quantity: sizing.units, sent, ended };
    }

    /**
     * Sells what a leg holds. Resolves to { quantity, sent, ended }, or to null when nothing is sent: it is being sold
     * already, or no order can be sent now. The leg stays open then and tries again. `ended` resolves to the outcome of
     * the order once it is over. Contracts that were not sold stay open.
     */
    async exitLeg(rule, legKey, reason, { price = 0, candle = null, candleTime = candle?.time, eventMeta = null, trigger = null } = {}) {
        const conditionMatchedAt = Date.now();
        const conditionMatchedPerf = performance.now();
        const entry = this.trades.open.get(legKey);
        if (!entry || this.inFlightRules.has(legKey) || this.trades.isParked(legKey)) return null;
        const { symbol } = entry;
        const triggerPrice = price || this.priceOf(rule, entry, candle);
        const decision = {
            ruleId: rule.id, legKey, symbol, eventKind: eventMeta?.kind || 'clock', candle: barOf(candle), trigger, ...this.tradeLevels(rule, entry)
        };
        this.inFlightRules.add(legKey);
        const exit = await this.trades.sell(legKey, {
            reason,
            price: triggerPrice,
            candleTime,
            timing: timingOf(eventMeta, conditionMatchedAt, conditionMatchedPerf),
            onEnd: (outcome) => {
                const sold = !this.trades.open.has(legKey);
                this.releaseLeg(legKey, sold ? `POSITION_CLOSED:${reason}` : `EXIT_NOT_FILLED:${outcome.reason}`);
                if (sold) this.tradeClosed(rule, legKey, reason, candle);
                this.emitStatus({ type: 'EXIT', legKey, symbol, reason, price: outcome.avgPrice || null, result: sold ? 'SUBMITTED' : 'REJECTED', error: sold ? null : outcome.reason });
            }
        });
        if (!exit) {
            this.releaseLeg(legKey, 'EXIT_WAITS');
            this.emitSkipOnce({ ...decision, action: 'BLOCKED', reason: 'EXIT_WAITS' });
            return null;
        }
        this.updateLegs(rule, [legKey], `EXIT_ORDER_SENT:${reason}`);
        this.emitDecision({
            ...decision, action: 'EXIT', reason, price: triggerPrice, quantity: exit.quantity, result: exit.sent.status, error: exit.sent.error,
            ...orderDelays(eventMeta, exit.sent)
        });
        return exit;
    }

    /** Free a leg after its order and run the candle-close check that waited for it. */
    releaseLeg(legKey, reason) {
        this.inFlightRules.delete(legKey);
        this.updateLegs(this.ruleOfLeg(legKey), [legKey], reason);
        const check = this.deferredCloseChecks.get(legKey);
        if (!check) return;
        this.deferredCloseChecks.delete(legKey);
        setImmediate(check);
    }

    /**
     * A paper order is answered at once, so the next price waits for it (a replay then repeats exactly). A live answer
     * takes a while, and the next prices must not wait for it. `orders` is a list of { rule, order }.
     */
    async waitForPaperOrders(orders) {
        await Promise.all(orders.map(({ rule, order }) => {
            const over = order.catch((error) => logError('An order failed', { ruleId: rule.id, error: error?.stack || error?.message }));
            const accountId = this.accountOf(rule);
            const router = accountId ? this.accountManager.accounts.get(accountId).brokerRouter : this.primaryRouter;
            return router.isPaperMode() ? over : null;
        }));
    }

    // ---------------------------------------------------------------- the way of a price

    /** A new price in the forming candle ('candle:tick'), or a closed candle ('candle:final'). */
    async processCandleEvent({ type, symbol, interval, candle, receivedAt, receivedPerf = null, boundaryMs = null }) {
        this.resetDayIfNeeded();
        const isClose = type === 'candle:final';
        const event = {
            symbol: upper(symbol),
            interval,
            candle,
            tickMode: !isClose,
            nowMinutes: this.minutesOfDay(),
            // When the tick behind this event arrived (for tick -> order latency) and, for a close,
            // the boundary it closed at.
            eventMeta: {
                kind: isClose ? 'close' : 'tick',
                receivedAt: receivedAt ?? candle?.lastUpdated ?? Date.now(),
                receivedPerf,
                boundaryMs,
                // Real (not simulated) clock, so a replay also measures processing time.
                startedPerf: performance.now()
            },
            orders: []
        };
        await Promise.all(this.ruleStore.rules.map((rule) => this.processRule(rule, event)
            .catch((error) => logError(`Rule "${rule.id}" failed on a price`, { symbol, error: error?.stack || error?.message }))));
        await this.waitForPaperOrders(event.orders);
    }

    /** One event for all legs of a rule. The orders it starts are added to `event.orders`. */
    async processRule(rule, event) {
        if (this.signalInterval(rule) !== event.interval) return;
        const legKeys = this.getLegKeys(rule);
        const holding = legKeys.filter((legKey) => this.trades.open.has(legKey));
        const active = this.isRuleActive(rule);
        if (!active && holding.length === 0) return;

        const found = active && rule.strikeSelection?.enabled ? await this.contractsFor(rule) : null;
        // Saved again or deleted while its contracts were looked up: the next price uses the new rule.
        if (found && !this.ruleStore.rules.includes(rule)) return;
        const contractOf = (legKey) => (found ? found[legOptionType(rule, legKey)] : this.resolveInstrument(rule));
        const process = (keys) => keys.map((legKey) => this.processLeg(rule, legKey, contractOf(legKey), event)).filter(Boolean);
        // Both sides of a CE+PE rule at once. Only when one is sold on this event, the other one waits for
        // that answer: what is sold pays for the new trade.
        const exits = process(holding);
        const enter = () => process(legKeys.filter((legKey) => !holding.includes(legKey)));
        const orders = exits.length > 0 ? exits.concat(Promise.all(exits).then(() => Promise.all(enter()))) : enter();
        event.orders.push(...orders.map((order) => ({ rule, order })));
    }

    /**
     * One event for one leg: an exit while it holds a trade, else an entry. An open trade is managed even
     * while trading is halted or its rule is off. Returns the order as a promise, or null when there is none.
     */
    processLeg(rule, legKey, contract, event) {
        const signal = this.getSignalSourceInstrument(rule, legKey);
        if (!signal || upper(signal.symbol) !== event.symbol) return null;
        const { candle, tickMode, nowMinutes, eventMeta } = event;
        if (this.inFlightRules.has(legKey)) {
            // A closed candle happens once: check it as soon as the order finishes, never skip it.
            if (!tickMode) {
                this.deferredCloseChecks.set(legKey, () => {
                    const current = this.ruleOfLeg(legKey);
                    const order = current && this.processLeg(current, legKey, contract, event);
                    order?.catch((error) => logError('A candle check failed', { legKey, error: error?.stack || error?.message }));
                });
            }
            return null;
        }
        // Past candles that are missing (e.g. the load failed before the broker login) are loaded in the
        // background. The decision never waits for them: an entry that needs them is skipped (and reported).
        if (this.needsMultiBarHistory(rule) && !this.historyReady(signal.symbol, rule.timeframe)) {
            void this.ensureSignalHistory(signal, rule.timeframe);
        }
        const held = this.trades.open.get(legKey);
        const check = {
            rule, legKey, contract, candle, tickMode, eventMeta,
            signalSymbol: signal.symbol,
            direction: this.legDirection(rule, held?.optionType || legOptionType(rule, legKey))
        };
        if (held) {
            // After an exit the next event may enter again, subject to the re-entry settings.
            return nowMinutes >= this.getScheduleMinutes(rule).squareOff
                ? this.exitLeg(rule, legKey, 'SQUARE_OFF_TIME', { candle, eventMeta })
                : this.tryLegExit(check);
        }
        this.updateLegs(rule, [legKey], 'PRICE', nowMinutes);
        // STOP ALL blocks buying only: what could not be sold at once keeps its exit rule and its square-off time.
        if (this.stopAll) return null;
        return this.ruleStates.get(legKey) === 'SCANNING_GREEN_ENTRY' ? this.tryLegEntry(check) : null;
    }

    /**
     * Check one scanning leg for an entry on this event and place it. Order of checks:
     * history loaded -> entry rule fires -> re-entry settings -> entry filters -> order.
     * Every skip after the rule fired is reported once per candle as an algo:decision.
     * Returns the order as a promise, or null when there is none.
     */
    tryLegEntry(check) {
        const { rule, legKey, contract, candle, tickMode, signalSymbol, direction, eventMeta } = check;
        const base = { ruleId: rule.id, legKey, symbol: contract?.symbol || signalSymbol, eventKind: eventMeta.kind, candle: barOf(candle) };
        if (this.entryNeedsHistory(rule) && !this.historyReady(signalSymbol, rule.timeframe)) {
            this.emitSkipOnce({ ...base, reason: 'HISTORY_NOT_LOADED' });
            return null;
        }
        // Its first ticks were missed: the rule would judge a wrong candle. The broker's candle completes it soon.
        if (this.historicalCandleService && (this.usesCandleEntry(rule) || this.hasEntryFilters(rule))
            && (candle?.partial || (this.entryNeedsHistory(rule) && this.candleAggregator?.isPartial?.(signalSymbol, rule.timeframe)))) {
            this.emitSkipOnce({ ...base, reason: 'CANDLE_INCOMPLETE', text: 'The app did not see this candle from its start. Entries wait for the candle of the broker.' });
            return null;
        }
        const trigger = {};
        if (!this.entrySignal(rule, candle, tickMode, signalSymbol, direction, trigger, legKey)) {
            this.noEntrySignal(check, trigger);
            return null;
        }
        const block = (reason, more = {}) => {
            this.emitSkipOnce({ ...base, action: 'BLOCKED', reason, trigger, ...more });
            return null;
        };
        // The signal is there, but the strike cannot be chosen now.
        if (!contract) return block('NO_CONTRACT', { text: this.noContractText(rule, legKey) });
        // Never exit and enter on the same tick: an exit done while this tick was being handled
        // (e.g. a stop loss on it) means the entry waits for a tick that arrives after the exit.
        if (this.trades.lastExitAt.get(legKey) >= Number(eventMeta.receivedAt)) return block('EXITED_THIS_TICK');
        const signalCandle = this.usesCandleEntry(rule) ? candle : null;
        const reentryBlock = this.reentryBlockReason(rule, legKey, signalCandle?.time);
        // The pause after a failed entry was reported with that entry.
        if (reentryBlock === 'ENTRY_PAUSE') return null;
        if (reentryBlock) return block(reentryBlock);
        const filters = this.entryFilterResult(rule, candle, legKey, signalSymbol, direction, { tickMode });
        if (!filters.ok) return block('FILTER_BLOCKED', { filters: filters.values });
        return this.enterLeg(rule, legKey, { contract, candle: signalCandle, eventMeta, trace: { trigger, filters: filters.values } });
    }

    // ---------------------------------------------------------------- risk rules

    handleRiskLocked(event) {
        this.updateAllRules(`RISK_HALT:${event.reason}`);
        this.emitStatus(null, event.reason);
    }

    handleRiskUnlocked() {
        for (const rule of this.ruleStore.rules) this.trades.clearNotes(this.getLegKeys(rule));
        this.updateAllRules('RISK_UNLOCKED');
        this.emitStatus();
    }

    /** Contracts of this algo were closed by a stop of the risk rules, by Exit All or by hand. */
    handleRiskExit({ strategyId, symbol, reason, ...event }) {
        if (strategyId !== this.strategyId) return;
        const legKeys = this.trades.bookRiskExit({ symbol, reason, ...event });
        if (legKeys.length === 0) return;
        for (const legKey of legKeys) {
            const rule = this.ruleOfLeg(legKey);
            this.updateLegs(rule, [legKey], `POSITION_CLOSED:${reason}`);
            if (!this.trades.open.has(legKey)) this.tradeClosed(rule, legKey, reason, null);
        }
        this.emitStatus({ type: 'RISK_EXIT', symbol, reason, result: 'SUBMITTED' }, this.riskService.canTrade() ? null : reason);
    }

    // ---------------------------------------------------------------- clock

    /** Minutes since midnight in India. */
    minutesOfDay(at = Date.now()) {
        return istMinutes(at);
    }

    resetDayIfNeeded() {
        const today = istDayKey();
        if (today === this.dayKey) return;
        this.dayKey = today;
        this.lastSkipDecision.clear();
        this.startDay();
        this.trades.startDay(today);
        this.updateAllRules('NEW_DAY');
    }

    /** One second of the clock for one leg. */
    async stepLeg(rule, legKey, nowMinutes) {
        // Closed at the time limit even if the contract stopped ticking, trading is halted or the
        // rule was switched off meanwhile.
        if (this.trades.open.has(legKey) && nowMinutes >= this.getScheduleMinutes(rule).squareOff) await this.exitLeg(rule, legKey, 'SQUARE_OFF_TIME');
    }

    /** Start / no-new-entry / square-off times depend on the time of day, not on whether a contract happened to tick. */
    async refreshScheduleStates() {
        this.resetDayIfNeeded();
        const nowMinutes = this.minutesOfDay();
        await Promise.all(this.ruleStore.rules.map(async (rule) => {
            this.updateRule(rule, 'SCHEDULE_CLOCK', nowMinutes);
            await Promise.all(this.getLegKeys(rule).map((legKey) => this.stepLeg(rule, legKey, nowMinutes)));
        }));
        if (this.stateChanges !== this.stateChangesSent) this.emitStatus();
    }

    startScheduleClock(intervalMs = 1_000) {
        if (this.scheduleClock) return;
        const step = () => {
            this.refreshScheduleStates().catch((error) => logError('The clock of an algo failed', { strategyId: this.strategyId, error: error?.stack || error?.message }));
        };
        this.scheduleClock = setInterval(step, intervalMs);
        this.scheduleClock.unref?.();
        step();
    }

    stopScheduleClock() {
        clearInterval(this.scheduleClock);
        this.scheduleClock = null;
    }

    // ---------------------------------------------------------------- status

    /** What stops the legs from trading, for the screens: leg key -> { text, at }. */
    legNotes() {
        const notes = {};
        for (const rule of this.ruleStore.rules) {
            const problems = this.contracts.known(rule.id)?.errors;
            for (const legKey of this.getLegKeys(rule)) {
                const problem = problems?.[legOptionType(rule, legKey)];
                const note = problem ? { text: problem.error, at: null } : this.trades.notes.get(legKey);
                if (note) notes[legKey] = note;
            }
        }
        return notes;
    }

    getStatus() {
        const { rules } = this.ruleStore;
        const legContracts = {};
        const spotInstruments = {};
        for (const rule of rules) {
            if (!rule.strikeSelection?.enabled) continue;
            const spot = this.contracts.spotInstrument(rule.strikeSelection.underlying);
            if (spot) spotInstruments[rule.id] = { symbol: spot.symbol, token: String(spot.token || ''), exchange: spot.exchange || 'NSE' };
            // Those of the last save, for the charts, while nothing can be chosen (e.g. at night). They are never traded.
            const known = this.contracts.known(rule.id);
            const { CE = null, PE = null } = (known?.CE || known?.PE ? known : rule.resolvedContracts) || {};
            if (CE || PE) legContracts[rule.id] = { CE, PE };
        }
        const masterEnabled = this.isMasterEnabled();
        const entriesPaused = this.isEntriesPaused();
        return {
            stopAll: this.stopAll,
            // `enabled` is the master switch; individual rules carry their own `enabled`.
            enabled: masterEnabled,
            masterEnabled,
            entriesPaused,
            pauseReason: this.ruleStore.pauseReason || null,
            activeRuleCount: entriesPaused ? 0 : rules.filter((rule) => this.isRuleActive(rule)).length,
            ruleStates: Object.fromEntries(this.ruleStates),
            legNotes: this.legNotes(),
            legContracts,
            spotInstruments,
            entriesToday: Object.fromEntries(this.trades.entriesToday),
            tradeLog: this.trades.log.slice(-200),
            activeEntries: Object.fromEntries(this.trades.open),
            rules,
            risk: this.riskService.getStatus()
        };
    }

    /** `event`: what just happened ({ type: 'ENTRY', ... }), null for a change of settings or states. */
    emitStatus(event = null, riskReason = null) {
        this.lastStatusBroadcast = Date.now();
        this.stateChangesSent = this.stateChanges;
        // The screens ask for the rules themselves.
        const { rules, ...status } = this.getStatus();
        this.sendStatus(status, event, riskReason);
    }

    /** Tick-driven status pushes are rate limited; order events always go out. */
    emitStatusThrottled() {
        if (Date.now() - this.lastStatusBroadcast >= this.statusThrottleMs) this.emitStatus();
    }
}
