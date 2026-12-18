import { candleDirection } from '../../../shared/indicators/candleColor.js';
import { heikinAshi } from './indicators.js';

const IST_OFFSET_SEC = 19800;

function istDayKey(timeSec) {
    return Math.floor((Number(timeSec) + IST_OFFSET_SEC) / 86400);
}

/**
 * Evaluates Algo 2 (HA Hold) strictly from Original Chart bars and returns
 * per-bar colors plus a chronological event log of every Green/Red transition.
 */
export function evaluateHaHoldTimeline(originalBars) {
    const colorByTime = {};
    const events = [];
    if (!Array.isArray(originalBars) || originalBars.length === 0) {
        return { colorByTime, state: 'IDLE', entryLevel: null, events };
    }

    const latestDay = istDayKey(originalBars[originalBars.length - 1].time);
    let state = 'IDLE';
    let entryLevel = null;
    let hadTrade = false;

    for (const bar of originalBars) {
        if (!bar || !Number.isFinite(Number(bar.time))) continue;
        if (istDayKey(bar.time) !== latestDay) continue;

        const dir = candleDirection(bar);

        if (state === 'GREEN') {
            if (Number(bar.low) <= entryLevel) {
                events.push({
                    time: bar.time,
                    type: 'ENTRY_TOUCHED_RED',
                    price: entryLevel,
                    entryLevel,
                    detail: `Touched entry ₹${entryLevel.toFixed(2)} → RED`
                });
                state = 'RED';
                entryLevel = null;
            }
        } else if (dir === 'green') {
            state = 'GREEN';
            entryLevel = Number(bar.open);
            events.push({
                time: bar.time,
                type: hadTrade ? 'GREEN_RETRIGGER' : 'GREEN_START',
                price: Number(bar.close),
                entryLevel,
                detail: `${hadTrade ? 'Green re-triggered' : 'Green trade started'} (entry ₹${entryLevel.toFixed(2)})`
            });
            hadTrade = true;
        }

        if (state === 'GREEN') {
            colorByTime[bar.time] = 'green';
        } else if (state === 'RED') {
            colorByTime[bar.time] = 'red';
        }
    }

    return { colorByTime, state, entryLevel, events };
}

/**
 * Simple paper-mode simulator for Algo 2 (HA Hold) on Original Chart bars:
 *  - Enters BUY when a Green candle starts on the Original Chart
 *    (initialStop = bar.open, entryPrice = bar.close).
 *  - Exits if price touches the initial stop (bar.low <= initialStop) OR hits
 *    the configured Profit Target (bar.high >= entryPrice + targetPts).
 *  - Repeats on the next Green candle until cumulative P&L hits Universal Profit (₹),
 *    then stops trading for the day.
 */
export function simulateHaHoldOnBars(originalBars, config = {}) {
    const quantity = Math.max(1, parseInt(config.quantity || 75, 10) || 75);
    const targetPts = Math.max(0, Number(config.targetPts || 0));
    const universalProfit = Math.max(0, Number(config.universalProfit || 0));

    const colorByTime = {};
    const events = [];
    const trades = [];
    const markers = [];

    if (!Array.isArray(originalBars) || originalBars.length === 0) {
        return {
            colorByTime,
            state: 'IDLE',
            entryLevel: null,
            targetLevel: null,
            universalHit: false,
            events,
            trades,
            openPosition: null,
            markers,
            stats: { totalTrades: 0, wins: 0, losses: 0, winRate: 0, netPnl: 0, maxDrawdown: 0 }
        };
    }

    const latestDay = istDayKey(originalBars[originalBars.length - 1].time);
    let state = 'IDLE'; // 'IDLE' | 'GREEN' | 'RED' | 'DONE'
    let pos = null;
    let realizedPnl = 0;
    let universalHit = false;
    let hadTrade = false;

    const closePos = (time, exitPrice, reason, nextState) => {
        const cleanExit = Number(Number(exitPrice).toFixed(2));
        const pnl = Number(((cleanExit - pos.entryPrice) * pos.quantity).toFixed(2));
        realizedPnl = Number((realizedPnl + pnl).toFixed(2));
        trades.push({
            entryTime: pos.entryTime,
            exitTime: time,
            entryPrice: pos.entryPrice,
            exitPrice: cleanExit,
            quantity: pos.quantity,
            pnl,
            reason
        });
        markers.push({
            time,
            position: 'aboveBar',
            color: pnl >= 0 ? '#22d3ee' : '#f43f5e',
            shape: 'arrowDown',
            text: `A2 EXIT ₹${cleanExit.toFixed(2)} (${reason})`
        });
        events.push({
            time,
            type: reason,
            price: cleanExit,
            entryLevel: pos.entryLevel,
            detail: `${reason}: Exit ₹${cleanExit.toFixed(2)} | P&L ${pnl >= 0 ? '+' : ''}₹${pnl.toFixed(2)} | Day ₹${realizedPnl.toFixed(2)}`
        });
        pos = null;
        if (universalProfit > 0 && realizedPnl >= universalProfit) {
            universalHit = true;
            state = 'DONE';
            events.push({
                time,
                type: 'UNIVERSAL_PROFIT_REACHED',
                price: cleanExit,
                entryLevel: cleanExit,
                detail: `Universal Profit ₹${universalProfit.toFixed(0)} reached (Day P&L ₹${realizedPnl.toFixed(2)}) — Stopped`
            });
        } else {
            state = nextState;
        }
    };

    for (const bar of originalBars) {
        if (!bar || !Number.isFinite(Number(bar.time))) continue;
        if (istDayKey(bar.time) !== latestDay) continue;

        const dir = candleDirection(bar);

        if (pos) {
            const targetPrice = targetPts > 0 ? Number((pos.entryPrice + targetPts).toFixed(2)) : null;
            const remainingForUniversal = universalProfit > 0 ? universalProfit - realizedPnl : null;
            const universalExitPrice = remainingForUniversal !== null && remainingForUniversal > 0
                ? Number((pos.entryPrice + (remainingForUniversal / pos.quantity)).toFixed(2))
                : null;

            if (Number(bar.low) <= pos.entryLevel) {
                closePos(bar.time, pos.entryLevel, 'INITIAL_STOP', 'RED');
            } else if (universalExitPrice !== null && Number(bar.high) >= universalExitPrice
                && (targetPrice === null || universalExitPrice <= targetPrice)) {
                closePos(bar.time, universalExitPrice, 'UNIVERSAL_PROFIT_HIT', 'DONE');
            } else if (targetPrice !== null && Number(bar.high) >= targetPrice) {
                closePos(bar.time, targetPrice, 'PROFIT_TARGET_HIT', 'IDLE');
            }
        } else if (!universalHit && dir === 'green') {
            const entryLevel = Number(bar.open);
            const entryPrice = Number(bar.close);
            pos = {
                entryTime: bar.time,
                entryPrice,
                entryLevel,
                quantity
            };
            state = 'GREEN';
            markers.push({
                time: bar.time,
                position: 'belowBar',
                color: '#10b981',
                shape: 'arrowUp',
                text: `A2 BUY ₹${entryPrice.toFixed(2)}`
            });
            events.push({
                time: bar.time,
                type: hadTrade ? 'GREEN_RETRIGGER' : 'GREEN_START',
                price: entryPrice,
                entryLevel,
                detail: `${hadTrade ? 'Re-entry' : 'Entry'} ₹${entryPrice.toFixed(2)} (Initial Stop ₹${entryLevel.toFixed(2)}${targetPts > 0 ? `, Target ₹${(entryPrice + targetPts).toFixed(2)}` : ''})`
            });
            hadTrade = true;
        }

        if (state === 'GREEN') {
            colorByTime[bar.time] = 'green';
        } else if (state === 'RED') {
            colorByTime[bar.time] = 'red';
        }
    }

    const lastClose = Number(originalBars[originalBars.length - 1]?.close || 0);
    const openPosition = pos
        ? {
            ...pos,
            ltp: lastClose,
            unrealizedPnl: Number(((lastClose - pos.entryPrice) * pos.quantity).toFixed(2))
        }
        : null;

    let equity = 0;
    let peak = 0;
    let maxDrawdown = 0;
    let wins = 0;
    let losses = 0;
    for (const t of trades) {
        equity += t.pnl;
        if (equity > peak) peak = equity;
        const dd = peak - equity;
        if (dd > maxDrawdown) maxDrawdown = dd;
        if (t.pnl > 0) wins += 1;
        else if (t.pnl < 0) losses += 1;
    }
    const totalTrades = trades.length;
    const winRate = totalTrades > 0 ? Number(((wins / totalTrades) * 100).toFixed(1)) : 0;

    return {
        colorByTime,
        state,
        entryLevel: pos ? pos.entryLevel : null,
        targetLevel: pos && targetPts > 0 ? Number((pos.entryPrice + targetPts).toFixed(2)) : null,
        universalHit,
        events,
        trades,
        openPosition,
        markers,
        stats: {
            totalTrades,
            wins,
            losses,
            winRate,
            netPnl: Number(equity.toFixed(2)),
            maxDrawdown: Number(maxDrawdown.toFixed(2))
        }
    };
}

/**
 * Paper-mode rule simulator for testing Algo 1 / custom candle or Heikin-Ashi
 * rules across a recorded chart slice.
 */
export function simulateRuleOnBars(originalBars, config = {}) {
    const chartType = config.chartType === 'heikin' ? 'heikin' : 'candle';
    const stopLossPts = Math.max(0, Number(config.stopLossPts || 0));
    const targetPts = Math.max(0, Number(config.targetPts || 0));
    const quantity = Math.max(1, parseInt(config.quantity || 75, 10) || 75);
    const exitOnRed = config.exitOnRed !== false;

    if (!Array.isArray(originalBars) || originalBars.length === 0) {
        return {
            trades: [],
            openPosition: null,
            markers: [],
            stats: { totalTrades: 0, wins: 0, losses: 0, winRate: 0, netPnl: 0, maxDrawdown: 0 }
        };
    }

    const signalBars = chartType === 'heikin' ? heikinAshi(originalBars) : originalBars;
    const trades = [];
    const markers = [];
    let pos = null;

    for (let i = 0; i < originalBars.length; i += 1) {
        const raw = originalBars[i];
        const sig = signalBars[i] || raw;
        const dir = candleDirection(sig);

        if (!pos) {
            if (dir === 'green') {
                pos = {
                    entryTime: raw.time,
                    entryPrice: Number(raw.close),
                    quantity
                };
                markers.push({
                    time: raw.time,
                    position: 'belowBar',
                    color: '#10b981',
                    shape: 'arrowUp',
                    text: `BUY ₹${pos.entryPrice.toFixed(2)}`
                });
            }
            continue;
        }

        let exitPrice = null;
        let reason = null;
        if (stopLossPts > 0 && Number(raw.low) <= pos.entryPrice - stopLossPts) {
            exitPrice = Number((pos.entryPrice - stopLossPts).toFixed(2));
            reason = 'SL_HIT';
        } else if (targetPts > 0 && Number(raw.high) >= pos.entryPrice + targetPts) {
            exitPrice = Number((pos.entryPrice + targetPts).toFixed(2));
            reason = 'TARGET_HIT';
        } else if (exitOnRed && dir === 'red') {
            exitPrice = Number(raw.close);
            reason = chartType === 'heikin' ? 'HA_RED_EXIT' : 'CANDLE_RED_EXIT';
        }

        if (exitPrice !== null) {
            const pnl = Number(((exitPrice - pos.entryPrice) * pos.quantity).toFixed(2));
            trades.push({
                entryTime: pos.entryTime,
                exitTime: raw.time,
                entryPrice: pos.entryPrice,
                exitPrice,
                quantity: pos.quantity,
                pnl,
                reason
            });
            markers.push({
                time: raw.time,
                position: 'aboveBar',
                color: pnl >= 0 ? '#22d3ee' : '#f43f5e',
                shape: 'arrowDown',
                text: `SELL ₹${exitPrice.toFixed(2)} (${reason})`
            });
            pos = null;
        }
    }

    const lastClose = Number(originalBars[originalBars.length - 1]?.close || 0);
    const openPosition = pos
        ? {
            ...pos,
            ltp: lastClose,
            unrealizedPnl: Number(((lastClose - pos.entryPrice) * pos.quantity).toFixed(2))
        }
        : null;

    let equity = 0;
    let peak = 0;
    let maxDrawdown = 0;
    let wins = 0;
    let losses = 0;
    for (const t of trades) {
        equity += t.pnl;
        if (equity > peak) peak = equity;
        const dd = peak - equity;
        if (dd > maxDrawdown) maxDrawdown = dd;
        if (t.pnl > 0) wins += 1;
        else if (t.pnl < 0) losses += 1;
    }

    const totalTrades = trades.length;
    const winRate = totalTrades > 0 ? Number(((wins / totalTrades) * 100).toFixed(1)) : 0;

    return {
        trades,
        openPosition,
        markers,
        stats: {
            totalTrades,
            wins,
            losses,
            winRate,
            netPnl: Number(equity.toFixed(2)),
            maxDrawdown: Number(maxDrawdown.toFixed(2))
        }
    };
}
