# Angel One SmartAPI Live Trading Workstation — Complete Breakdown

Current behavior is in `FILE-GUIDE.md` and `TRADE-WEBSITE-GUIDE.md`. This inventory is updated for live candles, the option chart room, and `logWarn`. `postman/skills` is not application runtime code.

---

## Part 1: What This Project Does (Step by Step)

This project is a **full-stack live trading workstation** for a single Angel One broker account. The browser **never** talks to Angel One directly — all communication is proxied through your own Node.js backend for security.

### The Complete Flow From Boot to Trade

```mermaid
flowchart TD
    A["1. npm run dev:backend"] --> B["config.js validates .env credentials via Zod"]
    B --> C["sessionManager.js generates TOTP code with otplib"]
    C --> D["Calls sdk.generateSession(clientCode, PIN, TOTP)"]
    D --> E["Angel One returns jwtToken + feedToken (stored in RAM only)"]
    E --> F["instrumentMasterService.js downloads 80,000+ scrip master records"]
    F --> G["Caches to .cache/instruments.json on disk"]
    G --> H["smartStreamClient.js opens WebSocket to wss://smartapisocket.angelone.in"]
    H --> I["Sends ping every 30s to keep connection alive"]
    I --> J["accountPollingService.js starts polling positions/holdings/RMS every 10s"]
    J --> K["server.js starts Fastify on port 8080 with CORS, cookies, WebSocket relay"]

    K --> L["2. npm run dev:frontend"]
    L --> M["Browser opens http://localhost:5173"]
    M --> N["User enters dashboard password"]
    N --> O["Backend sets httpOnly cookie (dash_auth)"]
    O --> P["Browser opens WebSocket to ws://localhost:8080/ws"]
    P --> Q["Backend pushes throttled tick snapshots at ~4 fps (every 250ms)"]

    Q --> R["3. User searches 'RELIANCE' in watchlist"]
    R --> S["Debounced GET /api/instruments/search?q=RELIANCE"]
    S --> T["User clicks RELIANCE-EQ → POST /api/watchlist"]
    T --> U["Backend sends subscribe command to Angel One SmartStream"]
    U --> V["Binary packets arrive: LTP, OHLC, Volume, 5-level depth"]
    V --> W["parser.js decodes Little-Endian binary → JSON"]
    W --> X["Tick pushed to browser via WebSocket relay"]

    X --> Y["4. User clicks BUY on Trading Panel"]
    Y --> Z["Confirmation modal shows symbol, qty, price, est. value"]
    Z --> AA["User clicks 'Confirm BUY'"]
    AA --> AB["POST /api/trade/order → validates limits"]
    AB --> AC["sdk.placeOrder(params) → Angel One production endpoint"]
    AC --> AD["Order hits NSE/BSE exchange with REAL MONEY"]
    AD --> AE["Order logged to audit/orders.log"]
```

### Step-by-Step in Plain English:

1. **Backend starts** → Reads your Angel One API key, client code, PIN, and TOTP secret from `.env` → Validates every variable using Zod schemas → Crashes immediately if anything is missing.

2. **Login to Angel One** → Generates a 6-digit TOTP code from your secret → Sends it along with your client code + PIN to Angel One → Gets back JWT token (for REST APIs) and Feed token (for WebSocket stream) → Stores them **only in server memory** (never sent to browser).

3. **Downloads instrument master** → Fetches Angel One's full scrip master file (80,000+ instruments including NSE, BSE, NFO, MCX) → Caches it locally so symbol searches are instant.

4. **Opens market data stream** → Connects to Angel One's SmartStream WebSocket v2.0 using the feed token → Decodes incoming raw binary Little-Endian packets.

5. **Starts account polling** → Every 10 seconds, calls Angel One's REST API to fetch your positions, holdings, and margin/RMS data → Calculates your day P&L from position data.

6. **Frontend loads** → User enters dashboard password → Gets an httpOnly session cookie → Opens a WebSocket to the backend → Backend immediately sends current state (watchlist, ticks, stream status).

7. **Live data flows** → Every 250ms, backend broadcasts all current tick data to all connected browser clients → Marks ticks as "stale" if no update received from Angel One for >10 seconds → Terminates slow clients whose buffer exceeds 1MB.

8. **User trades** → Selects symbol → Chooses BUY/SELL, MARKET/LIMIT, INTRADAY/DELIVERY → Backend validates against safety limits → Calls `sdk.placeOrder()` which hits Angel One's live production API → Order goes to the real exchange.

---

## Part 2: File Inventory

### Folder Tree (38 Source Files)

```text
project001/
├── .gitignore                          ← Git ignore rules
├── package.json                        ← Root workspace manifest
├── package-lock.json                   ← Dependency lock file
├── architecture.md                     ← System architecture doc
├── readme.md                           ← Project documentation
├── techstackandupdated.md              ← Tech stack and recent changes
├── FILE-GUIDE.md                       ← Current file-by-file map
├── TRADE-WEBSITE-GUIDE.md              ← What the site shows and how the chart is viewed
├── NEXT.md                             ← Remaining work. IPO sample code is not implemented
├── FULL-PROJECT-MARKDOWN.md            ← This inventory
│
├── backend/                            ← Node.js Fastify API server
│   ├── .env.example                    ← Environment variable template
│   ├── package.json                    ← Backend dependencies & scripts
│   ├── vitest.config.js                ← Test runner config
│   ├── src/
│   │   ├── config.js                   ← Env validation (Zod schemas)
│   │   ├── logger.js                   ← logInfo, logWarn, logError, with redaction
│   │   ├── server.js                   ← Main server entrypoint and chart rooms
│   │   ├── auth/
│   │   │   ├── smartApiSdk.js          ← SmartAPI SDK wrapper
│   │   │   └── sessionManager.js       ← TOTP login & token lifecycle
│   │   ├── stream/
│   │   │   ├── parser.js               ← Binary market data decoder
│   │   │   ├── smartStreamClient.js    ← WebSocket stream manager
│   │   │   ├── candleAggregator.js     ← Live OHLCV buckets, 09:15 IST hour/day
│   │   │   └── feedHealthManager.js    ← LIVE / STALE / RECONNECTING
│   │   ├── services/
│   │   │   ├── instrumentMasterService.js  ← Scrip master cache
│   │   │   ├── accountPollingService.js    ← Positions/Holdings/RMS poller
│   │   │   ├── historicalCandleService.js  ← Broker candle history and cache
│   │   │   ├── ipoService.js              ← Static IPO sample data
│   │   │   └── optionChainService.js      ← Option Chain, Greeks & PCR engine
│   │   └── routes/
│   │       └── apiRoutes.js            ← All REST API endpoints
│   └── test/
│       ├── parser.test.js              ← Binary parser unit tests
│       └── candleBucket.test.js        ← Timestamp and 09:15 bucket tests
│
└── frontend/                           ← React + Vite SPA
    ├── .env.example                    ← Backend URL config
    ├── package.json                    ← Frontend dependencies
    ├── index.html                      ← HTML entry point
    ├── vite.config.js                  ← Vite build config
    ├── tailwind.config.js              ← Tailwind CSS config
    ├── postcss.config.js               ← PostCSS pipeline
    └── src/
        ├── main.jsx                    ← React DOM mount
        ├── App.jsx                     ← Root component, live chart subscribe
        ├── index.css                   ← Global styles + Tailwind
        ├── lib/
        │   ├── api.js                  ← HTTP fetch wrappers
        │   └── indicators.js           ← Chart math, no network
        ├── hooks/
        │   └── useBackendSocket.js     ← WebSocket, reconnect, chart replay
        └── components/
            ├── Watchlist.jsx           ← Symbol search + live quotes
            ├── SymbolDetail.jsx        ← OHLC + 5-level depth
            ├── CandleChart.jsx         ← Chart studio, statusRef, live last bar
            ├── TradingPanel.jsx        ← Buy/Sell + Order Book
            ├── AccountPanel.jsx        ← Wallet + Positions + Holdings
            ├── IpoPanel.jsx            ← IPO tracker hub
            └── OptionChain.jsx         ← Chain, OI, and live option chart
```

---

### Root Files

#### [.gitignore](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/.gitignore)
* **What it does:** Tells Git which files to never commit.
* **What it excludes:** `node_modules/`, `dist/`, `coverage/`, `.env` files (keeps `.env.example`), `backend/.cache/`, and `*.log` files.
* **Why it matters:** Prevents your Angel One API credentials (in `.env`) from ever being pushed to a repository.

#### [package.json](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/package.json)
* **What it does:** The root NPM workspace configuration.
* **Key contents:** Declares `backend` and `frontend` as workspaces so `npm install` at the root installs dependencies for both. Defines 4 convenience scripts: `dev:backend`, `dev:frontend`, `build`, `test`.

#### [architecture.md](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/architecture.md)
* **What it does:** Current runtime design: cookie boundary, SmartStream, candle rooms, 09:15 buckets, and what is still not live.

#### [readme.md](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/readme.md)
* **What it does:** How to install, run, and test from this folder, plus links to the current guides.

#### [techstackandupdated.md](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/techstackandupdated.md)
* **What it does:** Stack list and the chart, logger, and docs changes already in the code.

---

### Backend Files — Detailed

#### [backend/.env.example](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/backend/.env.example)
Template showing all backend environment variables:
* `ANGELONE_API_KEY`: SmartAPI key from Angel One developer portal
* `ANGELONE_CLIENT_CODE`: Angel One trading account ID
* `ANGELONE_PIN`: Angel One login PIN
* `ANGELONE_TOTP_SECRET`: TOTP secret for 2FA generation
* `DASHBOARD_PASSWORD`: Password required to access the dashboard UI
* `COOKIE_SECRET`: Random string for signing session cookies
* `ENABLE_TRADING`: `true` = orders go to real exchange, `false` = orders blocked
* `MAX_ORDER_QTY`: Maximum shares allowed in a single order (default: 50)
* `MAX_ORDER_VALUE`: Maximum ₹ value allowed per order (default: ₹5,00,000)

#### [backend/package.json](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/backend/package.json)
Backend dependencies:
* `fastify`: High-performance HTTP server
* `@fastify/cors`: Restricts allowed frontend origins
* `@fastify/cookie`: Reads and sets signed httpOnly cookies
* `@fastify/websocket`: Fastify WebSocket server extension
* `smartapi-javascript`: Official Angel One SDK for login, orders, market data
* `ws`: WebSocket client for the upstream SmartStream binary feed
* `otplib`: Generates TOTP 6-digit codes
* `dotenv`: Loads `.env` file into `process.env`
* `zod`: Runtime schema validation
* `vitest`: Unit test framework

#### [backend/vitest.config.js](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/backend/vitest.config.js)
Configures Vitest to run in Node.js environment targeting `test/**/*.test.js`.

#### [backend/src/config.js](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/backend/src/config.js)
First file that executes. Validates all environment variables using Zod. Fails immediately with descriptive errors if keys are missing or invalid.

#### [backend/src/logger.js](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/backend/src/logger.js)
Logging utility with automatic redaction. Any key matching `token`, `jwt`, `feed`, `authorization`, `password`, `pin`, or `secret` is replaced with `***REDACTED***`.

#### [backend/src/server.js](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/backend/src/server.js)
Main server entrypoint:
1. Instantiates Fastify, services (`SessionManager`, `InstrumentMasterService`, `AccountPollingService`, `IpoService`, `SmartStreamClient`).
2. Registers CORS, cookie plugins, and the authentication preHandler hook.
3. Hosts `/ws` WebSocket relay with client tracking, bootstrap state push, and client subscription listeners (`watchlist:add`, `watchlist:remove`).
4. Runs a 250ms broadcast interval sending batched tick snapshots to all connected browsers. Evicts slow clients (>1MB buffer) and flags stale ticks (>10s).
5. Starts scrip master download, Angel One login, stream connection, and account polling.

#### [backend/src/auth/smartApiSdk.js](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/backend/src/auth/smartApiSdk.js)
Compatibility layer wrapping the CommonJS `smartapi-javascript` package inside an ESM module.

#### [backend/src/auth/sessionManager.js](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/backend/src/auth/sessionManager.js)
Manages the Angel One login lifecycle:
* `login()`: Generates TOTP via `otplib` and calls `sdk.generateSession(clientCode, PIN, totp)`.
* Inflight deduplication: Prevents redundant parallel login calls.
* Sets expiry hook for automatic recovery.

#### [backend/src/stream/parser.js](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/backend/src/stream/parser.js)
Pure Little-Endian binary decoder for SmartStream v2.0 packets:
* **Mode 1 (51 bytes):** LTP (64-bit int in paise ÷ 100), sequence number, exchange timestamp.
* **Mode 2 (123 bytes):** Adds OHLC, volume, and total buy/sell quantities.
* **Mode 3 (379 bytes):** Adds 5-level market depth (10 rows: 5 buy, 5 sell), upper/lower circuit limits, 52-week high/low.

#### [backend/src/stream/smartStreamClient.js](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/backend/src/stream/smartStreamClient.js)
Manages the upstream WebSocket connection to `wss://smartapisocket.angelone.in/smart-stream`:
* Sends 30s text ping heartbeats.
* Reconnects automatically with exponential backoff and jitter.
* Tracks up to 1,000 active token subscriptions and resubscribes on reconnection.

#### [backend/src/services/instrumentMasterService.js](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/backend/src/services/instrumentMasterService.js)
Downloads 80,000+ instruments from Angel One's OpenAPIScripMaster CDN and caches them on disk in `.cache/instruments.json`. Powers substring searches (e.g., "TATA", "RELIANCE") and token lookups.

#### [backend/src/services/accountPollingService.js](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/backend/src/services/accountPollingService.js)
Background poller querying `sdk.getPosition()`, `sdk.getHolding()`, and `sdk.getRMS()` every 10 seconds:
* Extracts Available Cash, Net Margin, Collateral, and Utilised Margin.
* Sums the `pnl` across active intraday positions to calculate Day P&L.

#### [backend/src/services/historicalCandleService.js](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/backend/src/services/historicalCandleService.js)
Fetches Angel candle history, normalizes rows to `{ time, open, high, low, close, volume }`, caches them for about 60 seconds, and can attach the forming candle. `getCandles` is the method the route calls.

#### [backend/src/services/ipoService.js](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/backend/src/services/ipoService.js)
Provides Indian IPO intelligence (Mainboard & SME issues) including price bands, lot sizes, min investment, issue dates, subscription multiples, and GMP.

#### [backend/src/routes/apiRoutes.js](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/backend/src/routes/apiRoutes.js)
Exposes all REST endpoints:
* Auth: `/api/dashboard/login`, `/api/dashboard/logout`, `/api/auth/relogin-smartapi`
* Market & Stream: `/api/health`, `/api/instruments/search`, `/api/watchlist`, `/api/candles`, `/api/ipo`
* Account & Trading: `/api/account/snapshot`, `/api/trade/order`, `/api/trade/orders`, `/api/trade/trades`

#### [backend/test/parser.test.js](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/backend/test/parser.test.js)
Unit tests verifying packet length validation, 64-bit paise-to-rupee conversion, truncated/oversized error handling, and non-throwing error handling.

#### [backend/test/candleBucket.test.js](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/backend/test/candleBucket.test.js)
Tests `toEpochMs` for second and millisecond timestamps, and checks that 09:20 and 10:20 IST fall into the 09:15 and 10:15 hour buckets.

---

### Frontend Files — Detailed

#### [frontend/src/main.jsx](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/frontend/src/main.jsx)
React DOM entrypoint rendering `<App />` within `React.StrictMode`.

#### [frontend/src/App.jsx](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/frontend/src/App.jsx)
Top-level application container:
* Renders login gate or authenticated workstation.
* Top header with live cash balance, day P&L counter, connection state, and market hours indicator.
* Navigation tabs include Live Terminal, Wallet, IPO Hub, and Option Chain.
* Subscribes the selected symbol to live candles and passes `liveCandle` into the chart.

#### [frontend/src/components/Watchlist.jsx](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/frontend/src/components/Watchlist.jsx)
Interactive watchlist with debounced search autocomplete. Displays live LTP, price change, percentage change, and stale (>10s) warning indicators.

#### [frontend/src/components/SymbolDetail.jsx](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/frontend/src/components/SymbolDetail.jsx)
Displays OHLC, volume, buy/sell quantities, and full 5-level market depth order book for the selected symbol.

#### [frontend/src/components/CandleChart.jsx](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/frontend/src/components/CandleChart.jsx)
Chart studio on Lightweight Charts 4. Types: candle, OHLC, Heikin, line, area, baseline. Indicators are calculated in `indicators.js`. Intervals include 1m, 5m, 15m, 1h, and 1D. The last bar is patched with `series.update`. Crosshair text uses `statusRef`.

#### [frontend/src/components/TradingPanel.jsx](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/frontend/src/components/TradingPanel.jsx)
Live order desk with BUY/SELL toggle, Product (MIS/CNC), Order Type (Market/Limit), quantity input, estimated value calculation, 2-step confirmation modal, and live Order Book view.

#### [frontend/src/components/AccountPanel.jsx](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/frontend/src/components/AccountPanel.jsx)
Portfolio and wallet view showing Available Cash, Collateral, Margin Utilized, Real-Time Day P&L, Open Positions table with Square Off actions, and Demat Holdings.

#### [frontend/src/components/IpoPanel.jsx](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/frontend/src/components/IpoPanel.jsx)
IPO dashboard with category filters (All, Open, Upcoming, Closed) displaying price bands, lot sizes, timelines, subscription multiples, and GMP.

#### [frontend/src/components/OptionChain.jsx](file:///c:/Users/pp/OneDrive/Desktop/project001/project001/frontend/src/components/OptionChain.jsx)
Option hub. The selected call or put loads history from `POST /api/candles` and joins `chart:subscribe`, so its chart can move with the market. It is not historical-only.

---

## Part 3: What Is Left Behind / Incomplete

| # | Item | Current State | Impact |
| :--- | :--- | :--- | :--- |
| 1 | **Live IPO Data Feed** | Still static sample data in `ipoService.js` | IPO details do not auto-refresh. `NEXT.md` shows a proposed `ipos.markets` client. That code is not in the service. |
| 2 | **IPO Applications (Bidding)** | Not implemented | Angel One SmartAPI does not expose an IPO bidding endpoint; applications must be submitted via Angel One app/UPI. |
| 3 | **Stop-Loss & GTT Orders** | Only `MARKET` and `LIMIT` enabled | `STOPLOSS_MARKET`, `STOPLOSS_LIMIT`, and GTT trigger rules are not yet added to the schema. |
| 4 | **Order Modification & Cancellation** | Order Book is read-only | Orders can be viewed but must be cancelled or modified in the official Angel One mobile app. |
| 5 | **Session Refresh Token Path** | Relogins via TOTP on session expiry | Fully functional, but using `generateToken(refreshToken)` would be slightly faster. |
| 6 | **Multi-User Isolation** | Single-trader architecture | Only supports one Angel One account at a time. |
| 7 | **Frontend WebSocket Auto-Reconnect** | Manual reload on connection drop | Browser WebSocket does not auto-retry with exponential backoff on disconnect. |
| 8 | **Price Alerts & Fill Notifications** | No desktop or audible alerts | Trader must view the dashboard to observe limit fills. |
| 9 | **Nested Directory Structure** | Repository is located in `project001/project001/` | Cosmetic path nesting from initial workspace creation. |

---

## Part 4: Corrections & Improvements You Can Make

### 1. Connect Live IPO Feed (`backend/src/services/ipoService.js`)
```javascript
export class IpoService {
    async getAll() {
        try {
            const res = await fetch('https://api.ipos.markets/v1/ipos');
            if (!res.ok) throw new Error('IPO API unavailable');
            return await res.json();
        } catch {
            return this.getFallbackData();
        }
    }
}
```

### 2. Add Order Cancellation Route (`backend/src/routes/apiRoutes.js`)
```javascript
app.delete('/api/trade/order/:orderId', async (request) => {
    const sdk = deps.sessionManager.getSdk();
    const result = await sdk.cancelOrder({
        variety: 'NORMAL',
        orderid: request.params.orderId
    });
    return { ok: true, data: result };
});
```

### 3. Add Stop-Loss Order Types (`backend/src/routes/apiRoutes.js`)
```javascript
const orderSchema = z.object({
    confirm: z.literal(true),
    symbol: z.string().min(1),
    side: z.enum(['BUY', 'SELL']),
    orderType: z.enum(['MARKET', 'LIMIT', 'STOPLOSS_MARKET', 'STOPLOSS_LIMIT']).default('MARKET'),
    triggerPrice: z.number().positive().optional(),
    productType: z.enum(['INTRADAY', 'DELIVERY']).default('INTRADAY'),
    quantity: z.number().int().positive(),
    price: z.number().positive().optional()
});
```

---

## Part 5: API Endpoints Quick Reference

```mermaid
flowchart LR
    subgraph Public ["No Auth Required"]
        H["GET /api/health"]
        L["POST /api/dashboard/login"]
    end

    subgraph Auth ["Cookie Auth Required"]
        W1["GET /api/watchlist"]
        W2["POST /api/watchlist"]
        W3["DELETE /api/watchlist/:symbol"]
        S["GET /api/instruments/search?q="]
        A["GET /api/account/snapshot"]
        C["POST /api/candles"]
        I["GET /api/ipo"]
        T1["POST /api/trade/order"]
        T2["GET /api/trade/orders"]
        T3["GET /api/trade/trades"]
        R["POST /api/auth/relogin-smartapi"]
        LO["POST /api/dashboard/logout"]
    end

    subgraph WS ["WebSocket Relay"]
        WSE["ws://localhost:8080/ws"]
    end
```
