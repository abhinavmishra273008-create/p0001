/**
 * One made-up day for Algo 2 (paper mode, simulated clock): shows how a trade starts and ends.
 *   Trade 1: green candle -> buy, then the price rises to the target -> PROFIT_TARGET_HIT
 *   Trade 2: green candle -> buy, then the price falls to the stop   -> INITIAL_STOP
 *   Trade 3: green candle -> buy, held until the square-off time     -> SQUARE_OFF_TIME
 * The ticks go through the same replay as recorded ones (runReplay).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runReplay, istClock } from '../src/automation/replayEngine.js';
import { pairTrades } from '../src/automation/recordingBacktest.js';

const DAY = '2026-12-18';
const SYMBOL = 'NIFTY22DEC2625800CE';
const contract = { symbol: SYMBOL, token: '81001', exchange: 'NFO', exchangeType: 2 };
const tick = (time, ltp) => {
    const at = Date.parse(`${DAY}T${time}+05:30`);
    return { rt: at, et: at, ltp, bid: ltp, ask: ltp, sym: SYMBOL, tok: contract.token, ex: contract.exchange, xt: contract.exchangeType };
};

const ticks = [
    tick('09:21:02', 100), tick('09:21:10', 102), tick('09:21:40', 108), tick('09:22:10', 112.5),
    tick('10:00:02', 120), tick('10:00:20', 121), tick('10:01:05', 118), tick('10:01:30', 115.5),
    tick('14:00:02', 110), tick('14:00:25', 111), tick('14:30:15', 113), tick('15:14:58', 114), tick('15:15:02', 114)
];

const workDir = await mkdtemp(path.join(os.tmpdir(), 'hh-day-replay-'));
try {
    const result = await runReplay({
        ticks,
        workDir,
        instruments: [{ ...contract, name: 'NIFTY', expiry: '22DEC2026', strike: 25800, lotSize: 65, instrumentType: 'OPTIDX' }],
        haHoldRules: [{
            id: 'hh-day',
            enabled: true,
            lots: 1,
            tradingsymbol: SYMBOL,
            symboltoken: contract.token,
            exchange: contract.exchange,
            signalSource: 'CONTRACT',
            maxEntriesPerDay: 5,
            reentryDelaySec: 0,
            schedule: { startTime: '09:20', noNewEntryAfter: '14:45', squareOffTime: '15:15' },
            entryTrigger: { mode: 'CANDLE_GREEN_TICK', tickBufferPoints: 0 },
            haHold: { initialStopEnabled: true, stopBufferPts: 5, targetPts: 10 }
        }],
        haHoldSettings: { risk: { sl_enabled: false, ctc_enabled: false, pl_enabled: false } }
    });
    console.log(`\n=== ALGO 2, MADE-UP DAY ${DAY}, PAPER MODE ===`);
    for (const d of result.haHoldDecisions.filter((row) => row.action !== 'SKIP')) {
        console.log(`${istClock(d.at)} | ${d.action.padEnd(5)} | ${d.symbol} @ ${d.price} | ${d.reason} | stop ${d.stopPrice ?? '-'} target ${d.targetPrice ?? '-'}`);
    }
    const trades = pairTrades(result.haHoldTradeLog, result.lastPrices);
    console.log('\nTrades:');
    for (const t of trades) console.log(`${t.quantity} bought at ${t.entryPrice}, sold at ${t.exitPrice ?? '(still open)'} | ${t.exitReason || '-'} | net P&L ₹${Number(t.netPnl).toFixed(2)}`);
    console.log(`\nOrders: ${result.orders.length}, net P&L ₹${trades.reduce((sum, t) => sum + Number(t.netPnl || 0), 0).toFixed(2)}`);
} finally {
    await rm(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}
