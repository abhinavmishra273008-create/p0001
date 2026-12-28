# Progress

State saved: 27 Dec 2026, after Recording mode was built. Branch `feat/recording-index-ltp-strike-speed` (from `audit/phases-1-6`). There is no SPEC.md.
Everything up to Recording mode and the removal of the Algo 2 re-entry delay is committed.

## Done

- Round 1 (browser test of the committed version) found 39 defects: 11 high, 17 medium, 11 low. List: `e2e/findings.mjs`.
- All 39 are repaired, and the Round 1 tests were run again on the new code (Round 2).
- Report with both rounds side by side, pictures and logs: `e2e/report/ROUND2.md`.

| | Round 1 | Round 2 |
| --- | --- | --- |
| Defects open | 39 | 0 |
| Checks pass / fail / not tested | 151 / 101 / 2 | 287 / 0 / 3 |
| 72 Algo 1 rules at once that traded exactly right | 69 | 72 |

The 3 "not tested" have nothing to test any more: a late fill no longer leaves a short position by mistake (the look of a real one is proven by M17), no resting order was left to cancel,
and the P&L column now says "before charges".

Function checks (`e2e/checks/`): risk 24/24, algo1 34/34, algo2 33/33 and live 1/1, reconcile 14/14. `algo2.mjs` still describes the Algo 2 rules from before 29 Dec 2026: 28 of its 33 checks fail for that reason and need to be rewritten.
Their live parts need an open market. At other times: `node --import ./e2e/checks/at11.mjs e2e/checks/algo1.mjs`.

## Start / Stop recording (26 Dec 2026, asked for by the user)

- Replay Lab: **Start recording** records the CE and the PE of Algo 2 into one file, **Stop recording** ends it; at 15:40 it ends by itself.
  Nothing starts by itself. Only prices are saved, no trades. Other kinds of recording are removed.
- Since 28 Dec 2026 (asked for by the user): Start records the chart chosen on the Algo 2 screen, saved as a rule or not. The recorded contracts stay the same to the end, also when the ATM strike moves.
- It goes on with the browser closed and after a restart of the backend (the missing time is marked as a gap).
- The player shows CE and PE side by side at the same minute. Both algos run on both contracts together.
- Recordings of one contract from before still play.
- Code: `backend/src/stream/tickRecorder.js`, `backend/src/automation/recordingBacktest.js`, `frontend/src/components/ReplayDashboard.jsx`.
- Tests: `e2e/session.mjs`, `sessionday.mjs`, `dayreplay.mjs`, `chainlive.mjs`, `again.mjs`. Evidence: `evidence2` (`session`, `sessionopen`, `sessionend`, `dayreplay2`, `chainlive`, `again2`).
- The recording checks in `ROUND2.md` (C5, C6, L8) describe the automatic recording from before this change.

## Algo 2 made simple, recordings to send (28 Dec 2026, asked for by the user)

- Algo 2 has only: index, expiry, strike (ATM or an exact one), CE, PE or both, lots, universal profit in % of the money put into the trades (the biggest buy of each side of the day), ON/OFF. Delta, ITM/OTM steps and the Exit button are gone.
- At ON the last live price of each side is its Initial, and both strikes are fixed at that moment until OFF. Nothing is bought at ON (changed later the same day).
- A side is bought when its own real price goes above its Initial, sold when it is back at it or below it, and bought again above it. CE and PE are judged alone; neither waits for the other.
- OFF sells the open trades at once and forgets the Initials. OFF and ON again starts with new ones. Fixed: buys from 09:15, sells at 15:15.
- A buy that does not happen, for whatever reason, only gives a message and a ✗. It is not tried again: the next buy waits until the price was back at the Initial and goes above it. The same when trading was stopped at that moment. Algo 1 still tries again after 30 seconds.
- Paper orders (both algos): the feed sends a new price before its bid and ask. Until they arrive, the old ones are moved to the new price with the same spread (`bookFor` in `paperBroker.js`).
- Screen: a tick or a cross for each side with the reason, the original chart with the Initial and every buy and sale, and the Heikin-Ashi chart only to look at. From the Initial on, both are green above it and red below it, with or without a trade.
- Both charts carry the marks: ✓ BUY, ✓ SELL, and ✗ with the price where a side was green but nothing was bought (one per side and minute). The Initial is a dashed line on both, with a square on the candle where it was set.
- Several trades in one minute are one arrow (×3), and a label is left out where it would lie on the one before (less than 10 minutes). Candles outside 09:15-15:30 are not drawn on the Algo 2 charts.
- Open: live candles count volume in pieces, the broker's history in lots, so live volume bars are too tall by the lot size (65). Not changed: Algo 1 reads the same candles.
- The universal profit counts all Algo 2 trades of the day after charges, and nothing is bought after it that day.
- Removed: entry modes, stop points, target, C2C, filters, times, max trades, "Enter now", direct symbol, several rules. There is no limit on the number of trades.
- Replay Lab: **Download** saves a recording as one file, **Add a recording** takes it in on another computer. What the other person needs: `docs/RECORDINGS.md`.
- The older checks of Algo 2 in `e2e/` and `backend/scripts/replayHaHoldDay.js`, `verifyPhase6Proof.js` expect the old rules. They were not changed.

## STOP ALL and refresh (29 Dec 2026, asked for by the user)

- STOP ALL blocks buying and sells everything that is open at once (reason `STOP_ALL_EXIT`). A trade that could not be sold keeps its exit rule and its square-off time. Resume does not buy late: Algo 2 waits for a new cross of its Initial.
- A browser refresh changes nothing: unsaved edits, the open rule, the order ticket, charts, expiry and scroll height stay (`frontend/src/lib/keptState.js`). The login stays when the backend does not answer. Prices of a closed page go on for 15 s. Not kept: an open recording in the Replay Lab, the chart zoom, passwords.
- STOP ALL survives a restart of the backend (`.data/stop-all.json`) until Resume is pressed. A recording never writes this file.
- Market hours come from one place, `isMarketOpen`: 09:15 to 15:40, MCX 09:00 to 23:55. Manual orders are AMO only outside of them, and real exits go on until 15:40 (before: 15:30).
- Found, not repaired: wrong Algo 2 profit after 250 trades a day (`MAX_ROWS`), Profit Lock accepts a lock above its trigger, risk panel text about Algo 2, changed charge rates are not saved.

## Recording mode (27 Dec 2026, asked for by the user)

- **Recording** stands beside Paper and Real. With an open recording the normal Algo 1 and Algo 2 tabs run on its prices: open, set the conditions, switch the algo on, press Play.
- It runs in its own worker thread with its own clock, paper account and a copy of the rules and settings. Both master switches are off at the start. The live engine goes on.
- "From the start" keeps the conditions and clears the trades. Leaving Recording closes the session and drops the copy.
- A strike that was not recorded shows "Not recorded" (see the next part). A rule that reads index candles is refused when the recording has no index price.
- Loading a recording in the Replay Lab no longer runs the algos by itself. Its button still does.
- Code: `backend/src/automation/recordingSession.js`, `recordingSessionWorker.js`, `frontend/src/components/RecordingBar.jsx`, `frontend/src/lib/apiContext.js`.
- Algo 2 has no re-entry delay any more (field, check and saved value are removed). "Allow same-candle re-entry" stays; when it is off, the next buy waits for the next minute. Algo 1 keeps its delay.
- The older checks in `e2e/` still expect that delay for Algo 2 (`checks/algo2.mjs`). They were not changed.
- Not tested: the user runs the algos on recordings personally and wants no tests made for it. Only the build was checked.

## Index price, LTP note, strikes, 20x (27 Dec 2026, asked for by the user)

- The recording still starts only with the Start button (the user's decision).
- It also saves the price of the index of Algo 2 (lines of type INDEX), with its gaps.
- ATM / ITM / OTM / delta are worked out from the recorded index price. When that contract was not recorded the rule shows "Not recorded" and does not buy. Recordings without an index price can only be used with an exact strike.
- Delta is worked out with a formula there, because Angel's Greeks are not recorded. It can differ from the live choice.
- Paper and recording fills without a bid or ask take the LTP and say "LTP, no bid/ask" in the trade lists. The bid or ask of an older tick is no longer used.
- Speeds: 1x, 5x, 10x, 20x, 30x, 60x.
- Checked with made-up ticks through the recorder, the recording session and the paper broker, and with a frontend build. Not checked: the look in a browser, and a recording of the live market.
- Backup of `.data` and `.cache` from before: `../backups/pre-recording-20261227`.

## Real trading (26 Dec 2026, asked for by the user)

- `ENABLE_TRADING=true` in `backend/.env`. The app still starts in Paper; the Real button asks before it switches.
- Fixed: a real "Market" order by hand is sent as LIMIT (Angel One takes no MARKET orders from apps).
- Fixed: after a stop with real trades open, the app started in Paper and nobody watched their stops. It now goes on in Real.
- Fixed: when Angel One refuses an order, the reason is on the screen.
- Fixed: Square Off in the positions table uses the position's own product type (delivery, carry forward).
- Fixed: an open page shows the right mode after a restart of the backend (within 30 s).
- Test: `e2e/live.mjs`, in the browser, against a pretended Angel One with an order book. Evidence: `evidence2` (`live1`, `live2`), all pass.
- What the account owner must do first: `docs/SETUP.md`, "Real trading".

## Not proven

- Live trading with a real Angel One account. Real mode was tested with a pretended broker only.
- A full six-hour recording with the Start button (tested: 21 minutes, and the end at 15:40). A whole recorded day was played and tested.
- In one run of the restart test the backend stopped once without an error message. Three more runs were fine; cause unknown.
- `npm test` finds no test files: commit `52dd156` deleted them. Not put back.

## Changed behaviour to know about

- A new rule, or a rule after a restart, buys only from the next full minute: the first candle is incomplete.
- "Square off open trades at end time" ticked: sells already at "Stop New Entries". Not ticked: at the Square-Off time. Same as before.
- Paper orders are limited by the paper balance. New added accounts start with the main account's paper balance.
- Cost-to-Cost is on by default for Algo 2. An "off" copied from Algo 1's settings is replaced.
- An automated buy that is not filled within 5 s is cancelled. An exit is offered again every 2 s until it is sold.
- After the first try, an exit may go beyond the "max slippage" setting (up to 10 %), because it must get out.
- Algo 2 asks for a stop when a rule is saved: Initial Stop, or clearly "no stop".

## Next steps

1. The user tries the app in paper mode.
2. Commit further changes only when the user says yes.

## Test files

- Scripts: `e2e/`. A test copy: `sh e2e/setup.sh <name> <backendPort> <webPort>`; several tests: `bash e2e/queue2.sh <queue file>`; report: `node e2e/compare.mjs`.
- Copies, logs and proof: `C:\Users\pp\p001-e2e-run\` (`evidence` = Round 1, `evidence2` = Round 2).
- The copies contain links to the real `node_modules`. Remove the links with `cmd /c rmdir` before deleting a copy.
