import { candleDirection } from '../../../shared/indicators/candleColor.js';

const IST_OFFSET_SEC = 19800; // +05:30

function istDayKey(timeSec) {
    return Math.floor((Number(timeSec) + IST_OFFSET_SEC) / 86400);
}

/**
 * Evaluates trade state strictly from the Original Chart's OHLC bars (once the
 * latest trading day starts) and returns per-bar colors for the HA Hold Chart:
 *  - When a green trade starts on the Original Chart -> GREEN, keeping it GREEN
 *    while price stays above the initial trade entry level (bar.open).
 *  - If price touches the initial trade entry level (bar.low <= entryLevel) -> RED.
 *  - If a green trade triggers again after that -> GREEN again until price
 *    touches that trade's initial entry level.
 */
export function evaluateHaHoldFromOriginal(originalBars) {
    const colorByTime = {};
    if (!Array.isArray(originalBars) || originalBars.length === 0) {
        return { colorByTime, state: 'IDLE', entryLevel: null };
    }

    const latestDay = istDayKey(originalBars[originalBars.length - 1].time);
    let state = 'IDLE'; // 'IDLE' | 'GREEN' | 'RED'
    let entryLevel = null;

    for (const bar of originalBars) {
        if (!bar || !Number.isFinite(Number(bar.time))) continue;
        if (istDayKey(bar.time) !== latestDay) continue;

        const dir = candleDirection(bar);

        if (state === 'GREEN') {
            if (Number(bar.low) <= entryLevel) {
                state = 'RED';
                entryLevel = null;
            }
        } else if (dir === 'green') {
            state = 'GREEN';
            entryLevel = Number(bar.open);
        }

        if (state === 'GREEN') {
            colorByTime[bar.time] = 'green';
        } else if (state === 'RED') {
            colorByTime[bar.time] = 'red';
        }
    }

    return { colorByTime, state, entryLevel };
}
