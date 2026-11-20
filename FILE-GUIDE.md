# File Guide

This document explains every file that belongs to the trading dashboard. Paths are from the nested project folder `project001/project001`.

The site is a private Angel One terminal. The browser never holds the Angel PIN or JWT. It talks only to this backend. The backend talks to Angel.

```text
Browser (React)
  -> HTTP + WebSocket
Backend (Fastify)
  -> SmartAPI REST + SmartStream
Angel One
```

`postman/skills/` is a third-party Postman skill pack. It is not part of the trading app. It is summarized once at the end.

## How to read a file entry

Each entry says:

- **What it is:** the job of the file
- **Used by:** who imports or runs it
- **If missing:** what breaks

## Root

### `package.json`

**What it is:** Workspace root. It names the two apps, `backend` and `frontend`, and the commands that run both.

**Used by:** npm.

**If missing:** `npm run dev:backend` and `npm run dev:frontend` have nowhere to start.

### `package-lock.json`

**What it is:** The exact installed versions of every npm package.

**Used by:** npm install.

**If missing:** installs can drift and a later machine may not match this one.

### `readme.md`

**What it is:** Short start notes for the project.

**Used by:** a person opening the repo.

**If missing:** the app still runs. New setup becomes guesswork.

### `AGENTS.md`

**What it is:** Notes for an AI agent working in this repo.

**Used by:** coding agents, not the running site.

**If missing:** the website does not change.

### `architecture.md`

**What it is:** Older architecture notes.

**Used by:** readers. The running code is the source of truth if this file disagrees with it.

### `PROJECT-ARCHITECTURE-AUDIT.md`

**What it is:** An audit of how the pieces were wired, including the chart path.

**Used by:** readers reviewing design. Not imported by the server.

### `NEXT.md`

**What it is:** Notes about later work and the candle fetch path.

**Used by:** readers. Not executed.

### `techstackandupdated.md`

**What it is:** Stack notes: Fastify, React, Vite, Tailwind, SmartAPI.

**Used by:** readers.

### `TRADE-WEBSITE-GUIDE.md`

**What it is:** Product guide. It describes screens, features, APIs, and how a candle reaches the browser.

**Used by:** readers who want what the site shows, not only which file exists.

### `FULL-PROJECT-MARKDOWN.md`

**What it is:** A long project dump or overview written earlier.

**Used by:** readers. It can be older than the code.

### `FILE-GUIDE.md`

**What it is:** This file. A file-by-file map of the app.

### `.postman/skills.json`

**What it is:** Local Postman skill index. Not loaded by the dashboard.

## Backend

The backend is plain JavaScript, ESM (`"type": "module"`). There is no TypeScript build step. `npm run dev -w backend` runs `node --watch src/server.js`.

### `backend/package.json`

**What it is:** Backend dependencies and scripts.

Important packages:

- `fastify` plus CORS, cookie, and websocket plugins
- `smartapi-javascript` for Angel REST
- `ws` for the Angel binary stream
- `otplib` for TOTP login
- `zod` for env and request checks
- `vitest` for tests

**If missing:** the backend cannot install or start.

### `backend/vitest.config.js`

**What it is:** Tells Vitest how to run `backend/test`.

**Used by:** `npm run test -w backend`.

**If missing:** tests may not discover the files, or may use the wrong environment.

### `backend/.env`

**What it is:** Secrets and settings. Not committed on purpose. `config.js` loads it.

Required ideas, not values:

- dashboard password and cookie secret
- Angel API key, client code, PIN, TOTP secret
- frontend origin
- trading on/off, max quantity, max order value
- port, usually 8080

**If missing:** the process throws before it listens. No login, no stream, no candles.

### `backend/src/server.js`

**What it is:** The process entry. It builds Fastify, creates every service, opens the dashboard WebSocket, and listens on `PORT`.

It owns:

- dashboard session set
- watchlist map
- latest tick map
- chart rooms, keyed as `SYMBOL:INTERVAL`
- wiring from `CandleAggregator` to subscribed browsers
- reconnect reconciliation through `chart:reconciled`

On `chart:subscribe` it resolves the symbol, subscribes that token to Angel mode 3, fetches history, and sends `chart:init`.

**Used by:** `node src/server.js`.

**If missing:** nothing else starts. This is the backend.

### `backend/src/config.js`

**What it is:** Reads `backend/.env` and checks it with zod. Exports one `env` object. `ENABLE_TRADING` becomes a real boolean.

**Used by:** server, session manager, stream client.

**If missing:** every secret read fails, or worse, secrets are read without checks.

### `backend/src/logger.js`

**What it is:** `logInfo`, `logWarn`, and `logError`. `redactObject` hides tokens, passwords, PINs, and long secrets before they hit the console.

**Used by:** session manager, stream, feed health, routes, candle service.

**If missing:** the server crashes on import. `feedHealthManager.js` needs `logWarn`.

### `backend/src/routes/apiRoutes.js`

**What it is:** All HTTP routes. The browser never calls Angel directly.

Main groups:

- `POST /api/dashboard/login` and logout. Sets the `dash_auth` cookie.
- instrument search and watchlist add/remove
- `POST /api/candles`
- account snapshot
- IPO list
- option expiries, chain, PCR, buildup
- order, orders, trades, and relogin

Order routes should respect `ENABLE_TRADING`, `MAX_ORDER_QTY`, and `MAX_ORDER_VALUE`.

**Used by:** `server.js` registers this once.

**If missing:** the UI can open a socket but every button that calls HTTP fails.

### `backend/src/auth/smartApiSdk.js`

**What it is:** A small factory around `smartapi-javascript`. It creates the SDK with the API key.

**Used by:** `SessionManager`.

**If missing:** Angel login cannot be constructed.

### `backend/src/auth/sessionManager.js`

**What it is:** Logs into Angel with client code, PIN, and a TOTP from `ANGELONE_TOTP_SECRET`. Keeps the JWT and feed token in memory. Reuses an in-flight login so two callers do not log in twice. Relogs in when the SDK says the session expired.

**Used by:** historical candles, account poll, stream connect, orders.

**If missing:** no broker session. Candles, ticks, and orders all fail.

### `backend/src/services/instrumentMasterService.js`

**What it is:** Downloads Angel's scrip master JSON and caches it at `.cache/instruments.json`. Maps each row to symbol, token, exchange, expiry, strike, and lot size.

Lookup methods: `getBySymbol`, `getByToken`, `getByExchangeToken`, `search`, `getOptionExpiries`.

**Used by:** watchlist, chart subscribe, option chain.

**If missing:** a typed symbol cannot be turned into the token Angel requires.

### `backend/src/services/historicalCandleService.js`

**What it is:** Calls Angel `getCandleData`. Converts rows like `[time, open, high, low, close, volume]` into `{ time, open, high, low, close, volume }`. `time` is unix seconds.

It caches a response for 60 seconds, dedupes in-flight calls, and attaches the current forming candle from the aggregator. On a broker error it can return the last cache.

`formatIstDate` builds the `YYYY-MM-DD HH:mm` string Angel expects.

**Used by:** `POST /api/candles` and `chart:subscribe`.

**If missing:** charts open empty. Live ticks would have no history behind them.

### `backend/src/services/accountPollingService.js`

**What it is:** Every 10 seconds, reads positions, holdings, and margin from Angel and stores one snapshot.

**Used by:** `GET /api/account/snapshot`, which the Portfolio tab polls.

**If missing:** wallet and positions stay empty or stale forever.

### `backend/src/services/ipoService.js`

**What it is:** A local IPO catalog. It is sample data in code, not a live exchange IPO feed.

**Used by:** the IPO tab through the IPO route.

**If missing:** the IPO screen has nothing to list. Trading and charts still work.

### `backend/src/services/optionChainService.js`

**What it is:** Builds the option ladder for an underlying and expiry. It uses the scrip master, spot price, live ticks when that contract is subscribed, and Greeks. Some OI or price fields are estimates when Angel has not streamed that contract yet.

**Used by:** option chain, PCR, and buildup routes.

**If missing:** the Options tab cannot build strikes.

### `backend/src/stream/smartStreamClient.js`

**What it is:** The Angel WebSocket client at `wss://smartapisocket.angelone.in/smart-stream`. It connects with the JWT and feed token, sends ping, subscribes tokens, and reconnects with backoff.

Mode 3 is full quote plus depth. One mode per token. Max 1000 subscriptions and 3 connections per client code are enforced here.

**Used by:** `server.js`. Watchlist add and chart subscribe both call `upsertSubscription`.

**If missing:** LTP, depth, and live candles never arrive. History can still load over REST.

### `backend/src/stream/parser.js`

**What it is:** Decodes one binary SmartStream packet. Mode 1 is 51 bytes, mode 2 is 123, mode 3 is 379. Prices are paise, divided by 100. It returns LTP, volume, OHLC, depth, and timestamps.

**Used by:** `SmartStreamClient`.

**If missing:** binary ticks cannot become prices. The stream would connect and still show nothing useful.

### `backend/src/stream/candleAggregator.js`

**What it is:** Turns ticks into candles for `ONE_MINUTE`, `FIVE_MINUTE`, `FIFTEEN_MINUTE`, `ONE_HOUR`, and `ONE_DAY`.

`toEpochMs` accepts seconds or milliseconds. `getBucketTimestamp` aligns 1m, 5m, and 15m to clock minutes, and aligns 1h and 1D to the 09:15 IST session so they match Angel history.

It emits `candle:update` while the bar is forming and `candle:final` when the next bucket starts. Duplicate ticks and unchanged OHLC are skipped.

**Used by:** `server.js` broadcasts those events only to browsers in that chart room.

**If missing:** the chart can show history, but the last candle will not grow from live trades.

### `backend/src/stream/feedHealthManager.js`

**What it is:** Tracks whether the broker feed is `LIVE`, `STALE`, `RECONNECTING`, `DEGRADED`, or `DISCONNECTED`. No tick for 10 seconds marks the feed stale. On reconnect it emits `reconnected`, and the server refetches candles.

**Used by:** the chart badge and the top connection state.

**If missing:** the UI cannot tell a dead feed from a quiet symbol.

## Backend tests

### `backend/test/parser.test.js`

**What it is:** Builds fake binary packets and checks LTP parsing, truncated packets, oversized packets, and bad modes.

**If missing:** a parser change can ship without proof that prices are still divided correctly.

### `backend/test/candleBucket.test.js`

**What it is:** Checks timestamp units and that a 1h candle starts at 09:15 IST, then 10:15 IST.

**If missing:** live hourly candles can silently drift away from Angel's historical hours.

## Frontend

The frontend is React 18, Vite 6, and Tailwind. Charts use `lightweight-charts` version 4. Dev server port is 5173.

### `frontend/package.json`

**What it is:** Frontend dependencies and `dev`, `build`, `preview` scripts.

**If missing:** Vite cannot start the UI.

### `frontend/index.html`

**What it is:** The only HTML page. It has the `#root` div and loads `src/main.jsx`.

**If missing:** the browser has no page to mount.

### `frontend/vite.config.js`

**What it is:** Enables the React plugin and sets port 5173.

**If missing:** Vite falls back to defaults. The React plugin may be absent, so JSX fails.

### `frontend/tailwind.config.js`

**What it is:** Tailwind content paths. It scans the frontend source so class names in JSX become CSS.

**If missing:** the UI loses almost all styling.

### `frontend/postcss.config.js`

**What it is:** Runs Tailwind and Autoprefixer while Vite builds CSS.

**If missing:** `index.css` Tailwind directives are not expanded.

### `frontend/src/main.jsx`

**What it is:** React entry. Renders `App` into `#root` and imports `index.css`.

**If missing:** the HTML loads and stays blank.

### `frontend/src/index.css`

**What it is:** Tailwind layers plus shared panel, badge, and table styles.

**If missing:** components render, but the dark terminal look disappears.

### `frontend/src/App.jsx`

**What it is:** The screen router after login.

It holds password login, the selected symbol, candle interval, historical candles, and the live forming candle. Tabs are terminal, options, portfolio, IPO, and orders.

For the selected symbol it:

1. sends `chart:subscribe` with symbol, interval, exchange, and token
2. posts `/api/candles`
3. applies `candle:update` and `candle:final`
4. also moves the current candle from a fresh watchlist tick

A tick older than about 12 seconds does not open a new candle.

**Used by:** `main.jsx`.

**If missing:** there is no dashboard.

### `frontend/src/lib/api.js`

**What it is:** `apiGet`, `apiPost`, `apiDelete`, and `backendWsUrl`. All requests send cookies.

URLs come from `VITE_BACKEND_HTTP_URL` and `VITE_BACKEND_WS_URL`.

**Used by:** every panel that calls the backend.

**If missing:** login and data calls have no helper. The socket hook also breaks.

### `frontend/src/lib/indicators.js`

**What it is:** Pure candle math. No network.

It sanitizes rows, merges a live bar into history, and computes Heikin Ashi, SMA, EMA, Bollinger, VWAP, RSI, MACD, Stochastic, ATR, Supertrend, Ichimoku, OBV, and volume colors.

`bucketTime` and `applyTickToBar` are the client-side live candle helpers. Heikin Ashi is display-only. Indicators use real OHLC.

**Used by:** `CandleChart`, `App`, and `OptionChain`.

**If missing:** the chart can still draw raw candles only if those calls are removed. Today the chart imports this file, so the build fails without it.

### `frontend/src/hooks/useBackendSocket.js`

**What it is:** The dashboard WebSocket hook.

It connects after login, reconnects with backoff, queues normal messages, and replays chart subscriptions after reconnect. It stores watchlist, ticks, connection state, and feed state. Candle listeners receive `candle:update`, `candle:final`, `chart:init`, and `chart:reconciled`.

Tick equality checks the nested `tick.ltp`, so a new price is not ignored.

**Used by:** `App`.

**If missing:** the page can still load history over HTTP, but nothing streams.

### `frontend/src/components/CandleChart.jsx`

**What it is:** The chart studio.

Chart types: Candle, OHLC bar, Heikin, Line, Area, Baseline.

Indicators: Volume, SMA, EMA, Bollinger, VWAP, Supertrend, Ichimoku, RSI, MACD, Stochastic, ATR, OBV.

Intervals: 1m, 5m, 15m, 1h, 1D. Preferences sit in `localStorage` under `angel-chart-studio-v1`.

On a live tick it patches the last point with `series.update`. It does not redraw the whole history. The crosshair writes into a DOM node so mouse move does not rerender React.

**Used by:** the terminal tab and the option chart.

**If missing:** there is no price chart.

### `frontend/src/components/Watchlist.jsx`

**What it is:** Search, add, remove, and select symbols. Shows LTP and a stale flag from the latest tick.

**Used by:** the terminal tab.

**If missing:** the user cannot pick a symbol for the chart.

### `frontend/src/components/SymbolDetail.jsx`

**What it is:** Quote panel for the selected symbol: LTP, OHLC, volume, and depth when the tick has best five.

**Used by:** the terminal tab.

**If missing:** the chart can still work. The quote box is gone.

### `frontend/src/components/TradingPanel.jsx`

**What it is:** Order ticket. Buy or sell, quantity, and order type. It posts to the backend order route. The backend enforces trading flags and size limits.

**Used by:** the terminal tab and the orders tab.

**If missing:** the user can watch prices but cannot send an order from this UI.

### `frontend/src/components/AccountPanel.jsx`

**What it is:** Portfolio view. Cash, margin, positions, and holdings from the account snapshot.

**Used by:** the portfolio tab.

**If missing:** the wallet screen is gone. Orders can still be placed from the terminal.

### `frontend/src/components/IpoPanel.jsx`

**What it is:** Renders the IPO catalog from the backend. This is display data, not a live bid placement flow unless a later route says so.

**Used by:** the IPO tab.

**If missing:** only the IPO tab breaks.

### `frontend/src/components/OptionChain.jsx`

**What it is:** Option hub. Underlying, expiry, call/put ladder, OI view, and a chart for one contract.

The chart uses the same `CandleChart`. Selecting a contract sends `chart:subscribe` and loads history. Fresh ticks move that option candle too.

**Used by:** the options tab.

**If missing:** options cannot be browsed. The cash chart still works.

## What is not a source file

| Path | Meaning |
| --- | --- |
| `frontend/dist/` | Production build output. Safe to delete. `npm run build -w frontend` recreates it. |
| `backend/.cache/` or `.cache/instruments.json` | Downloaded scrip master. Recreated on refresh. |
| `node_modules/` | Installed packages. Not project logic. |
| `postman/skills/` | Postman CLI skill documents for collections, mocks, monitors, and tests. The dashboard does not import them. |

## Request path in one pass

1. `index.html` loads `main.jsx`.
2. `App.jsx` logs in through `api.js` to `apiRoutes.js`.
3. `server.js` sets the cookie and opens `/ws`.
4. `useBackendSocket.js` connects.
5. `Watchlist.jsx` selects a symbol.
6. `App.jsx` subscribes. `server.js` asks `SmartStreamClient` for ticks and `HistoricalCandleService` for history.
7. `parser.js` decodes ticks. `candleAggregator.js` builds the forming candle.
8. The socket sends `candle:update`.
9. `indicators.js` merges it. `CandleChart.jsx` paints the last bar.

## Commands

From `project001/project001`:

```text
npm run dev:backend
npm run dev:frontend
npm run test -w backend
npm run build -w frontend
```

Backend changes need the watched `server.js` process to restart. Frontend Vite reloads on save.
