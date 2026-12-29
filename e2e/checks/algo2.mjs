// Checks the rule of Algo 2 with made-up prices:  node algo2.mjs [part ...]   (ALL=1 shows all details, LOG=1 the app's log)
//
// The rule: the price at ON is the Initial. Above it there is a trade, at it or below it there is none.
//
// The clock is made up too: a minute passes as soon as its prices were played. The part "live" needs a clock that runs,
// because its pretended broker takes a while to answer:  node --import ./e2e/checks/at11.mjs e2e/checks/algo2.mjs live
import fs from 'node:fs';
import path from 'node:path';
import { check, finish, liveBroker, load, opt, sleep, start, strike } from './algoworld.mjs';

const { installSimClock } = await load('automation/replayEngine.js');
const { istMinutes } = await load('services/istTime.js');
const { HistoricalCandleService } = await load('services/historicalCandleService.js');
const { angelRateGate } = await load('broker/angelRateGate.js');

const A = 'AAA-EQ';
const [CE, PE] = [opt(25400, 'CE'), opt(25400, 'PE')];
const ON = { id: 'h1', enabled: true, lots: 1, tradingsymbol: A, exchange: 'NSE' };
const BOTH = { id: 'h1', enabled: true, lots: 1, exchange: 'NSE', ...strike() };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const wanted = process.argv.slice(2);
const live = wanted.includes('live');
const clock = live ? null : installSimClock(0);
const timeOf = (hhmm) => Date.parse(`2026-12-24T${hhmm}:00+05:30`);

const settle = async (w) => {
    await w.pipeline.idle();
    await new Promise((resolve) => setImmediate(resolve));
    await w.pipeline.idle();
};

/** Prices one after the other in the running minute, two seconds apart. */
async function prices(w, list, symbol = A, spread = 0.05) {
    for (const ltp of list) {
        clock.set(clock.get() + 2_000);
        w.pipeline.ingestTick(w.ref(symbol), { ltp, bid: ltp - spread, ask: ltp + spread, exchangeTimestamp: clock.get() }, clock.get());
        await settle(w);
    }
}

/** The minute ends: its candles close, and the clock of the app goes on by a second. */
async function minuteEnds(w) {
    clock.set((Math.floor(clock.get() / 60_000) + 1) * 60_000 + 300);
    w.candles.flushDueCandles(clock.get());
    await settle(w);
    await w.algo2.refreshScheduleStates();
}

/** A small app at this time of a trading day, with Algo 2 off. */
async function world(hhmm = '10:00', options = {}) {
    clock.set(timeOf(hhmm));
    return start({ rules: [], rules2: [{ ...ON, enabled: false }], minute: istMinutes(), ...options });
}

/** Algo 2 is switched on at this price: that is the Initial. */
async function switchedOn(price = 100, hhmm = '10:00', options = {}) {
    const w = await world(hhmm, options);
    await prices(w, [price]);
    await w.algo2.saveRule(ON);
    await settle(w);
    return w;
}

const trades = (w) => w.algo2.trades.log.map((row) => (row.side === 'BUY' ? `BUY ${row.triggerPrice}` : `SELL ${row.triggerPrice} ${row.reason}`));
const note = (w, key = 'h1') => w.algo2.getStatus().legNotes[key]?.text;
const initial = (w, key = 'h1') => w.algo2.getStatus().initials[key]?.price ?? null;

const parts = {
    async buys() {
        const w = await switchedOn(100);
        const on = [initial(w), w.leg2(), trades(w).length];
        await prices(w, [100, 99.95, 90, 97, 99, 100]);
        const below = trades(w).length;
        await prices(w, [100.05]);
        const { initialPoint, fillPrice, quantity } = w.open2() || {};
        check('ON buys nothing: the price of that moment is the Initial', same(on, [100, 'SCANNING_GREEN_ENTRY', 0]), on);
        check('at the Initial and below it nothing is bought, also not while the price rises there', below === 0, trades(w));
        check('the first price above the Initial buys at once, filled at the ask', same(trades(w), ['BUY 100.05']) && initialPoint === 100 && fillPrice === 100.1 && quantity === 1, { log: trades(w), entry: w.open2() });

        const v = await world('10:00', { rules2: [ON] });
        const without = [initial(v), v.leg2()];
        await prices(v, [250]);
        const first = [initial(v), trades(v).length];
        await prices(v, [251]);
        check('ON without a price yet: the first one is the Initial', same(without, [null, 'SCANNING_GREEN_ENTRY']) && same(first, [250, 0]) && same(trades(v), ['BUY 251']), { without, first, log: trades(v) });
    },

    async sells() {
        const cases = [
            ['up and up: the trade stays open', [101, 107, 112, 130, 180], []],
            ['far above and back to 5 above the Initial: it stays open', [101, 118, 111, 105.05, 105, 104.95], []],
            ['down to just above the Initial: it stays open', [101, 118, 100.05], []],
            ['back at exactly the Initial: sold at once', [101, 118, 100], ['SELL 100 INITIAL_STOP']],
            ['a jump below the Initial: sold at once', [101, 118, 92], ['SELL 92 INITIAL_STOP']],
            ['never far above, and back below: sold', [100.05, 99.95], ['SELL 99.95 INITIAL_STOP']]
        ];
        for (const [name, list, expected] of cases) {
            const w = await switchedOn(100);
            await prices(w, list);
            check(name, same(trades(w).slice(1), expected) && Boolean(w.open2()) === (expected.length === 0), { list, log: trades(w), entry: w.open2() });
        }
        const w = await switchedOn(100);
        for (let m = 0; m < 5; m += 1) {
            await prices(w, [102 + m, 101 + m, 103 + m]);
            await minuteEnds(w);
        }
        check('one trade for the whole rise, over many minutes', same(trades(w), ['BUY 102']) && Boolean(w.open2()), trades(w));
    },

    async buysAgain() {
        const w = await switchedOn(100);
        await prices(w, [104, 99]);
        const sold = trades(w).at(-1);
        await prices(w, [95, 97, 99.5, 100]);
        const below = trades(w).length;
        await prices(w, [100.05]);
        check('after a sale it buys only when the price comes back above the same Initial, in the same minute too', sold === 'SELL 99 INITIAL_STOP' && below === 2 && same(trades(w).slice(2), ['BUY 100.05']) && initial(w) === 100 && w.open2()?.initialPoint === 100, { sold, below, log: trades(w), initial: initial(w) });

        const v = await switchedOn(100);
        await prices(v, [104, 98]);
        await minuteEnds(v);
        await prices(v, [92, 94, 97]); // a green candle below the Initial
        await minuteEnds(v);
        await prices(v, [97, 99]);
        await minuteEnds(v);
        const green = trades(v).length;
        await prices(v, [103]);
        check('green candles below the Initial buy nothing, and no red candle is needed', green === 2 && same(trades(v).slice(2), ['BUY 103']), { green, log: trades(v) });
    },

    async bothSides() {
        const w = await world('10:00', { rules2: [{ ...BOTH, enabled: false }] });
        await prices(w, [25410], 'Nifty 50');
        await prices(w, [100], CE);
        await prices(w, [200], PE);
        await w.algo2.saveRule(BOTH);
        await settle(w);
        const on = [w.algo2.getStatus().legContracts.h1?.CE?.symbol, initial(w, 'h1:CE'), initial(w, 'h1:PE')];
        await prices(w, [103], CE);
        await prices(w, [195], PE);
        const first = [w.open2('h1:CE')?.initialPoint, Boolean(w.open2('h1:PE'))];
        // The at-the-money strike moves: the sides stay on theirs.
        await prices(w, [25510], 'Nifty 50');
        await prices(w, [204], PE);
        check('the call and the put have their own Initials, and their strikes stay', same(on, [CE, 100, 200]) && same(first, [100, false]) && w.open2('h1:CE')?.symbol === CE && w.open2('h1:PE')?.symbol === PE && w.open2('h1:PE')?.initialPoint === 200, { on, first, log: w.log2() });
        await prices(w, [100], CE);
        check('one side is sold, the other one stays', !w.open2('h1:CE') && Boolean(w.open2('h1:PE')), w.log2());
    },

    async refused() {
        const w = await switchedOn(100, '10:00', { money: 102 });
        await prices(w, [103]);
        const first = [trades(w).length, /NOT_ENOUGH_CASH/.test(note(w)), w.algo2.misses.length];
        clock.set(clock.get() + 40_000);
        await prices(w, [105, 110, 100.05]);
        await minuteEnds(w);
        await prices(w, [100.1]);
        const above = [trades(w).length, w.algo2.misses.length];
        await prices(w, [100, 100.05]);
        check('a refused buy gives a message and a cross, and is not tried again by itself, also not when the money is enough', same(first, [0, true, 1]) && same(above, [0, 1]), { first, above, misses: w.algo2.misses });
        check('it buys when the price was back at the Initial and goes above it', same(trades(w), ['BUY 100.05']) && !note(w), { log: trades(w), note: note(w) });
    },

    async stopped() {
        const kinds = {
            'STOP ALL': [(w) => w.algo2.setStopAll(true), (w) => w.algo2.setStopAll(false), /STOP ALL/],
            'a halt of the risk rules': [(w) => w.risk.halt('CONSECUTIVE_SL_LIMIT'), (w) => w.risk.resetHalt(), /risk rules/],
            'the comparison with the broker': [(w) => w.algo2.setStartupSynced(false), (w) => w.algo2.setStartupSynced(true), /checking the broker/]
        };
        for (const [name, [stop, go, text]] of Object.entries(kinds)) {
            const w = await switchedOn(100);
            await stop(w);
            await prices(w, [99, 103]);
            const during = [trades(w).length, w.algo2.misses.length, text.test(w.algo2.misses[0]?.text)];
            await go(w);
            await w.algo2.refreshScheduleStates();
            const state = w.leg2();
            await prices(w, [104, 108]);
            const late = trades(w).length;
            await prices(w, [100, 101]);
            check(`going above the Initial during ${name} is only reported; later it buys at the next cross`, same(during, [0, 1, true]) && state === 'SCANNING_GREEN_ENTRY' && late === 0 && same(trades(w), ['BUY 101']) && initial(w) === 100, { during, state, late, log: trades(w), misses: w.algo2.misses });
        }
        const w = await switchedOn(100);
        await prices(w, [105]);
        w.algo1.setStopAll(true);
        w.algo2.setStopAll(true);
        await w.risk.exitAll('STOP_ALL_EXIT');
        await settle(w);
        check('STOP ALL sells the open trade', !w.open2() && w.log2().at(-1)[4] === 'STOP_ALL_EXIT', w.log2());
    },

    async offAndOn() {
        const w = await switchedOn(100);
        await prices(w, [106]);
        await w.algo2.saveRule({ ...ON, enabled: false });
        await settle(w);
        const off = [trades(w).at(-1), w.leg2(), initial(w)];
        await prices(w, [99, 107, 112]);
        const none = trades(w).length;
        await w.algo2.saveRule(ON);
        await settle(w);
        const again = [initial(w), trades(w).length];
        await prices(w, [111, 112.05]);
        check('OFF sells at once and buys nothing; ON again starts with the price of that moment', same(off, ['SELL 106 SWITCHED_OFF', 'DISABLED', null]) && none === 2 && same(again, [112, 2]) && same(trades(w).slice(2), ['BUY 112.05']), { off, none, again, log: trades(w) });
    },

    async restart() {
        const w = await switchedOn(100);
        await prices(w, [111, 110]);
        await w.stop();
        const v = await start({ from: w, rules2: [], minute: istMinutes() });
        const kept = [v.open2()?.initialPoint, initial(v)];
        await prices(v, [100.05]);
        const open = Boolean(v.open2());
        await prices(v, [100]);
        check('after a restart an open trade is still sold at its Initial', same(kept, [100, 100]) && open && trades(v).at(-1) === 'SELL 100 INITIAL_STOP', { kept, open, log: trades(v) });
        await v.stop();
        const u = await start({ from: v, rules2: [], minute: istMinutes() });
        await prices(u, [98, 101]);
        check('and the next buy is above the same Initial', initial(u) === 100 && trades(u).at(-1) === 'BUY 101', { initial: initial(u), log: trades(u) });
    },

    /** The files of the version before (it bought on green Heikin-Ashi candles): it had no Initial of its own for a side. */
    async oldState() {
        const afterUpdate = async (enabled, open = true) => {
            const w = await switchedOn(100);
            if (open) await prices(w, [104]);
            await w.stop();
            const file = path.join(w.own, 'ha-hold-state.json');
            const { initials, activeEntries, ...state } = JSON.parse(fs.readFileSync(file, 'utf8'));
            const watches = { h1: { contract: initials.h1.contract, choice: initials.h1.choice, redSince: null, ...(enabled ? {} : { over: true }) } };
            const entries = open ? { h1: { ...activeEntries.h1, initialPoint: 104, peak: 104 } } : {};
            fs.writeFileSync(file, JSON.stringify({ ...state, activeEntries: entries, watches }));
            const rulesFile = path.join(w.own, 'algo-rules-haHold.json');
            const saved = JSON.parse(fs.readFileSync(rulesFile, 'utf8'));
            fs.writeFileSync(rulesFile, JSON.stringify({ ...saved, rules: saved.rules.map((rule) => ({ ...rule, enabled, chartType: 'heikin', entryTrigger: { mode: 'HA_GREEN_CLOSE' } })) }));
            // Nothing knows a price of it before the first one comes in.
            delete w.latest[A];
            w.paper.quotes.delete(A);
            return start({ from: w, rules2: [], minute: istMinutes() });
        };
        // An order without a price looks for one with a timer of its own.
        const seconds = async (w, count) => {
            for (let i = 0; i < count; i += 1) {
                clock.set(clock.get() + 1_000);
                await sleep(300);
                await w.algo2.refreshScheduleStates();
                await settle(w);
            }
        };

        const off = await afterUpdate(false);
        const before = [Boolean(off.open2()), off.algo2.ruleStore.rules[0].entryTrigger.mode, off.algo2.ruleStore.rules[0].chartType];
        await seconds(off, 2);
        const without = trades(off).length;
        await prices(off, [170]);
        await seconds(off, 3);
        check('an open trade of the version before, whose rule is off, is sold with the first price', same(before, [true, 'ABOVE_INITIAL', 'candle']) && without === 1 && same(off.log2().at(-1).slice(1), ['SELL', 1, 169.95, 'SWITCHED_OFF']) && !off.open2(), { before, without, log: off.log2() });

        const on = await afterUpdate(true);
        await prices(on, [120, 109, 106]);
        const held = Boolean(on.open2());
        await prices(on, [103]);
        await minuteEnds(on);
        await prices(on, [103, 103.05]);
        check('while its rule is on, it is sold at its own Initial, and then the side starts with a new one', held && same(trades(on), ['BUY 104', 'SELL 103 INITIAL_STOP', 'BUY 103.05']) && initial(on) === 103, { held, log: trades(on), initial: initial(on) });

        const idle = await afterUpdate(true, false);
        await prices(idle, [140, 141]);
        check('without an open trade the first price after the update is the Initial', initial(idle) === 140 && same(trades(idle), ['BUY 141']), { initial: initial(idle), log: trades(idle) });
    },

    async times() {
        const w = await world('09:13', { rules2: [ON] });
        await prices(w, [100, 105]);
        const early = [w.leg2(), initial(w)];
        // Ten seconds without a new price: the backend calls it old.
        w.latest[A].stale = true;
        await minuteEnds(w);
        await minuteEnds(w);
        const open = [w.leg2(), initial(w), trades(w).length];
        await prices(w, [130]);
        const first = [initial(w), trades(w).length];
        await prices(w, [131]);
        check('before 09:15 there is no Initial; the first price of the market is it', same(early, ['WAITING_FOR_START_TIME', null]) && same(open, ['SCANNING_GREEN_ENTRY', null, 0]) && same(first, [130, 0]) && same(trades(w), ['BUY 131']), { early, open, first, log: trades(w) });

        const v = await switchedOn(100, '15:13');
        await prices(v, [104]);
        await minuteEnds(v);
        await prices(v, [106]);
        await minuteEnds(v);
        await prices(v, [99, 104]);
        await minuteEnds(v);
        check('at 15:15 the open trade is sold, and nothing is bought any more', same(trades(v), ['BUY 104', 'SELL 106 SQUARE_OFF_TIME']) && v.leg2() === 'SQUARED_OFF', { log: trades(v), leg: v.leg2() });
    },

    async universal() {
        const w = await world('10:00', { rules2: [{ ...BOTH, enabled: false }], settings2: { risk: { universal_profit_mode: 'PERCENT', universal_profit_value: 10 } } });
        await prices(w, [25410], 'Nifty 50');
        await prices(w, [100], CE);
        await prices(w, [100], PE);
        await w.algo2.saveRule(BOTH);
        await settle(w);
        await prices(w, [101], CE);
        await prices(w, [101], PE);
        const both = [w.algo2.trades.open.size, w.algo2.universalTarget()];
        await prices(w, [115], CE);
        const almost = w.algo2.trades.open.size;
        await prices(w, [125], CE);
        await w.algo2.refreshScheduleStates();
        const done = [w.algo2.trades.open.size, w.leg2('h1'), w.log2().slice(2).every((row) => row[4] === 'HA_UNIVERSAL_PROFIT')];
        await prices(w, [90, 104], CE);
        await prices(w, [90, 104], PE);
        await minuteEnds(w);
        check('the universal profit in % of the money put in sells both sides and ends the day', both[0] === 2 && Math.abs(both[1] - 1313.65) < 1 && almost === 2 && same(done, [0, 'PROFIT_TARGET_DONE', true]) && w.log2().length === 4, { both, almost, done, log: w.log2() });
    },

    async newDay() {
        const w = await switchedOn(100);
        await prices(w, [103, 99]);
        const before = [initial(w), trades(w).length];
        w.algo2.dayKey = '2020-01-01';
        await w.algo2.refreshScheduleStates();
        await prices(w, [98]);
        check('a new day starts with an empty list and a new Initial', same(before, [100, 2]) && trades(w).length === 0 && [99, 98].includes(initial(w)), { before, initial: initial(w), log: trades(w) });
    },

    async sameContractAsAlgo1() {
        const w = await switchedOn(100, '10:00', { rules: [{ id: 'r1', enabled: true, lots: 1, tradingsymbol: A, exchange: 'NSE', entryTrigger: { mode: 'CANDLE_GREEN_TICK' }, exitTrigger: { mode: 'RISK_ONLY' } }] });
        await prices(w, [99]);
        await minuteEnds(w);
        await prices(w, [97, 97.5, 98]);
        const algo1 = w.log().length;
        await prices(w, [101]);
        check('a contract that Algo 1 holds is not bought, and the screen says why', algo1 === 1 && trades(w).length === 0 && /held by Algo 1/.test(note(w)) && w.algo2.misses.length === 1, { algo1: w.log(), log: trades(w), note: note(w) });
    },

    /** The candles of the charts: minutes that the app did not see are filled with the candles of the broker. */
    async lostMinutes() {
        const row = ([open, close], i, from) => ({ time: timeOf(from) / 1000 + i * 60, open, close, high: Math.max(open, close), low: Math.min(open, close), volume: 1 });
        const lost = [[100, 200], [200, 200], [200, 199], [199, 197], [197, 194]].map((bar, i) => row(bar, i, '10:01'));
        const outage = async (backAt, answer) => {
            const w = await world('10:00');
            w.candles.watchedSince.set(A, timeOf('09:15'));
            await prices(w, [100, 100]);
            await minuteEnds(w);
            await prices(w, [100]);
            w.candles.unwatch(A);
            await minuteEnds(w);
            clock.set(timeOf('10:05') + backAt - 2_000);
            await prices(w, [195, 194]);
            await minuteEnds(w);
            clock.set(clock.get() + 5_000);
            const service = new HistoricalCandleService({ async getValidSession() {}, getSdk: () => ({ access_token: 'x', root: 'http://broker.test' }) }, w.candles);
            service.wanted.set(A, { exchange: 'NSE', symboltoken: '1' });
            // The made-up clock went back since the last question to the broker.
            angelRateGate.history.clear();
            angelRateGate.lastGlobalReadAt = 0;
            const { fetch } = globalThis;
            globalThis.fetch = async () => new Response(JSON.stringify({ status: true, data: answer.map((bar) => [bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume]) }));
            await service.repairCandles(A);
            globalThis.fetch = fetch;
            service.wanted.clear();
            return w.candles.getHistory(A, 'ONE_MINUTE').filter((bar) => bar.time >= timeOf('10:01') / 1000);
        };
        for (const [text, backAt] of [['', 20_000], [', also when the first price comes in the first second of a minute', 0]]) {
            const filled = await outage(backAt, lost);
            check(`the minutes of a lost connection are filled with the candles of the broker${text}`, same(filled.map((bar) => [bar.open, bar.close]), lost.map((bar) => [bar.open, bar.close])) && !filled.some((bar) => bar.partial), filled);
        }
        // Nobody traded in the minute in which the connection came back: the broker has no candle of it, but a later one.
        const quiet = await outage(20_000, [...lost.slice(0, -1), row([194, 192], 0, '10:06')]);
        check('a minute without a trade at the broker is not missing', quiet.length === lost.length && !quiet.some((bar) => bar.partial), quiet);
    },

    /** Random prices for hours: every buy and every sale is the one that the rule says, written down here a second time. */
    async randomPrices() {
        const random = (seed) => () => {
            seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
            return seed / 2_147_483_648;
        };
        const totals = {};
        let wrong = null;
        for (let seed = 1; seed <= 8 && !wrong; seed += 1) {
            const next = random(seed);
            const w = await world('09:20', { rules2: [{ ...BOTH, enabled: false }] });
            await prices(w, [25410], 'Nifty 50');
            await prices(w, [200], CE);
            await prices(w, [200], PE);
            await w.algo2.saveRule(BOTH);
            await settle(w);
            const model = Object.fromEntries([CE, PE].map((symbol) => [symbol, { price: 200, trade: false, log: [] }]));
            for (let m = 0; m < 120; m += 1) {
                for (let t = 0; t < 24; t += 1) {
                    const symbol = next() < 0.5 ? CE : PE;
                    const side = model[symbol];
                    // It is drawn back to the Initial a little, so that it crosses it often.
                    side.price = Math.round((side.price + (200 - side.price) * 0.04 + (next() - 0.5) * (next() < 0.1 ? 12 : 3)) * 20) / 20;
                    await prices(w, [side.price], symbol);
                    if (side.trade !== side.price > 200) {
                        side.trade = !side.trade;
                        side.log.push(side.trade ? `BUY ${side.price}` : `SELL ${side.price} INITIAL_STOP`);
                    }
                }
                await minuteEnds(w);
            }
            for (const symbol of [CE, PE]) {
                const real = w.algo2.trades.log.filter((row) => row.symbol === symbol).map((row) => (row.side === 'BUY' ? `BUY ${row.triggerPrice}` : `SELL ${row.triggerPrice} ${row.reason}`));
                const { log } = model[symbol];
                const at = log.findIndex((line, i) => line !== real[i]);
                if (at >= 0 || real.length !== log.length) wrong ??= { seed, symbol, at, rule: log.slice(Math.max(0, at - 3), at + 3), real: real.slice(Math.max(0, at - 3), at + 3), lengths: [log.length, real.length] };
                for (const line of real) {
                    const kind = line.replace(/ [\d.]+/, '');
                    totals[kind] = (totals[kind] || 0) + 1;
                }
            }
        }
        check('random prices: all buys and sales are those of the rule', !wrong && totals.BUY > 800, { wrong, totals });
        console.error('random prices:', JSON.stringify(totals));
    }
};

/** Real orders, at a pretended broker that takes a while to answer. The minutes come from the exchange times of the prices. */
const liveParts = {
    async live() {
        const at = Math.ceil(Date.now() / 60_000) * 60_000;
        const world2 = async (script) => {
            const broker = liveBroker(script, 120);
            const w = await start({ rules: [], rules2: [ON], live: broker, minute: 660 });
            let now = at;
            const play = async (list) => {
                for (const ltp of list) {
                    now += 2_000;
                    w.pipeline.ingestTick(w.ref(A), { ltp, bid: ltp - 0.05, ask: ltp + 0.05, exchangeTimestamp: now }, Date.now());
                    await settle(w);
                    await sleep(3);
                }
            };
            await play([100]);
            return { w, broker, play };
        };
        const orders = (broker, side) => broker.st.orders.filter((o) => o.transactiontype === side).length;
        {
            const { w, broker, play } = await world2([]);
            await play([101, 102, 103]);
            const during = [w.leg2(), orders(broker, 'BUY') <= 1];
            await sleep(900);
            const entry = { ...w.open2() };
            broker.st.script.push({ fill: 0 });
            for (let i = 0; i < 12; i += 1) await play([99 - i / 10]);
            const selling = [w.leg2(), orders(broker, 'SELL')];
            await sleep(3_400);
            check('real orders: one buy; one sale at a time, tried again until it is sold', same(during, ['ENTERING', true]) && orders(broker, 'BUY') === 1 && entry.initialPoint === 100 && entry.quantity === 1 && same(selling, ['EXITING', 1]) && !w.open2() && !broker.st.net[A] && w.log2().length === 2 && w.log2()[1][4] === 'INITIAL_STOP', { during, entry, selling, orders: broker.st.orders.map((o) => [o.transactiontype, o.status, o.filledshares]), log: w.log2() });
        }
        {
            const { w, broker, play } = await world2([{ refuse: 'Insufficient funds' }]);
            await play([101]);
            await sleep(600);
            const first = [/Insufficient funds/.test(note(w)), w.algo2.misses.length];
            await play([107, 110, 105]);
            await sleep(400);
            const above = [orders(broker, 'BUY'), w.algo2.misses.length];
            await play([99, 101]);
            await sleep(600);
            check('a buy that the broker refuses is reported once; the next cross of the Initial is tried again', same(first, [true, 1]) && same(above, [0, 1]) && orders(broker, 'BUY') === 1 && Boolean(w.open2()), { first, above, orders: broker.st.orders, misses: w.algo2.misses });
        }
        {
            const { w, play } = await world2([]);
            await play([101, 98]); // it falls while the order is on its way
            await sleep(900);
            await play([98]);
            await sleep(900);
            check('a price that fell while the buy was on its way sells with the next price', same(w.log2().map((row) => [row[1], row[4]]), [['BUY', 'ABOVE_INITIAL'], ['SELL', 'INITIAL_STOP']]), w.log2());
        }
        {
            const { w, broker, play } = await world2([]);
            await play([101]);
            await sleep(900);
            await play([99, 103]); // it is above again while the sale is on its way
            await sleep(900);
            await play([104]);
            await sleep(900);
            check('a price that rose again while the sale was on its way buys again after it', same(w.log2().map((row) => row[1]), ['BUY', 'SELL', 'BUY']) && broker.st.net[A] === 1 && Boolean(w.open2()), { log: w.log2(), net: broker.st.net });
        }
    }
};

const chosen = live ? liveParts : parts;
for (const [name, run] of Object.entries(chosen)) {
    if (wanted.length > 0 && !wanted.includes(name)) continue;
    await run().catch((error) => check(name, false, error.stack));
}
finish();
