# Angel One Trading Station — Complete Product And Code Guide

This document describes what the website is, what the user sees, what each file does, and exactly how a chart reaches the browser.

The real project root is `project001/project001`. The outer `Desktop/project001` folder is only a wrapper.

## 1. What this website is

Angel One Trading Station is a private live trading workstation. It is not a public broker website. One operator unlocks it with a dashboard password. After that, the browser talks only to our backend. The backend talks to Angel One SmartAPI.

The browser never sees the Angel API key, PIN, TOTP secret, or session token. Those stay in `backend/.env` and in backend memory.

Two channels run at the same time:

- HTTP (`/api/...`) for login, history, orders, option chain, IPO, and account data.
- WebSocket (`/ws`) for live ticks, feed health, and forming candles.

```mermaid
flowchart LR
    User[Browser dashboard] -->|password cookie| API[Fastify backend]
    User -->|WebSocket /ws| API
    API -->|SmartAPI REST| Angel[Angel One]
    API -->|SmartStream binary| Angel
    API -->|normalized JSON| User
```

## 2. What the user sees

### 2.1 Lock screen

Before login the page shows only:

- Title: Angel One Live Workstation
- Password box
- Unlock Terminal button
- Error text if the password is wrong

There is no market data on this screen.

### 2.2 Top bar, after unlock

Always visible on every tab:

- Logo and title: Angel One Trading Station
- Cash balance in rupees
- Day P&L, green if positive, red if negative
- Connection badge: CONNECTED, RECONNECTING, or DISCONNECTED
- Market badge: MARKET OPEN or MARKET CLOSED, from IST session hours

Cash and day P&L refresh about every 10 seconds from `/api/account/snapshot`. Market status refreshes about every 30 seconds from `/api/health`.

### 2.3 Tabs

| Tab | What it shows |
| --- | --- |
| Live Terminal & Trading | Watchlist, quote, 5-level depth, order ticket, live chart |
| Option Chain & Charts | Expiry ladder, PCR, OI bars, option candle chart |
| Wallet & Portfolio | Cash, collateral, used margin, positions, holdings |
| IPO Hub | Open, upcoming, and closed IPOs |
| Order History | Same order ticket plus the order book |

## 3. Feature by feature

### 3.1 Dashboard login

- User sends the dashboard password to `POST /api/dashboard/login`.
- Backend compares it with `DASHBOARD_PASSWORD`.
- On success it sets an httpOnly cookie named `dash_auth`.
- Later API calls send that cookie. Angel credentials are not in the cookie.
- `POST /api/dashboard/logout` clears the cookie.

### 3.2 Live watchlist

The left panel shows subscribed symbols and their last traded price.

User can:

- Search instruments by name or symbol. Search hits `/api/instruments/search` and shows up to 8 suggestions.
- Add a symbol. Backend looks it up in the Angel scrip master, subscribes the broker stream in mode 3 (quote + depth), and keeps it in memory.
- Remove a symbol. Backend drops the stream subscription.
- Click a row to open that symbol’s quote, depth, ticket, and chart.

What each row shows comes from the live tick: symbol and LTP. The socket pushes a tick snapshot about every 250 ms. If LTP, volume, and stale flag did not change, the UI does not rerender.

### 3.3 Symbol detail and market depth

When a watchlist row is selected, Symbol Detail shows:

- LTP
- Volume
- Open, high, low, close
- Total buy quantity and total sell quantity
- 5-level depth: each row is BUY or SELL, quantity, price, and order count

If nothing is selected, the panel says to select a symbol. This panel is a quote board, not the candle chart.

### 3.4 Order ticket

The ticket can place a real Angel One order when `ENABLE_TRADING=true`.

User chooses:

- Side: BUY or SELL
- Symbol, prefilled from the selected watchlist row
- Order type: MARKET or LIMIT
- Product: INTRADAY or DELIVERY
- Quantity
- Limit price, only for LIMIT

Before send, the UI shows estimated value and asks for confirmation. The request must include `confirm: true`.

Safety rules on the server:

- Trading can be switched off with `ENABLE_TRADING=false`.
- Quantity cannot exceed `MAX_ORDER_QTY` (default 50).
- Estimated value cannot exceed `MAX_ORDER_VALUE` (default ₹5,00,000).
- The same symbol, side, quantity, type, and price cannot be sent again within 3 seconds.
- If the market is closed, variety becomes AMO. If open, variety is NORMAL.
- Every attempt is written under `backend/audit/`.

The order book tab polls `GET /api/trade/orders` every 5 seconds while that tab is open. Trades can also be read from `GET /api/trade/trades`.

### 3.5 Live chart

This is the main chart under the quote and ticket on the Live Terminal tab. Section 6 explains the full path from Angel to the pixels.

What the user can switch:

Chart types:

- Candle
- OHLC bars
- Heikin Ashi
- Line
- Area
- Baseline

Intervals the backend can aggregate:

- 1 minute
- 5 minute
- 15 minute
- 1 hour
- 1 day

Indicators, all calculated in the browser from OHLC and volume:

- Volume histogram
- SMA
- EMA
- Bollinger Bands
- VWAP, only if the candles have volume
- Supertrend
- Ichimoku
- RSI
- MACD
- Stochastic
- ATR
- OBV

All and Reset buttons turn the full set on or back to volume-only. Period boxes change SMA, EMA, Bollinger, RSI, MACD, Stochastic, ATR, and Supertrend lengths. The choice is saved in browser `localStorage` under `angel-chart-studio-v1`.

The chart header also shows:

- Selected symbol
- Feed badge: LIVE, STALE, RECONNECTING, DEGRADED, CONNECTING, or FEED OFFLINE
- Last tick time
- Crosshair OHLC or close, in IST
- Latest value of each enabled indicator

If there are no candles, the chart area says no data is available for this range or the market is closed.

### 3.6 Option chain

The Option Chain tab is a separate hub. Popular underlyings are NIFTY, BANKNIFTY, FINNIFTY, MIDCPNIFTY, SENSEX, RELIANCE, and TCS. Any other stock symbol can be typed in.

What it shows:

- Expiry dropdown from `/api/options/expiries`
- Put-call ratio and a sentiment badge: strongly bullish, neutral, or bearish
- Strike ladder with call and put LTP, OI, volume, and greeks when the service has them
- OI bar view: call OI versus put OI
- A candle chart for one selected call or put
- A Buy button that jumps back to the Live Terminal with that option symbol selected

The option chart uses the same `CandleChart` component, so every chart type and indicator works there too. It loads history with `POST /api/candles`. It does not join the live chart WebSocket room, so an option chart does not tick forward by itself until the user is also watching that symbol on the terminal feed.

### 3.7 Wallet and portfolio

Polled every 10 seconds. Shows:

- Available cash
- Collateral
- Utilised margin
- Day P&L and the time of the last snapshot
- Open positions
- Holdings
- A trade action that jumps to the terminal for that symbol

### 3.8 IPO hub

Loads `GET /api/ipo` once. Filters are ALL, OPEN, UPCOMING, and CLOSED. Counts of each status are shown above the list.

### 3.9 What this site does not show

These are not implemented, because the feed is OHLCV plus quote depth, not a full exchange replay:

- Footprint or order-flow charts
- Market profile
- Drawing tools such as trend lines and Fibonacci
- Multi-chart layouts
- Alerts or scanners
- A public signup flow

## 4. How the client sees a chart

This is the exact path for the Live Terminal chart.

```mermaid
sequenceDiagram
    participant Browser
    participant WS as Backend WebSocket
    participant REST as Backend HTTP
    participant Hist as HistoricalCandleService
    participant Agg as CandleAggregator
    participant Angel as Angel One

    Browser->>WS: connect /ws after login
    WS-->>Browser: bootstrap ticks and watchlist
    Browser->>WS: chart:subscribe symbol + interval
    Browser->>REST: POST /api/candles
    REST->>Hist: getCandles
    Hist->>Angel: getCandleData
    Angel-->>Hist: raw rows
    Hist-->>REST: time, open, high, low, close, volume
    REST-->>Browser: historical candles
    WS->>Hist: same getCandles for chart:init
    WS-->>Browser: chart:init
    Angel-->>Agg: binary ticks
    Agg-->>WS: candle:update when OHLC or volume changes
    WS-->>Browser: forming candle
    Browser->>Browser: merge bar, compute indicators, paint
```

### Step 1 — Unlock and connect

`App.jsx` logs in, then `useBackendSocket` opens `VITE_BACKEND_WS_URL`. On connect the server sends a bootstrap message: stream state, feed state, watchlist, and the latest ticks.

### Step 2 — User picks a symbol and interval

`App.jsx` finds that symbol’s exchange and token from the watchlist. It does two things:

1. Sends `{ type: 'chart:subscribe', symbol, interval }` on the socket.
2. Posts the same exchange, token, interval, and symbol to `/api/candles`.

Both calls share one in-flight Angel request if they ask for the same range, so the broker is not hit twice.

### Step 3 — History is normalized

Angel returns rows like:

`[ "2024-11-14T09:15:00+05:30", open, high, low, close, volume ]`

`historicalCandleService.js` turns each row into:

```json
{
  "time": 1731552300,
  "open": 100,
  "high": 101,
  "low": 99.5,
  "close": 100.4,
  "volume": 1200,
  "status": "finalized"
}
```

`time` is unix seconds. Rows are deduped and sorted ascending. High and low are corrected if the broker row is inconsistent. Lookback depends on interval: about 7 days for 1 minute, up to about 365 days for daily. A 60-second cache avoids repeat broker calls.

The socket also sends `chart:init` with the same candles. If the user switches symbol before the old reply arrives, the old reply is ignored.

### Step 4 — Live ticks become a forming candle

Angel SmartStream sends binary packets. `parser.js` decodes LTP, quote, and depth. `smartStreamClient.js` keeps the socket alive. `candleAggregator.js` buckets each price into 1m, 5m, 15m, 1h, and 1D.

For the subscribed interval only, the server sends:

- `candle:update` while the current bucket is forming
- `candle:final` when the bucket closes and a new one starts

Unchanged ticks are not sent. The browser keeps only the latest update in the current animation frame, so a burst of packets paints once.

### Step 5 — The browser merges and draws

`mergeLiveCandle` in `indicators.js` updates the current bar when the live time matches it, or when the live time is still inside that interval. A newer bucket is appended. The original open is kept, and high, low, and close follow the live price. Volume uses the larger of the broker bar and the live bar.

The chart also listens to watchlist ticks. If a fresh LTP arrives, the forming candle moves immediately, even between `candle:update` messages. A tick older than about 12 seconds does not open a new candle.

`CandleChart.jsx` then:

1. Creates one TradingView Lightweight Charts v4 canvas inside the panel.
2. Draws the selected chart type from those candles.
3. Calculates only the indicators that are switched on.
4. On the next live tick, patches the last point with `series.update()` instead of redrawing the whole history.
5. Shows feed state from `feedState` and the crosshair value in IST.

Heikin Ashi changes only the drawn candles. Indicators still use the real open, high, low, and close.

### Step 6 — Option chart path

Option Chain uses the same live room. Selecting a call or put sends `chart:subscribe` with that contract symbol and token, then posts `/api/candles` for history. `candle:update` and fresh ticks move the current option candle the same way as the terminal chart.

### Feed badges the chart can show

| State | Meaning on screen |
| --- | --- |
| LIVE | Ticks are arriving |
| STALE | No tick for more than about 10 seconds |
| RECONNECTING | Stream is trying to come back |
| DEGRADED | Feed is up but not healthy |
| CONNECTING | Stream is starting |
| FEED OFFLINE | No usable feed |

After a broker reconnect, the server refetches history and sends `chart:reconciled` so the chart replaces its bars with the broker copy.

## 5. What each file does

### Root

| File | Role |
| --- | --- |
| `package.json` | Workspace root. Scripts run backend and frontend with `npm run dev -w ...`. |
| `backend/.env` | Secrets and limits. Not committed. Never sent to the browser. |
| `TRADE-WEBSITE-GUIDE.md` | This document. |
| `readme.md`, `architecture.md`, `NEXT.md`, `PROJECT-ARCHITECTURE-AUDIT.md`, `techstackandupdated.md`, `FULL-PROJECT-MARKDOWN.md` | Older notes. This guide is the current product description. |
| `postman/` | Postman skills and API tooling notes. Not part of the running site. |

### Frontend — entry and shell

| File | Role |
| --- | --- |
| `frontend/index.html` | The single HTML page. Vite injects the React bundle. |
| `frontend/src/main.jsx` | Mounts `App` into `#root`. |
| `frontend/src/App.jsx` | Login gate, top bar, tabs, and wiring between watchlist, ticket, account, and chart. |
| `frontend/src/index.css` | Dark theme, `.panel`, and `.badge` styles. Tailwind. |
| `frontend/vite.config.js` | Vite + React dev server. |
| `frontend/tailwind.config.js` | Tailwind scan paths. |
| `frontend/postcss.config.js` | PostCSS for Tailwind. |
| `frontend/package.json` | React 18, Vite 6, Tailwind, `lightweight-charts` 4.2. |

### Frontend — screens

| File | What the user sees from it |
| --- | --- |
| `frontend/src/components/Watchlist.jsx` | Search, add, remove, and select symbols. |
| `frontend/src/components/SymbolDetail.jsx` | LTP, OHLC, volume, buy/sell qty, 5-level depth. |
| `frontend/src/components/TradingPanel.jsx` | Buy/sell ticket, confirmation, and order book. |
| `frontend/src/components/CandleChart.jsx` | Chart toolbar, canvas, feed badge, indicator values. |
| `frontend/src/components/OptionChain.jsx` | Underlying, expiry, ladder, OI bars, option chart. |
| `frontend/src/components/AccountPanel.jsx` | Wallet cards, positions, holdings. |
| `frontend/src/components/IpoPanel.jsx` | IPO list and status filters. |

### Frontend — data helpers

| File | Role |
| --- | --- |
| `frontend/src/lib/api.js` | `apiGet`, `apiPost`, `apiDelete`, and the WebSocket URL. Sends the login cookie. |
| `frontend/src/lib/indicators.js` | Cleans candles and calculates every indicator and Heikin Ashi. No network calls. |
| `frontend/src/hooks/useBackendSocket.js` | Opens `/ws`, stores ticks, feed state, and watchlist, and fans out candle events. |

### Backend — process and HTTP

| File | Role |
| --- | --- |
| `backend/src/server.js` | Starts Fastify, WebSocket `/ws`, tick broadcast every 250 ms, chart rooms, and wires services together. |
| `backend/src/config.js` | Reads and validates `.env`. |
| `backend/src/logger.js` | Logs events and redacts secrets. |
| `backend/src/routes/apiRoutes.js` | All `/api` routes: health, login, search, watchlist, candles, account, IPO, options, orders. |
| `backend/test/parser.test.js` | Tests that binary market packets parse safely. |

### Backend — Angel session and market data

| File | Role |
| --- | --- |
| `backend/src/auth/sessionManager.js` | Logs into SmartAPI with client code, PIN, and TOTP. Refreshes the session. |
| `backend/src/auth/smartApiSdk.js` | Builds the official SmartAPI SDK client. |
| `backend/src/stream/smartStreamClient.js` | Binary SmartStream connection, subscribe, unsubscribe, reconnect. |
| `backend/src/stream/parser.js` | Decodes Angel binary packets into LTP, quote, and depth objects. |
| `backend/src/stream/feedHealthManager.js` | Decides LIVE, STALE, RECONNECTING, DEGRADED, and OFFLINE. |
| `backend/src/stream/candleAggregator.js` | Builds live OHLCV buckets and emits update/final events. |

### Backend — business services

| File | Role |
| --- | --- |
| `backend/src/services/instrumentMasterService.js` | Downloads the Angel scrip master and searches symbols, tokens, and option expiries. |
| `backend/src/services/historicalCandleService.js` | Fetches, caches, normalizes, and attaches the forming candle. |
| `backend/src/services/accountPollingService.js` | Polls margin, positions, and holdings for the wallet panel. |
| `backend/src/services/optionChainService.js` | Builds the strike ladder, PCR, and OI buildup. |
| `backend/src/services/ipoService.js` | Loads IPO listings for the IPO hub. |

## 6. API the browser actually calls

| Method and path | Used for |
| --- | --- |
| `POST /api/dashboard/login` | Unlock the site |
| `POST /api/dashboard/logout` | Lock the site |
| `GET /api/health` | Stream state and market open/closed |
| `GET /api/instruments/search?q=` | Watchlist search |
| `GET /api/watchlist` | Current subscriptions |
| `POST /api/watchlist` | Add a symbol |
| `DELETE /api/watchlist/:symbol` | Remove a symbol |
| `POST /api/candles` | Historical OHLCV for the chart |
| `GET /api/account/snapshot` | Cash, P&L, positions, holdings |
| `GET /api/ipo` | IPO list |
| `GET /api/options/expiries` | Expiry dates |
| `GET /api/options/chain` | Strike ladder |
| `GET /api/options/pcr` | Put-call ratio |
| `GET /api/options/buildup` | OI buildup |
| `POST /api/trade/order` | Place an order |
| `GET /api/trade/orders` | Order book |
| `GET /api/trade/trades` | Trade book |
| `POST /api/auth/relogin-smartapi` | Force a new Angel session |
| `GET /ws` | Live ticks and candle events |

WebSocket messages the browser sends:

- `chart:subscribe`
- `chart:unsubscribe`
- `watchlist:add`
- `watchlist:remove`

WebSocket messages the browser receives:

- `bootstrap`
- `ticks`
- `feed:status`
- `chart:init`
- `chart:reconciled`
- `candle:update`
- `candle:final`

## 7. How to run it

From `project001/project001`:

```text
npm run dev -w backend
npm run dev -w frontend
npm run test -w backend
npm run build -w frontend
```

Backend defaults to port 8080. The frontend needs `VITE_BACKEND_HTTP_URL` and `VITE_BACKEND_WS_URL` pointing at that backend. Angel keys belong only in `backend/.env`.

## 8. Data the chart candle contains

Every bar the chart understands has:

| Field | Meaning |
| --- | --- |
| `time` | Unix seconds, ascending, no duplicates |
| `open` | First price in the bucket |
| `high` | Highest price |
| `low` | Lowest price |
| `close` | Last price |
| `volume` | Traded quantity in that bucket, when the broker sent it |
| `status` | `finalized` from history, or `provisional` for the forming bar |

The client paints from these fields only. It does not draw raw Angel packets.
