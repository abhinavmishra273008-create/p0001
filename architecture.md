project001

# Architecture

Updated for the current code. If this file and the source disagree, trust `backend/src` and `frontend/src`.

## Boundaries

```mermaid
flowchart LR
  Browser[React Vite UI] -->|cookie REST| API[Fastify]
  Browser <-->|dashboard /ws| API
  API --> Session[SessionManager]
  Session --> Angel[Angel SmartAPI]
  API --> Stream[SmartStreamClient]
  Stream --> Parser[parser.js]
  Parser --> Agg[CandleAggregator]
  Agg --> API
  API --> Hist[HistoricalCandleService]
  Hist --> Angel
```

The browser never receives the Angel JWT or feed token. It receives a `dash_auth` cookie after the dashboard password check.

## Live candle path

1. `App.jsx` or `OptionChain.jsx` sends `chart:subscribe` with symbol, interval, exchange, and token.
2. `useBackendSocket.js` remembers that room and sends it again after a dashboard socket reconnect.
3. `server.js` resolves the canonical symbol, subscribes the token in stream mode 3, and returns `chart:init`.
4. `parser.js` decodes LTP. `candleAggregator.js` buckets it.
5. 1m, 5m, and 15m align to the clock. 1h and 1D align to 09:15 IST.
6. `candle:update` goes only to clients watching that symbol and interval.
7. The browser also applies a fresh watchlist tick to the forming bar. Broker open is kept. High, low, and close follow the live price.
8. `CandleChart.jsx` patches the last point with `series.update`. Crosshair text is written into a DOM ref, not React state.

History is a separate call to `POST /api/candles`. The service caches broker rows for about 60 seconds and attaches the forming candle when one exists.

## What is still not live

- Account, positions, and holdings are polled about every 10 seconds. Angel does not stream those on this socket.
- IPO rows in `ipoService.js` are still static sample records.
- Option greeks can be broker values or estimates. The UI does not always label the estimate.
- Dashboard sessions and the watchlist live in process memory. A restart clears them.