// Section 1 of the report: the user's list A1 .. C6. The result of a row is worked out from the checks behind it.
// Row: [name, test, expected, actual, result, check ids]
export const SPEC = (r, a3) => {
    const g = (id) => { const x = r.get(id)?.actual; return x && typeof x === 'object' ? x : {}; };
    /** All results of a check; some checks run once for each contract ("C5-prices <contract>"). */
    const all = (id) => [...r.values()].filter((x) => x.id === id || x.id.startsWith(`${id} `));
    const add = (id, k) => all(id).reduce((q, x) => q + (Number(x.actual?.[k]) || 0), 0);
    /** FAIL if one check failed, NOT TESTED if one is missing, else PASS. */
    const S = (...ids) => { const s = ids.flatMap((id) => { const a = all(id).map((x) => x.status); return a.length ? a : ['NOT TESTED']; }); return s.includes('FAIL') ? 'FAIL' : s.includes('NOT TESTED') ? 'NOT TESTED' : 'PASS'; };
    const row = (name, test, expected, actual, ids, status) => [name, test, expected, actual, status || S(...ids), ids];
    const sum = (o, k) => Object.values(o).reduce((a, x) => a + (x?.[k] || 0), 0);
    const tot = (k) => a3.out.reduce((n, x) => n + (x[k] || 0), 0), ok = a3.out.filter((x) => x.right).length, extra = tot('extra');
    const L = a3.latency, n = (x) => Number(x).toLocaleString('en-IN');
    const sleep = g('C4-sleep'), many = g('A3-many-rules'), two = g('A3-two-rules'); const time = (x) => (x >= 1000 ? `${(x / 1000).toFixed(1)} s` : `${x} ms`);
    return [
        // ------------------------------------------------------------------ A
        row('A1', 'CE and PE charts together, Algo Automation screen', 'both visible, each with its own correct data', `Both side by side. ${g('A1a').samples} live readings and ${sum(g('A1b'), 'candlesChecked')} past candles compared with what was sent: ${(g('A1a').wrong || 0) + sum(g('A1b'), 'different')} wrong.`, ['A1a', 'A1b']),
        row('A1', 'CE and PE charts together, Option Chain screen', 'both visible', 'Only one chart, with a Call / Put switch.', ['A1c', 'X-chain-two-charts']),
        row('A2', 'Both legs selected: both orders, gap in ms', 'both orders placed', `${g('A2a').rulesWithBothLegs} of 11 rules placed both orders. Gap: median ${g('A2a').gapMedianMs} ms, worst ${g('A2a').gapWorstMs} ms. ${(g('A2a').first || []).join(' or ')} goes first.`, ['A2a', 'A2c']),
        row('A2', 'One leg is refused (its quote is 3 % above the price)', 'report what happens to the other leg', `The other leg is bought and stays open. The refused leg is tried again and again: ${g('A2b-PE').afterTheQuoteIsNormal} after its quote was normal again, ${g('A2b-CE').afterTheQuoteIsNormal}.`, ['A2b-PE', 'A2b-CE']),
        row('A2', 'One leg is accepted but not filled', 'shown as open only when it is really bought', `The other leg is bought. The waiting leg is shown as open while ${g('A2e-PE').PE?.held ?? '-'} pieces are held.`, ['A2e-PE', 'A2e-CE']),
        row('A2', 'Money for one leg only', 'one leg bought, the other refused', `Held: CE ${g('A2d').held?.CE ?? '-'}, PE ${g('A2d').held?.PE ?? '-'} pieces with a balance of ₹9,000 (each leg costs ₹6,500).`, ['A2d']),
        row('A2', 'Several rules that pick CE and PE by strike step', 'the app keeps up', `One such rule in each algo, with the option chain open: the backend stood still for up to ${time((two.longestPauseMs || [0]).at(-1))}. Longest pause after each added rule, 1 to 11: ${(many.longestPauseMs || []).map(time).join(', ')}.`, ['A3-two-rules', 'A3-freeze', 'A3-many-rules']),
        row('A3', '72 rules, one for each indicator, filter, chart type and candle mode', 'applies without a restart, fires once when its condition is met', `${ok} of 72 rules made exactly the right trades: ${n(tot('expectedTrades'))} expected, ${n(tot('appTrades'))} made. ${n(g('A3-fields').valuesCompared)} typed values were stored without a change.`, ['A3-fields'], ok === 72 ? S('A3-fields') : 'FAIL'),
        row('A3', '15 indicator settings and "Act on the live candle", changed while rules run', 'used from the next candle on, no restart', `${g('A3-settings').valuesCompared} values stored as typed. The trades after each change follow the new values.`, ['A3-settings']),
        row('A3', 'Risk settings: Stop Loss, Cost-to-Cost, Profit Lock, Universal Exit, Max SL Hits', 'applies to open trades at once, fires once', 'Each one fired once at its level, also when it was changed while a trade was open.', ['A3-SL-live', 'A3-SL', 'A3-SL-jump', 'A3-CTC', 'A3-CTC-lock', 'A3-PL', 'A3-CSL', 'A3-UE-loss', 'A3-UE-profit', 'A3-UE-percent']),
        row('A3', 'Strike by step (ITM5 to OTM5), delta and exact strike; spot signal', 'the right contract', `Steps: ${(g('A3-strike-step').wrong || []).length} wrong. Follows the ATM when the spot moves. Delta and exact strike right.`, ['A3-strike-step', 'A3-atm-follow', 'A3-delta', 'A3-exact', 'A3-spot']),
        row('A3', 'Backend restart with open trades', 'trades are found again and stay protected', 'No. Every open trade was booked as closed at an unknown price (₹0.00 on the screen). Its Stop Loss no longer works, and a rule that was still ON bought again.', ['A3-restart', 'A3-restart-sl']),
        row('A3', 'Backend restart: paper account and Max trades per day', 'same as before the restart', 'The paper account is empty after the restart. Max trades per day starts again: 15 of 15 finished rules traded a second time.', ['A3-restart-account', 'A3-restart-flat', 'A3-max-restart']),
        row('A3', 'Rules judge correct candles', 'every candle equals the ticks', `${g('A3-first-candle').wrongFirstCandle} of ${g('A3-first-candle').contracts} contracts kept a wrong first candle. The other ${n((g('A3-first-candle').candlesCompared || 0) - (g('A3-first-candle').wrongFirstCandle || 0))} candles were right.`, ['A3-first-candle']),
        row('A3', 'An exit whose order does not fill at once', 'trade stays open until it is really sold', 'The app shows the trade as closed while 65 pieces are still held, with no stop on them. Exit All then sells again and goes short.', ['U3', 'U4', 'U5', 'U7', 'U8']),
        row('A4', 'Condition matched to order sent', 'median and worst; tick or candle close for each rule', `72 rules at once: median ${L.everyOrder.median} ms, worst ${n(L.everyOrder.worst)} ms; ${tot('lateOrders')} of ${tot('orders')} orders left more than 1.5 s after the market event. One or two orders at a time: see section 3. Which rule fires when: section 2.`, [], 'PASS'),
        row('A5', 'A condition that is not met never places a trade', 'no extra trades', `${extra} extra trades in the 72-rule run. With all exits off, nothing was sold.`, ['A5-sl-off'], extra ? 'FAIL' : S('A5-sl-off')),
        // ------------------------------------------------------------------ B
        row('B1', 'Before start, at start, at end, after end', 'trades only inside the window', 'Nothing before the start or after the end. First order in the first second that allowed it. Square-off on time.', ['B1a', 'B1b', 'B1c', 'B1d', 'B1e', 'B1f', 'B1g', 'B1h']),
        row('B1', 'End time after 15:40', 'capped or refused with a clear message', '15:45 was saved without a message, and Algo 2 went on buying until 15:44.', ['B1-late-algo2', 'B1-late-trades']),
        row('B1', '"Enter Now" outside the window', 'refused', 'It bought before the start and after the end.', ['B1-manual before start (window 10:05-10:08)', 'B1-manual after end (window 10:05-10:08)']),
        row('B2', 'Entry and re-entry rule', 'one line each', 'Entry: green normal 1-minute candle inside the window. Re-entry: the same rule after the delay, not on the exit candle, up to Max Trades. Full text in section 2.', ['B2a', 'B2b', 'B2c', 'B2d']),
        row('B3', 'Initial cost = actual fill price, CE and PE separate', 'the two real fills', `CE ${g('B3').CE}, PE ${g('B3').PE}: the same in the backend, the order book and on screen.`, ['B3']),
        row('B4', 'Algo 2 chart is Heikin-Ashi', 'Heikin-Ashi candles', 'It draws normal candles. The page says "never Heikin-Ashi".', ['B4a']),
        row('B4', 'Price above cost', 'GREEN only', 'Green, also while the normal candle falls.', ['B4b', 'B4b2']),
        row('B4', 'Price below cost', 'RED', 'Not red. It shows the normal colours and the badge "ORIGINAL".', ['B4c', 'B4c2']),
        row('B4', 'Original chart beside it', 'never changes', 'It did not change.', ['B4d']),
        row('B5', 'Orders, exits and P&L use real prices, never Heikin-Ashi values', 'real traded prices', 'Heikin-Ashi values are never used. P&L matches the fills, with charges.', ['B5a']),
        row('B5', 'Price logged for an exit that was not filled', 'no price until it is filled', 'The app logged a sale at 135.55 that never happened.', ['B5b', 'B9d']),
        row('B6', 'Universal Profit reached; set profit reached', 'all trades close; that trade closes', 'Both work. Nothing enters again after Universal Profit.', ['B6a', 'B6b', 'B6c']),
        row('B7', 'Above cost, then back to cost, with C2C on and trigger 0', 'closes; not at the moment of entry', 'Closed at cost within milliseconds. It stayed open right after the entry.', ['B7a', 'B7b']),
        row('B7', 'The same with the default settings, and with a C2C trigger', 'closes', 'C2C is off by default, so the trade stays open. With trigger 10 it does not close after a rise of 5 points.', ['B7d', 'B7c']),
        row('B8', 'Straight fall below cost: chart', 'RED', 'Not red.', ['B8a']),
        row('B8', 'Straight fall below cost: does the trade stay open, which stop limits the loss', 'report', 'It stays open. There is no stop by default. Only the Initial Stop (when ticked), the Stop Loss of the risk panel, Universal Exit or the Square-Off time ends it.', ['B8b', 'B8c']),
        row('B9', 'Each exit fires once, also when the price jumps past the level', 'one exit, at the market', 'C2C, Initial Stop and Profit Target each sold once, at the market price after the jump.', ['B9a', 'B9b', 'B9c', 'B9e']),
        row('B9', 'Target touched by a single tick', 'trade closes and is really sold', 'The app says closed, but the order waits and 65 pieces are still held.', ['B9d']),
        row('B10', 'Exit All', 'both legs close, nothing enters again', 'Both closed with one order each. No new entry, also after the next green candle.', ['B10a', 'B10b', 'B10c']),
        // ------------------------------------------------------------------ C
        row('C1', '6 hours at real speed: option chain, CE and PE together', 'recording runs all the time', g('C1').text || '', ['C1']),
        row('C2', 'Tab closed for 10 minutes; all tabs refreshed', 'recording goes on', g('C2-tabs').text || '', ['C2-tabs']),
        row('C2', 'Feed dropped for 2 minutes', 'resumes by itself, gap logged', g('C2-drop').text || '', ['C2-drop']),
        row('C2', 'Backend killed and started again', 'resumes by itself, gap logged', g('C2-restart').text || '', ['C2-restart']),
        row('C3', 'Ticks sent against ticks saved, for each contract', 'none missing, duplicate or out of order', g('C3').text || '', ['C3']),
        row('C4', 'Memory and disk size', 'report', g('C4-memory').text || '', ['C4-memory']),
        row('C4', 'Does the computer sleeping stop it?', 'report', sleep.text || `Yes. A frozen backend records nothing. After waking it went on by itself. The real sleep mode of this computer was not tried.`, ['C4-sleep']),
        row('C5', 'Replay of recorded files: prices and times', 'equal to what was sent', `${n(add('C5-prices', 'candles') + add('C5-day-prices', 'candles'))} candles of ${all('C5-prices').length + all('C5-day-prices').length} files compared with the ticks that were sent: ${add('C5-prices', 'wrongCandles') + add('C5-day-prices', 'wrong')} wrong. On screen ${add('C5-prices', 'wrongOnScreen') + add('C5-day-prices', 'wrongOnScreen')} wrong.`, ['C5-prices', 'C5-day-prices']),
        row('C5', 'Replay of recorded files: volume', 'traded volume of each minute', 'The replay chart adds up the size of the last trades and shows less than was traded.', ['C5-volume']),
        row('C5', 'The live trades, written into the file', 'every fill, same price and time', `${n(add('C5-recorded-trades', 'live') + add('C5-day-trades-in-file', 'liveFills'))} live fills, ${n(add('C5-recorded-trades', 'inFile') + add('C5-day-trades-in-file', 'inFile'))} in the files.`, ['C5-recorded-trades', 'C5-day-trades-in-file']),
        row('C5', 'The rules that traded live, run again on the recording', 'the same trades', `${add('C5-trades', 'live')} live trades, ${add('C5-trades', 'replay')} in the replay, ${add('C5-trades', 'different')} different.`, ['C5-trades']),
        row('C5', 'A rule replayed on the whole 6-hour file', 'the same trades as a separate calculation', `${add('C5-day-rule', 'trades')} trades, ${add('C5-day-rule', 'expected')} expected, ${add('C5-day-rule', 'different')} different.`, ['C5-day-rule']),
        row('C5', 'Gaps shown when the file is opened', 'the feed drop and the backend restart', `Shown: ${all('C5-day-gaps').map((x) => x.actual?.shown).join(', ') || '-'} gaps in the files.`, ['C5-day-gaps']),
        row('C6', 'Recording window', '09:15 to 15:40', 'It starts at 09:15 and stops at 15:30:59. The ticks until 15:40 are not saved.', ['C6'])
    ];
};
