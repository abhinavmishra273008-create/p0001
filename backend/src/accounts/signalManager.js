// Algo 1: buys and sells on the candles, indicators and times of its rules, and sends the signals of the Accounts page.
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { env } from '../config.js';
import {
    conditionSides,
    IndicatorTracker,
    indicatorReading,
    indicatorSpec,
    sameReading,
    VOLUME_INDICATORS
} from './indicatorEvaluator.js';
import { AlgoManager, barOf, upper, waitAtMost } from './algoManager.js';
import { candleDirection, isNoWickBar } from '../../../shared/indicators/candleColor.js';
import { PRICE_CHART_TYPES } from '../../../shared/indicators/chartTypes.js';
import { isDebugEnabled, logDebug, logInfo, logWarn } from '../logger.js';
import { istClock } from '../services/istTime.js';
import { marketableLimitPrice } from '../services/limitPrice.js';
import { legOptionType } from '../services/ruleContracts.js';

// Indicator state + candle colour on the same bar.
export const CONFIRM_MODE = 'INDICATOR_CANDLE_CONFIRM';
const CANDLE_ENTRY_MODES = new Set(['CANDLE_GREEN_TICK', 'CANDLE_GREEN_CLOSE', 'NOWICK_GREEN_TICK', 'INDICATOR', CONFIRM_MODE]);
const CANDLE_EXIT_MODES = new Set(['CANDLE_RED_TICK_START', 'CANDLE_RED_CLOSE', 'NOWICK_RED_TICK', 'INDICATOR', CONFIRM_MODE]);
// Per-rule, per-tick evaluation budget for INDICATOR_CANDLE_CONFIRM (logged when exceeded).
const CONFIRM_BUDGET_MS = 5;
// Candle colour modes say themselves when they act; the other modes have a `timing` (TICK or CLOSE).
const CLOSE_MODES = new Set(['CANDLE_GREEN_CLOSE', 'CANDLE_RED_CLOSE']);
const TICK_MODES = new Set(['CANDLE_GREEN_TICK', 'CANDLE_RED_TICK_START']);
const actsOnClose = (trigger) => CLOSE_MODES.has(trigger?.mode) || (!TICK_MODES.has(trigger?.mode) && trigger?.timing === 'CLOSE');
// Entries that need the indicator to turn now; one that turned earlier is no signal.
const TURN_ENTRY_MODES = new Set(['INDICATOR', CONFIRM_MODE]);
/** An indicator reading with a value (none: too little history). */
const hasValue = (reading) => Boolean(reading) && (reading.trend != null || Boolean(reading.cloud) || (reading.value != null && reading.ref != null));

// How long the answer to a multi-account signal waits for the fill.
const SIGNAL_WAIT_MS = 10_000;

// Bullish <-> bearish twin of every indicator condition, used to mirror a rule for the PE side.
const CONDITION_PAIRS = [
    ['SMA_CROSS_UP', 'SMA_CROSS_DOWN'], ['EMA_CROSS_UP', 'EMA_CROSS_DOWN'], ['SUPERTREND_BUY', 'SUPERTREND_SELL'],
    ['RSI_OVERSOLD_CROSS_UP', 'RSI_OVERBOUGHT_CROSS_DOWN'], ['MACD_CROSS_UP', 'MACD_CROSS_DOWN'],
    ['HMA_CROSS_UP', 'HMA_CROSS_DOWN'], ['TEMA_CROSS_UP', 'TEMA_CROSS_DOWN'], ['OBV_CROSS_UP', 'OBV_CROSS_DOWN'],
    ['STOCHRSI_K_CROSS_UP', 'STOCHRSI_K_CROSS_DOWN'], ['STOCHRSI_OVERSOLD_CROSS_UP', 'STOCHRSI_OVERBOUGHT_CROSS_DOWN'],
    ['PSAR_BUY', 'PSAR_SELL'], ['BB_LOWER_CROSS_UP', 'BB_UPPER_CROSS_DOWN'], ['BB_MIDDLE_CROSS_UP', 'BB_MIDDLE_CROSS_DOWN'],
    ['BB_UPPER_BREAKOUT', 'BB_LOWER_BREAKDOWN'], ['VWAP_CROSS_UP', 'VWAP_CROSS_DOWN'],
    ['ICHIMOKU_TK_CROSS_UP', 'ICHIMOKU_TK_CROSS_DOWN'], ['ICHIMOKU_CLOUD_BREAKOUT', 'ICHIMOKU_CLOUD_BREAKDOWN'],
    ['STOCH_K_CROSS_UP', 'STOCH_K_CROSS_DOWN'], ['STOCH_OVERSOLD_CROSS_UP', 'STOCH_OVERBOUGHT_CROSS_DOWN']
];
const CONDITION_MIRROR = new Map(CONDITION_PAIRS.flatMap(([up, down]) => [[up, down], [down, up]]));
export function mirrorIndicatorCondition(condition) {
    const key = String(condition || '').toUpperCase();
    return CONDITION_MIRROR.get(key) || key;
}
// Rules that ignore candles still need one event stream to react to price
// changes; the one-minute stream fires on every price change.
const TICK_CARRIER_INTERVAL = 'ONE_MINUTE';

const fmtNum = (v) => (v == null || !Number.isFinite(Number(v)) ? '-' : String(Number(Number(v).toFixed(4))));

/** One log line for an INDICATOR_CANDLE_CONFIRM decision: what it saw and why. */
export function confirmLogLine(event) {
    const t = event.trigger || {};
    const bar = t.bar || event.candle || {};
    const ind = t.indicator || {};
    const reading = ind.trend != null
        ? `trend ${ind.trend > 0 ? 'up' : 'down'}${ind.line != null ? ` line ${fmtNum(ind.line)}` : ''}`
        : ind.cloud !== undefined
            ? (ind.cloud ? `cloud ${fmtNum(ind.cloud.bottom)}-${fmtNum(ind.cloud.top)}` : 'no cloud yet')
            : `value ${fmtNum(ind.value)} vs ${fmtNum(ind.ref)}`;
    return [
        `${istClock(event.at)} IST`,
        `${event.action} ${event.legKey} ${event.symbol || ''}`.trim(),
        `price ${fmtNum(bar.close)}`,
        `candle O${fmtNum(bar.open)} H${fmtNum(bar.high)} L${fmtNum(bar.low)} C${fmtNum(bar.close)} ${t.colour || '?'}`,
        `${ind.name || '?'} ${ind.state || '?'} (${reading})`,
        t.side === 'EXIT' ? `exitLogic ${t.exitLogic}` : null,
        `-> ${event.reason}${event.result ? ` ${event.result}` : ''}`
    ].filter(Boolean).join(' | ');
}

export class CentralSignalManager extends AlgoManager {
    constructor(options) {
        super({
            strategyId: 'algo1',
            tradePrefix: 'A1',
            stateFile: 'algo-trades.json',
            allowSameContractAcrossStrategies: () => false,
            ...options
        });
        this.executions = new Map();
        this.fingerprintTtlMs = 3000;
        // legKey -> what the indicator of the entry showed last (entryTurn), and whether the one of the
        // exit was off its exit side since the trade was opened (exitTurn).
        this.entryTurns = new Map();
        this.exitTurns = new Map();
        this.settingsKeys = new WeakMap();
        // INDICATOR_CANDLE_CONFIRM: incremental indicator state per series and settings, and
        // how long each evaluation took (target under CONFIRM_BUDGET_MS per rule per tick).
        this.confirmTrackers = new Map();
        this.confirmStats = { evals: 0, totalMs: 0, maxMs: 0, overBudget: 0, rebuilds: 0, mismatches: 0, recent: [] };
        this.confirmWarned = new Set();
        this.pendingConfirmChecks = [];
    }

    startDay() {
        for (const turn of this.entryTurns.values()) turn.last = null;
        this.confirmTrackers.clear();
        this.confirmWarned.clear();
    }

    logDecision(event) {
        if (process.env.NODE_ENV === 'test') return;
        if (event.trigger?.mode === CONFIRM_MODE && (event.action === 'ENTRY' || event.action === 'EXIT')) {
            logInfo(`ALGO ${confirmLogLine(event)}`, { latencyMs: event.latencyMs, processingMs: event.processingMs, evalMs: event.trigger.evalMs });
        } else if (event.action === 'ENTRY' || event.action === 'EXIT') {
            logInfo(`ALGO ${event.action} ${event.legKey} ${event.symbol || ''}`, {
                reason: event.reason, result: event.result, latencyMs: event.latencyMs, candleTime: event.candle?.time ?? null
            });
        } else if (event.reason === 'HISTORY_NOT_LOADED') {
            logWarn(`ALGO entry skipped: past candles not loaded yet for ${event.symbol || event.legKey}`, { legKey: event.legKey });
        } else if (event.text) {
            logInfo(`ALGO ${event.legKey}: ${event.text}`);
        }
    }

    getStatus() {
        return { ...super.getStatus(), recentExecutions: Array.from(this.executions.values()).slice(-100).reverse() };
    }

    sendStatus(status, lastSignal, riskBlockReason) {
        this.emit('algo:status', { type: 'algo:status', ...status, lastSignal, riskBlockReason });
    }

    // ---------------------------------------------------------------- rule mode helpers

    isImmediateEntry(rule) {
        return !CANDLE_ENTRY_MODES.has(rule?.entryTrigger?.mode);
    }

    usesCandleEntry(rule) {
        return CANDLE_ENTRY_MODES.has(rule?.entryTrigger?.mode);
    }

    usesCandleExit(rule) {
        return CANDLE_EXIT_MODES.has(rule?.exitTrigger?.mode);
    }

    usesCandles(rule) {
        return this.usesCandleEntry(rule) || this.usesCandleExit(rule);
    }

    /** Indicators, filters and brick / Heikin charts read many past bars, not just the current one. */
    needsMultiBarHistory(rule) {
        return rule?.entryTrigger?.mode === 'INDICATOR'
            || rule?.exitTrigger?.mode === 'INDICATOR'
            || rule?.entryTrigger?.mode === CONFIRM_MODE
            || rule?.exitTrigger?.mode === CONFIRM_MODE
            || this.hasEntryFilters(rule)
            || ['heikin', 'renko', 'linebreak', 'pnf'].includes(rule?.chartType);
    }

    /** Entry decisions that read many past bars (indicator entry, filters, brick / Heikin charts). */
    entryNeedsHistory(rule) {
        return rule?.entryTrigger?.mode === 'INDICATOR'
            || rule?.entryTrigger?.mode === CONFIRM_MODE
            || this.hasEntryFilters(rule)
            || ['heikin', 'renko', 'linebreak', 'pnf'].includes(rule?.chartType);
    }

    /** Symbol whose candles a rule's signal (and filters) are computed on. */
    signalSymbolFor(rule, candle = null, symbolOverride = null) {
        return symbolOverride || this.getSignalSourceInstrument(rule)?.symbol || rule.tradingsymbol || candle?.symbol || '';
    }

    /** Only the daily limit and the pause after a failed order: a rule buys again as soon as its signal is there. */
    reentryBlockReason(rule, legKey, candleTime = null, nowMs = Date.now()) {
        if (this.maxEntriesReached(rule, legKey)) return 'MAX_ENTRIES';
        return this.trades.isPausing(legKey, nowMs) ? 'ENTRY_PAUSE' : null;
    }

    tradeClosed(rule, legKey) {
        this.exitTurns.delete(legKey);
    }

    /** Candle intervals any saved rule listens to (events of other intervals change nothing). */
    signalIntervalsInUse() {
        const out = new Set([TICK_CARRIER_INTERVAL]);
        for (const rule of this.ruleStore?.rules || []) out.add(this.signalInterval(rule));
        return out;
    }

    /** The candle stream a rule listens to. Time-independent rules use the tick carrier only. */
    signalInterval(rule) {
        return this.usesCandles(rule) ? rule.timeframe : TICK_CARRIER_INTERVAL;
    }

    // ---------------------------------------------------------------- signal evaluation

    indicatorSettings() {
        return this.indicatorStore?.getSettings?.('default', 'default')?.settings || {};
    }

    /** The indicator settings as text, to see a change. The risk settings are saved with them but change no signal. */
    indicatorSettingsKey(settings) {
        let key = this.settingsKeys.get(settings);
        if (!key) {
            key = JSON.stringify({ ...settings, risk: undefined });
            this.settingsKeys.set(settings, key);
        }
        return key;
    }

    /** The indicator of a trigger on the last bar of `series` and the one before: see conditionSides. */
    triggerSides(rule, series, mode, direction) {
        const trigger = mode === 'ENTRY' ? rule.entryTrigger : rule.exitTrigger;
        const condition = trigger.indicatorCondition || (mode === 'ENTRY' ? 'SMA_CROSS_UP' : 'SMA_CROSS_DOWN');
        return conditionSides({
            condition: direction === 'BEARISH' ? mirrorIndicatorCondition(condition) : condition,
            candles: series,
            indicatorSettings: this.indicatorSettings(),
            mode
        });
    }

    /**
     * Reads the indicators of a rule on every event, also while a leg cannot trade: only so is it known at the
     * moment of a signal whether the indicator turned just now. The answers stay with the event, because a leg can
     * be judged on it later (after the exit of the other side, or after an order that was on its way).
     */
    readTurns(rule, event) {
        const turnEntry = TURN_ENTRY_MODES.has(rule.entryTrigger?.mode);
        const indicatorExit = rule.exitTrigger?.mode === 'INDICATOR';
        if (!turnEntry && !indicatorExit) return;
        for (const legKey of this.getLegKeys(rule)) {
            const symbol = this.getSignalSourceInstrument(rule, legKey)?.symbol;
            if (upper(symbol) !== event.symbol || !this.isValidCandle(event.candle)) continue;
            const direction = this.legDirection(rule, this.trades.open.get(legKey)?.optionType || legOptionType(rule, legKey));
            event.eventMeta.turns ??= new Map();
            event.eventMeta.turns.set(legKey, {
                rule,
                entry: turnEntry ? this.entryTurn(rule, legKey, symbol, direction, event) : null,
                exit: indicatorExit ? this.exitTurn(rule, legKey, symbol, direction, event) : null
            });
        }
    }

    /**
     * Did the indicator of the entry turn to the wanted side on this very event? It must have been seen on the
     * other side: just before in this candle, or on the last closed candle when a new candle starts. An indicator
     * that is there already when the rule starts to look is no signal, and neither is a turn the leg could not
     * trade. With INDICATOR_CANDLE_CONFIRM the candle must have its colour as well, in the candle of the turn.
     */
    entryTurn(rule, legKey, symbol, direction, { candle, tickMode }) {
        const settings = this.indicatorSettings();
        const settingsKey = this.indicatorSettingsKey(settings);
        let turn = this.entryTurns.get(legKey);
        const blind = !this.isRuleActive(rule) || !this.historyReady(symbol, rule.timeframe) || this.entryCandleIncomplete(rule, candle, symbol);
        if (!turn || blind || turn.rule !== rule || turn.symbol !== symbol || turn.settingsKey !== settingsKey) {
            turn = { rule, symbol, settingsKey, since: Date.now(), last: null };
            this.entryTurns.set(legKey, turn);
        }
        const onClose = actsOnClose(rule.entryTrigger);
        const { last } = turn;
        if (blind || (onClose && tickMode) || (last && candle.time < last.candle.time)) return { fires: false, trace: {} };

        const confirm = rule.entryTrigger.mode === CONFIRM_MODE;
        const trace = {};
        const seriesOf = (bar) => this.getChartSeriesAndBar(rule, bar, symbol).series;
        // On the wanted side at the end of these bars? null: no value yet.
        const sideAt = (series) => {
            if (!confirm) return this.triggerSides(rule, series, 'ENTRY', direction).now;
            const { state, reading } = indicatorReading({ indicator: rule.confirmIndicator, candles: series, indicatorSettings: settings });
            return hasValue(reading) ? state === trace.wantState : null;
        };
        let now;
        let sideBefore;
        if (confirm) {
            this.confirmSignal(rule, candle, tickMode, symbol, 'ENTRY', direction, trace);
            now = hasValue(trace.indicator) ? trace.indicatorOk : null;
            sideBefore = () => sideAt(seriesOf(candle).slice(0, -1));
        } else {
            const sides = this.triggerSides(rule, seriesOf(candle), 'ENTRY', direction);
            Object.assign(trace, { mode: 'INDICATOR' }, sides.trace);
            now = sides.now;
            sideBefore = () => sides.before;
        }

        const revision = this.candleAggregator?.historyRevision?.(symbol, rule.timeframe) ?? null;
        const sameCandle = last?.candle.time === candle.time;
        let before = null;
        if (sameCandle) {
            // Past candles that were corrected meanwhile can move the indicator: that is no turn.
            before = last.revision === revision ? last.side : sideAt(seriesOf(last.candle));
        } else if (PRICE_CHART_TYPES.includes(rule.chartType)) {
            // The bar before the last brick is not the candle before this one.
            before = last ? last.side : null;
        } else if (last || onClose || candle.time * 1000 >= turn.since) {
            before = sideBefore();
        }
        let turnedAt = null;
        if (now) turnedAt = before === false ? candle.time : (last?.turnedAt ?? null);
        const fresh = now === true && turnedAt === candle.time;
        const met = fresh && (!confirm || trace.candleOk);
        const fires = met && !(sameCandle && last.met);
        turn.last = { candle: { ...candle }, revision, side: now, turnedAt, met };
        return { fires, trace: Object.assign(trace, { turned: fresh, fires }) };
    }

    /**
     * Is the indicator on the side of the exit, after it was off it at the entry or since? So an exit needs a turn
     * during the trade (a trade opened while the indicator is on the exit side already is not sold at once), and it
     * stays true until the trade is sold.
     */
    exitTurn(rule, legKey, symbol, direction, { candle, tickMode }) {
        if (actsOnClose(rule.exitTrigger) && tickMode) return { fires: false, trace: {} };
        const { now, trace } = this.triggerSides(rule, this.getChartSeriesAndBar(rule, candle, symbol).series, 'EXIT', direction);
        const inTrade = this.holdsPosition(legKey);
        const key = JSON.stringify([
            symbol, rule.timeframe, rule.chartType, rule.chartParams, rule.exitTrigger.indicatorCondition, direction, this.indicatorSettingsKey(this.indicatorSettings())
        ]);
        let turn = this.exitTurns.get(legKey);
        if (!inTrade) turn = { key, wasOff: false };
        else if (turn?.key !== key) {
            // After a restart or a changed rule: read it from the candles since the entry.
            turn = { key, wasOff: now === true && this.wasOffExitSide(rule, legKey, symbol, direction, candle) };
        }
        if (now === false) turn.wasOff = true;
        // Without the past candles nothing is known yet: read them again on the next event.
        if (inTrade && !turn.wasOff && !this.historyReady(symbol, rule.timeframe)) this.exitTurns.delete(legKey);
        else this.exitTurns.set(legKey, turn);
        return { fires: inTrade && now === true && turn.wasOff, trace: Object.assign({ mode: 'INDICATOR' }, trace) };
    }

    /** Was the indicator off the exit side on a closed candle, from the one before the entry on? */
    wasOffExitSide(rule, legKey, symbol, direction, candle) {
        const enteredAt = this.trades.open.get(legKey)?.enteredAt ?? Date.now();
        const closed = this.buildIndicatorSeries(symbol, rule.timeframe, candle).slice(0, -1);
        const entryBar = closed.findLastIndex((bar) => bar.time * 1000 <= enteredAt);
        for (let i = Math.max(0, entryBar - 1); i < closed.length; i += 1) {
            const { now } = this.triggerSides(rule, this.chartSeries(rule, closed.slice(0, i + 1)), 'EXIT', direction);
            if (now === false) return true;
        }
        return false;
    }

    passesEntryFilters(rule, candle, legKey, symbolOverride = null, direction = 'BULLISH', options = {}) {
        return this.entryFilterResult(rule, candle, legKey, symbolOverride, direction, options).ok;
    }

    /**
     * Green / red come from shared/indicators/candleColor.js, the function the chart colours
     * bars with: green = close > open + buffer, red = close < open - buffer, anything in
     * between is neutral and fires neither side. Line charts compare with the previous close.
     * No bar yet (e.g. price has not moved one Renko box): nothing to act on.
     */
    isBullishBar(chartType, activeBar, prevBar, buffer) {
        return candleDirection(activeBar, { prevBar, chartType, buffer }) === 'green';
    }

    isBearishBar(chartType, activeBar, prevBar, buffer) {
        return candleDirection(activeBar, { prevBar, chartType, buffer }) === 'red';
    }

    /** Lower wick (body bottom - low) is within the tolerance: e.g. a green candle with open = low. */
    hasNoLowerWick(bar, tolerance = 0) {
        if (!bar) return false;
        const bodyLow = Math.min(Number(bar.open), Number(bar.close));
        const low = Number.isFinite(Number(bar.low)) ? Number(bar.low) : bodyLow;
        return bodyLow - low <= Math.max(0, Number(tolerance) || 0) + 1e-9;
    }

    /** Upper wick (high - body top) is within the tolerance: e.g. a red candle with open = high. */
    hasNoUpperWick(bar, tolerance = 0) {
        if (!bar) return false;
        const bodyHigh = Math.max(Number(bar.open), Number(bar.close));
        const high = Number.isFinite(Number(bar.high)) ? Number(bar.high) : bodyHigh;
        return high - bodyHigh <= Math.max(0, Number(tolerance) || 0) + 1e-9;
    }

    isValidCandle(candle) {
        return Boolean(candle) && Number.isFinite(Number(candle.open)) && Number.isFinite(Number(candle.close));
    }

    /**
     * A candle trigger fires on a bar of the given direction: BULLISH = green (no-wick: open = low),
     * BEARISH = red (no-wick: open = high). It acts either on the closed bar or on ticks.
     */
    candleTriggerFires(rule, trigger, noWickMode, candle, tickMode, symbolOverride, direction, trace = null) {
        if (actsOnClose(trigger) === tickMode) return false;
        const buffer = Math.max(0, Number(trigger.tickBufferPoints || 0));
        const { chartType, activeBar, prevBar } = this.getChartSeriesAndBar(rule, candle, symbolOverride);
        const want = direction !== 'BEARISH' ? 'green' : 'red';
        const colour = candleDirection(activeBar, { prevBar, chartType, buffer });
        if (trace) {
            Object.assign(trace, {
                mode: trigger.mode, chartType, buffer, colour, want,
                bar: activeBar ? { time: activeBar.time, open: activeBar.open, high: activeBar.high, low: activeBar.low, close: activeBar.close } : null
            });
        }
        if (colour !== want) return false;
        if (trigger.mode === noWickMode) {
            // No-wick (marubozu): no shadow on either side. Green: open = low and close = high;
            // red: open = high and close = low. Live, the price must be at the candle's extreme now.
            const noWick = isNoWickBar(activeBar, want, trigger.wickTolerancePoints);
            if (trace) trace.noWick = noWick;
            return noWick;
        }
        return true;
    }

    /**
     * Does the entry rule fire on this event? direction BULLISH is the rule as written (CE / stock buy on a green
     * bar); BEARISH is its mirror for a PE bought on spot candles (red bar, open = high, cross down...).
     */
    entrySignal(rule, candle, tickMode, symbolOverride = null, direction = 'BULLISH', trace = null, legKey = rule.id, eventMeta = null) {
        const trigger = rule.entryTrigger || {};
        if (this.isImmediateEntry(rule)) {
            if (trace) trace.mode = trigger.mode || 'IMMEDIATE';
            return true;
        }
        if (!this.isValidCandle(candle)) return false;
        if (TURN_ENTRY_MODES.has(trigger.mode)) return this.turnFires(rule, legKey, eventMeta, 'entry', trace);
        return this.candleTriggerFires(rule, trigger, 'NOWICK_GREEN_TICK', candle, tickMode, symbolOverride, direction, trace);
    }

    /** What readTurns found on this event. A rule that was saved again since then waits for the next price. */
    turnFires(rule, legKey, eventMeta, side, trace) {
        const turns = eventMeta?.turns?.get(legKey);
        if (turns?.rule !== rule || !turns[side]) return false;
        if (trace) Object.assign(trace, turns[side].trace);
        return turns[side].fires;
    }

    /**
     * Exit signal for a position taken in `positionDirection`: a BULLISH position (CE / stock)
     * exits on the rule as written (red bar...), a BEARISH one (PE on spot) on its mirror.
     */
    evaluateExit(rule, candle, tickMode, symbolOverride = null, positionDirection = 'BULLISH', trace = null, legKey = rule.id, eventMeta = null) {
        if (!this.usesCandleExit(rule)) return false;
        if (!this.isValidCandle(candle)) return false;
        const trigger = rule.exitTrigger || {};
        if (trigger.mode === CONFIRM_MODE) {
            if (actsOnClose(trigger) && tickMode) return false;
            return this.confirmSignal(rule, candle, tickMode, symbolOverride, 'EXIT', positionDirection, trace);
        }
        if (trigger.mode === 'INDICATOR') return this.turnFires(rule, legKey, eventMeta, 'exit', trace);
        const barDirection = positionDirection === 'BEARISH' ? 'BULLISH' : 'BEARISH';
        return this.candleTriggerFires(rule, trigger, 'NOWICK_RED_TICK', candle, tickMode, symbolOverride, barDirection, trace);
    }

    /** Incremental tracker for one indicator (with its settings) on one signal series. */
    confirmTracker(symbol, rule, indicator, settings) {
        const spec = indicatorSpec(indicator, settings);
        const key = JSON.stringify([
            symbol, rule.timeframe, String(rule.chartType || 'candle'), rule.chartParams || null, indicator, spec ? Object.values(spec.studies) : null
        ]);
        let tracker = this.confirmTrackers.get(key);
        if (!tracker) {
            if (this.confirmTrackers.size >= 200) this.confirmTrackers.clear();
            tracker = new IndicatorTracker(indicator, settings);
            this.confirmTrackers.set(key, tracker);
        }
        return { key, tracker };
    }

    /**
     * INDICATOR_CANDLE_CONFIRM on this event, read on the bar it carries (the forming candle on
     * a tick, the closed one on a close) of the rule's chart type, with the indicator computed
     * including that bar. It reads the states only; entryTurn adds that an entry needs a fresh turn.
     *   ENTRY, direction BULLISH (CE / buy): indicator bullish AND candle green.
     *   ENTRY, direction BEARISH (a PE read from spot candles): indicator bearish AND candle red.
     *   EXIT of a BULLISH position: indicator bearish / candle red, combined by rule.exitLogic;
     *   EXIT of a BEARISH position: indicator bullish / candle green (the mirror).
     * Neutral (equal values, no value yet, doji candle) satisfies neither side. `trace` gets
     * everything it read, for the decision log and replays.
     */
    confirmSignal(rule, candle, tickMode, symbolOverride, side, direction, trace = null) {
        const started = performance.now();
        const out = trace || {};
        const settings = this.indicatorSettings();
        const indicator = rule.confirmIndicator || 'supertrend';
        const symbol = this.signalSymbolFor(rule, candle, symbolOverride);
        Object.assign(out, { mode: CONFIRM_MODE, side });
        if (VOLUME_INDICATORS.includes(indicator) && rule?.strikeSelection?.enabled && rule?.signalSource === 'SPOT') {
            // Refused when saving; a rule file edited by hand still says why it never trades.
            const warnKey = `${rule.id}:VOLUME_ON_SPOT`;
            if (!this.confirmWarned.has(warnKey)) {
                this.confirmWarned.add(warnKey);
                const text = `${indicator.toUpperCase()} needs volume and index candles have none: rule ${rule.id} cannot trade. Pick another confirm indicator or read the option contract candles.`;
                logWarn(text);
                this.emitStatus({ type: 'RULE_INVALID', ruleId: rule.id }, text);
            }
            Object.assign(out, { indicator: { name: indicator, state: 'neutral', reason: 'NO_VOLUME_ON_SPOT' }, indicatorOk: false, candleOk: false, fires: false });
            return false;
        }

        const { chartType, series, activeBar, prevBar } = this.getChartSeriesAndBar(rule, candle, symbolOverride);
        const { key, tracker } = this.confirmTracker(symbol, rule, indicator, settings);
        const revision = this.candleAggregator?.historyRevision?.(symbol, rule.timeframe) ?? null;
        const { state, reading, rebuilt } = tracker.evaluate(series, revision);
        if (rebuilt) this.confirmStats.rebuilds += 1;
        if (!tickMode && series.length >= 2) {
            // Once per candle, on its close, the incremental state is checked against a full
            // recompute. The check runs after this event's orders (runConfirmChecks), so it never
            // delays a decision; a difference is logged loudly and the tracker rebuilt.
            this.pendingConfirmChecks.push({ ruleId: rule.id, symbol, indicator, settings, series, key, state, reading });
        }

        const trigger = side === 'EXIT' ? rule.exitTrigger : rule.entryTrigger;
        const buffer = Math.max(0, Number(trigger?.tickBufferPoints || 0));
        const colour = candleDirection(activeBar, { prevBar, chartType, buffer });
        // The bullish pair is wanted to enter a bullish trade or to leave a bearish one.
        const bullishPair = side === 'ENTRY' ? direction !== 'BEARISH' : direction === 'BEARISH';
        const wantState = bullishPair ? 'bullish' : 'bearish';
        const wantColour = bullishPair ? 'green' : 'red';
        const indicatorOk = state === wantState;
        const candleOk = colour === wantColour;
        const exitLogic = rule.exitLogic || 'AND';
        let fires = indicatorOk && candleOk;
        if (side === 'EXIT') {
            if (exitLogic === 'OR') fires = indicatorOk || candleOk;
            else if (exitLogic === 'INDICATOR_ONLY') fires = indicatorOk;
            else if (exitLogic === 'CANDLE_ONLY') fires = candleOk;
        }
        const indicatorInfo = { name: indicator, state };
        if (reading?.kind === 'trend') Object.assign(indicatorInfo, { trend: reading.trend, line: reading.line });
        else if (reading?.kind === 'cloud') indicatorInfo.cloud = reading.cloud;
        else if (reading) Object.assign(indicatorInfo, { value: reading.value, ref: reading.ref });
        else indicatorInfo.reason = 'TOO_FEW_BARS';
        const evalMs = Number((performance.now() - started).toFixed(3));
        Object.assign(out, {
            chartType,
            buffer,
            colour,
            want: wantColour,
            wantState,
            bar: activeBar ? { time: activeBar.time, open: activeBar.open, high: activeBar.high, low: activeBar.low, close: activeBar.close } : null,
            indicator: indicatorInfo,
            indicatorOk,
            candleOk,
            ...(side === 'EXIT' ? { exitLogic } : {}),
            incremental: !rebuilt,
            evalMs,
            fires
        });
        this.recordConfirmEval(evalMs, rule, symbol);
        return fires;
    }

    /** The close-time checks queued by confirmSignal: incremental state vs a full recompute. */
    runConfirmChecks() {
        const checks = this.pendingConfirmChecks.splice(0);
        for (const check of checks) {
            const full = indicatorReading({ indicator: check.indicator, candles: check.series, indicatorSettings: check.settings });
            if (full.state === check.state && sameReading(full.reading, check.reading)) continue;
            this.confirmStats.mismatches += 1;
            logWarn(`ALGO CONFIRM MISMATCH ${check.ruleId} ${check.symbol} ${check.indicator}: incremental ${check.state} vs full recompute ${full.state}; tracker rebuilt`, {
                incremental: check.reading, full: full.reading, barTime: check.series[check.series.length - 1]?.time ?? null
            });
            this.emit('confirm:mismatch', { ruleId: check.ruleId, symbol: check.symbol, indicator: check.indicator, incremental: { state: check.state, reading: check.reading }, full });
            this.confirmTrackers.delete(check.key);
        }
    }

    recordConfirmEval(evalMs, rule, symbol) {
        const stats = this.confirmStats;
        stats.evals += 1;
        stats.totalMs += evalMs;
        if (evalMs > stats.maxMs) stats.maxMs = evalMs;
        stats.recent.push(evalMs);
        if (stats.recent.length > 2000) stats.recent.splice(0, stats.recent.length - 2000);
        if (evalMs > CONFIRM_BUDGET_MS) {
            stats.overBudget += 1;
            const warnKey = `budget:${Math.floor(Date.now() / 60_000)}`; // at most one warning a minute
            if (!this.confirmWarned.has(warnKey)) {
                this.confirmWarned.add(warnKey);
                logWarn(`ALGO confirm check took ${evalMs} ms (budget ${CONFIRM_BUDGET_MS} ms) for rule ${rule.id} on ${symbol}`);
            }
        }
    }

    resetConfirmStats() {
        this.confirmStats = { evals: 0, totalMs: 0, maxMs: 0, overBudget: 0, rebuilds: 0, mismatches: 0, recent: [] };
    }

    /** INDICATOR_CANDLE_CONFIRM evaluation times (ms): count, mean, p50, p99, max, over budget. */
    getConfirmStats() {
        const s = this.confirmStats;
        const sorted = s.recent.slice().sort((a, b) => a - b);
        const at = (q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null);
        return {
            evals: s.evals,
            meanMs: s.evals ? Number((s.totalMs / s.evals).toFixed(4)) : null,
            p50Ms: at(0.5),
            p99Ms: at(0.99),
            maxMs: s.maxMs,
            budgetMs: CONFIRM_BUDGET_MS,
            overBudget: s.overBudget,
            rebuilds: s.rebuilds,
            mismatches: s.mismatches
        };
    }

    /**
     * An INDICATOR_CANDLE_CONFIRM entry / AND-exit not taken while one of its two conditions holds, or an entry
     * whose indicator turned in an earlier candle: log why at debug level on every such tick, and report a SKIP
     * once per candle.
     */
    reportConfirmWait({ rule, legKey, candle, tickMode, symbolOverride = null, eventMeta = null, trigger }) {
        if (trigger?.mode !== CONFIRM_MODE || trigger.fires || trigger.indicatorOk === undefined) return;
        const logic = trigger.side === 'EXIT' ? trigger.exitLogic : 'AND';
        const oldTurn = trigger.side === 'ENTRY' && trigger.indicatorOk && !trigger.turned;
        if (logic !== 'AND' || (trigger.indicatorOk === trigger.candleOk && !oldTurn)) return;
        const waitsFor = trigger.indicatorOk ? 'WAITING_FOR_CANDLE' : 'WAITING_FOR_INDICATOR';
        const decision = {
            ruleId: rule.id,
            legKey,
            symbol: this.signalSymbolFor(rule, candle, symbolOverride),
            eventKind: eventMeta?.kind || (tickMode ? 'tick' : 'close'),
            candle: barOf(candle),
            side: trigger.side,
            reason: oldTurn ? 'INDICATOR_TURNED_EARLIER' : waitsFor,
            trigger
        };
        if (isDebugEnabled()) logDebug(`ALGO ${confirmLogLine({ ...decision, at: Date.now(), action: `NO_${trigger.side}` })}`);
        this.emitSkipOnce(decision);
    }

    /** Direction a leg trades the signal candles in: a PE read from spot candles is bearish. */
    legDirection(rule, optionType) {
        const spotSource = rule?.strikeSelection?.enabled && rule?.signalSource === 'SPOT';
        return spotSource && String(optionType || '').toUpperCase() === 'PE' ? 'BEARISH' : 'BULLISH';
    }

    // ---------------------------------------------------------------- entries & exits

    noEntrySignal({ rule, legKey, candle, tickMode, signalSymbol, eventMeta }, trigger) {
        this.reportConfirmWait({ rule, legKey, candle, tickMode, symbolOverride: signalSymbol, eventMeta, trigger });
    }

    /** A rule without an entry condition buys as soon as its leg is free and its contract has a live price. */
    async tryImmediateEntry(rule, legKey) {
        if (!this.isImmediateEntry(rule) || !this.mayBuyNow(rule, legKey)) return;
        const contract = await this.contractOfLeg(rule, legKey);
        // A lot can have changed while the contract was looked up.
        if (!contract || !this.mayBuyNow(rule, legKey)) return;
        if (!(this.latestLtp(contract.symbol) > 0)) {
            void this.subscribe(contract);
            this.trades.notBought(legKey, `There is no live price of ${contract.symbol} yet`);
            return;
        }
        await this.tryLegEntry({
            rule,
            legKey,
            contract,
            // Filters judge the forming candle if there is one (filterBar decides), else the last closed ones.
            candle: this.candleAggregator?.getActiveCandle?.(contract.symbol, rule.timeframe) || null,
            tickMode: true,
            signalSymbol: contract.symbol,
            direction: 'BULLISH',
            eventMeta: { kind: 'clock', receivedAt: Date.now(), startedPerf: performance.now() }
        });
    }

    async stepLeg(rule, legKey, nowMinutes) {
        await super.stepLeg(rule, legKey, nowMinutes);
        await this.tryImmediateEntry(rule, legKey);
    }

    /** Check one open leg for a rule exit on this event and place it. Returns the order as a promise, or null. */
    tryLegExit({ rule, legKey, candle, tickMode, signalSymbol, direction, eventMeta }) {
        const trigger = {};
        if (!this.evaluateExit(rule, candle, tickMode, signalSymbol, direction, trigger, legKey, eventMeta)) {
            this.reportConfirmWait({ rule, legKey, candle, tickMode, symbolOverride: signalSymbol, eventMeta, trigger });
            return null;
        }
        if (this.needsMultiBarHistory(rule) && !this.historyReady(signalSymbol, rule.timeframe)) {
            // Exits still act (a missed exit is worse than one judged on fewer bars); say so.
            trigger.historyLoaded = false;
        }
        return this.exitLeg(rule, legKey, 'ALGO_EXIT_TRIGGER', { candle, eventMeta, trigger });
    }

    async processRule(rule, event) {
        if (this.signalInterval(rule) === event.interval) this.readTurns(rule, event);
        return super.processRule(rule, event);
    }

    async processCandleEvent(event) {
        await super.processCandleEvent(event);
        if (this.pendingConfirmChecks.length > 0) this.runConfirmChecks();
        this.emitStatusThrottled();
    }

    // ---------------------------------------------------------------- multi-account signals

    /** A signal of the Accounts page: the same order in every chosen account, at the same time. */
    async executeSignal(signal) {
        if (this.stopAll) throw new Error('Global trading stop is active');

        const side = String(signal.side || '').toUpperCase();
        if (!['BUY', 'SELL', 'EXIT'].includes(side)) throw new Error('Signal side must be BUY, SELL or EXIT');

        const instrument = this.instrumentService.getBySymbol(signal.symbol);
        if (!instrument) throw new Error(`Symbol not found: ${signal.symbol}`);

        const signalId = String(signal.signalId || crypto.createHash('sha256').update(JSON.stringify({
            symbol: instrument.symbol,
            side,
            quantity: signal.quantity || null,
            price: signal.price || null,
            timestampBucket: Math.floor(Date.now() / this.fingerprintTtlMs)
        })).digest('hex'));
        if (this.executions.has(signalId)) return { ok: true, duplicate: true, signalId, results: [] };

        // Known from here on, so a second click does not send it again.
        const execution = { signalId, symbol: instrument.symbol, side, at: Date.now(), results: [] };
        this.executions.set(signalId, execution);
        setTimeout(() => this.executions.delete(signalId), this.fingerprintTtlMs * 20).unref?.();

        const { accounts } = this.accountManager;
        const accountIds = Array.isArray(signal.accountIds) ? signal.accountIds : Array.from(accounts.keys());
        execution.results = await Promise.all(accountIds
            .filter((accountId) => accounts.get(accountId)?.enabled)
            .map((accountId) => this.executeSignalFor(accountId, { ...signal, side, instrument })));
        return { ok: true, duplicate: false, signalId, results: execution.results };
    }

    async executeSignalFor(accountId, { side, instrument, quantity, price, exitSide, productType = 'INTRADAY', variety = 'NORMAL' }) {
        const account = this.accountManager.accounts.get(accountId);
        const units = Number(quantity || account.quantity) * Math.max(1, Number(instrument.lotSize || account.lotSize || 1));
        const result = { accountId, label: account.label, status: 'PENDING', quantity: units, orderId: null, error: null, at: Date.now() };
        if (!account.brokerRouter.isPaperMode() && !env.ENABLE_TRADING) {
            return { ...result, status: 'BLOCKED', error: 'Live trading is disabled on this server' };
        }
        const quote = this.latestQuote(instrument.symbol);
        const refPrice = Number(price || quote?.ltp) || 0;
        const { symbol, token, exchange } = instrument;
        try {
            let sent;
            let ended;
            if (side === 'EXIT') {
                const exit = await this.riskService.exitPosition({
                    symbol, quantity: units, reason: 'SIGNAL_EXIT', price: refPrice, contract: { token, exchange, productType, side: exitSide === 'BUY' ? 'SELL' : 'BUY', accountId }
                });
                if (!exit) return { ...result, status: 'REJECTED', error: 'There is nothing to close, or it is being closed already' };
                ({ sent, ended } = exit);
            } else {
                if (!(refPrice > 0)) return { ...result, status: 'REJECTED', error: `There is no live price of ${symbol} yet` };
                sent = await this.accountManager.executeOrder({
                    accountId,
                    riskService: this.riskService,
                    entryPrice: refPrice,
                    marketQuote: quote,
                    params: {
                        variety,
                        tradingsymbol: symbol,
                        symboltoken: token,
                        transactiontype: side,
                        exchange,
                        ordertype: 'LIMIT',
                        automated: true,
                        producttype: productType,
                        duration: 'DAY',
                        price: String(price || marketableLimitPrice(refPrice, side, 0.05, this.accountManager.getSlippageLimits())),
                        squareoff: '0',
                        stoploss: '0',
                        quantity: String(units)
                    }
                });
                if (!sent.pending && !sent.outcome) return { ...result, status: 'REJECTED', orderId: sent.orderId, error: sent.error };
                ended = sent.pending ? sent.settled : Promise.resolve(sent.outcome);
            }
            const outcome = await waitAtMost(ended, SIGNAL_WAIT_MS);
            return {
                ...result,
                orderId: sent.orderId,
                status: outcome?.status || 'WAITING',
                quantity: outcome?.filledQty || units,
                error: outcome?.filledQty > 0 ? null : (outcome?.text || outcome?.reason || null)
            };
        } catch (error) {
            account.lastError = error.message;
            return { ...result, status: 'FAILED', error: error.message };
        }
    }
}
