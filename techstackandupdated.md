project001

# Tech stack and updates

## Stack

| Layer | Choice |
| --- | --- |
| Backend | Node.js, Fastify 5, ESM JavaScript. Not TypeScript. |
| Auth | Dashboard password cookie. Angel session via `smartapi-javascript` and `otplib`. |
| Validation | Zod for env and request bodies. |
| Market stream | Angel SmartStream binary socket, parsed in `parser.js`. |
| Frontend | React 18, Vite 6, Tailwind 3. |
| Chart | `lightweight-charts` 4.2. Use `addCandlestickSeries`. Do not use v5 panes. |
| Tests | Vitest in `backend/test`. |

## Updates already in the code

- Chart studio: candle, OHLC, Heikin, line, area, baseline, plus the indicators in `indicators.js`.
- Terminal and option charts both subscribe to live candles.
- Dashboard WebSocket reconnects and replays `chart:subscribe`.
- Forming candle keeps the broker open and moves high, low, and close with LTP.
- Hour and day buckets start at 09:15 IST.
- `logger.js` exports `logWarn`, so `feedHealthManager.js` can load.
- Chart status line uses `statusRef`. It must not read a `hover` state. That variable does not exist and crashes the screen.
- `FILE-GUIDE.md` and `TRADE-WEBSITE-GUIDE.md` match this behavior.

## Still unchanged

- IPO list is hard-coded in `ipoService.js`.
- Orders are market or limit only.
- No cancel or modify order screen.
- No drawing tools, alerts, or footprint chart.