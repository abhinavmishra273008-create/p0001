# AngelOne Trading Dashboard — Architecture

## 1. System overview

This project is a full-stack trading dashboard with:

- React + Vite frontend
- Fastify + WebSocket backend
- Angel One SmartAPI REST and SmartStream WebSocket integration
- Paper trading and live-trading execution modes
- Shared global risk management
- Optional multi-account trading for up to three saved accounts

The primary environment account supplies broker authentication and market feed. Added accounts use separate credentials and encrypted storage but share the same application-level risk state.

```mermaid
flowchart LR
    Browser[React Browser UI] -->|HTTP JSON| Fastify[Fastify Backend :8080]
    Browser <-->|WebSocket /ws or /wss| Fastify

    Fastify -->|REST| AngelREST[Angel One SmartAPI REST]
    Fastify <-->|SmartStream| AngelWS[Angel One SmartStream]

    Fastify --> Cache[Disk + Memory Candle Cache]
    Fastify --> AccountStore[AES-256-GCM Account Store]
    Fastify --> AuthStore[Dashboard Password Store]
    Fastify --> Risk[Global Risk Service]

    Fastify --> Paper[Paper Broker]
    Fastify --> Live[Live Broker]
```

## 2. Main technology stack

| Layer | Technology | Responsibility |
|---|---|---|
| Frontend | React 18, Vite 6 | UI, chart controls, option chain, watchlist, trading panels |
| Chart | Lightweight Charts | Candlestick, OHLC, line, area, baseline and indicator rendering |
| Styling | Tailwind CSS | Responsive dashboard styling |
| Backend | Node.js ES modules, Fastify 5 | HTTP APIs, WebSocket server, broker orchestration |
| WebSocket | `@fastify/websocket`, `ws` | Browser updates and Angel SmartStream connection |
| Broker REST | Angel One SmartAPI | Login, refresh, history, RMS, positions, orders and option data |
| Broker live feed | Angel SmartStream | Market ticks, live watchlist updates and candle formation |
| Validation | Zod | API payload and shared protocol validation |
| Testing | Vitest | Backend unit and integration-style tests |
| Account security | AES-256-GCM, scrypt | Encrypted account credentials and password verification |

## 3. Frontend architecture

The frontend entry points are:

- `frontend/src/main.jsx`: React bootstrap
- `frontend/src/App.jsx`: main application state and subscriptions
- `frontend/src/hooks/useBackendSocket.js`: WebSocket connection and reconnect handling
- `frontend/src/components/CandleChart.jsx`: chart rendering and timeframe controls
- `frontend/src/components/OptionChain.jsx`: option ladder and selected option chart
- `frontend/src/lib/api.js`: authenticated HTTP API helpers
- `frontend/src/lib/indicators.js`: candle bucketing and pure chart calculations

### REST

HTTP is used for operations that require request/response behavior:

- Dashboard login/session/password
- Instrument search
- Watchlist management
- Option chain, expiry and Greeks
- Broker mode and paper reset
- Account management
- Order placement/cancellation
- Indicator and risk settings

All browser API calls use `apiGet`, `apiPost`, `apiPut` and `apiDelete`. These helpers attach the bearer token when available and include cookies for same-site dashboard authentication.

### WebSocket

The browser connects to `/ws` or `/wss`. It maintains:

- A reconnecting WebSocket connection
- Chart subscriptions by symbol and interval
- A set of candle listeners
- Pending messages while disconnected
- Latest ticks and account snapshots

The frontend does not continuously poll historical candles. It subscribes once, receives `chart:init`, then consumes live candle/tick events.

## 4. Backend architecture

The backend is organized by responsibility:

| Module | Responsibility |
|---|---|
| `server.js` | App bootstrap, WebSocket room, subscriptions and process shutdown |
| `routes/apiRoutes.js` | HTTP API endpoints |
| `auth/sessionManager.js` | Angel login, JWT refresh and alternate broker roots |
| `auth/dashboardAuthStore.js` | Persistent dashboard password hash |
| `broker/angelRateGate.js` | Broker API queue, limits, dedupe and cooldown |
| `broker/angelHttp.js` | Angel request headers and JWT parsing |
| `broker/brokerAdapter.js` | Paper/live execution routing |
| `stream/smartStreamClient.js` | Angel SmartStream connection and subscriptions |
| `stream/candleAggregator.js` | Live tick to OHLCV candle aggregation |
| `services/historicalCandleService.js` | Broker history seed and disk cache |
| `services/instrumentMasterService.js` | Symbol, exchange and token master |
| `services/optionChainService.js` | Option strike, chain and Greeks |
| `accounts/multiAccountManager.js` | Up to three saved accounts |
| `accounts/secureAccountStore.js` | AES-256-GCM account credential storage |
| `services/riskManagementService.js` | Shared global risk and stop/exit state |

## 5. Authentication and sessions

There are three authentication layers:

1. **Dashboard login**: password verified against a persistent scrypt hash. It sets an httpOnly auth cookie and optionally provides a bearer token for WebSocket/API use.
2. **Angel primary session**: TOTP login creates JWT, refresh and feed tokens. Sessions refresh before JWT expiry.
3. **Added accounts**: credentials are encrypted with AES-256-GCM and stored in `.data/trading-accounts.enc.json`.

The primary Angel session is shared for market feed and account data. Added accounts are trading sessions; the limit is enforced at three accounts.

`ACCOUNT_ENCRYPTION_KEY` must remain stable. Changing it makes existing encrypted account records undecryptable. `ENABLE_TRADING=false` forces paper mode regardless of UI intent.

## 6. Broker communication

### SmartStream WebSocket

Used for live market ticks:

- Market watchlist prices
- Live option contract prices
- Feed health/stale detection
- Live candle updates
- Candle finalization

Angel SmartStream cannot provide a complete past candle history.

### SmartAPI REST

Used for state-changing or historical operations:

- Login and token refresh
- Historical candles
- RMS and positions
- Orders and order books
- Instrument master
- Option Greeks and chain values

The `AngelRateGate` queues calls and applies per-second, per-minute, per-hour and per-day limits. Duplicate calls are deduplicated, and HTTP 403/429 responses are treated as broker rate limits.

## 7. Candle architecture

### Supported chart timeframes

| UI | Internal interval | Historical source |
|---|---|---|
| 1 minute | `ONE_MINUTE` | Angel `ONE_MINUTE` |
| 2 minutes | `TWO_MINUTE` | Fetch Angel `ONE_MINUTE`, aggregate into 2-minute OHLCV |
| 3 minutes | `THREE_MINUTE` | Angel `THREE_MINUTE` |
| 5 minutes | `FIVE_MINUTE` | Angel `FIVE_MINUTE` |
| 10 minutes | `TEN_MINUTE` | Angel `TEN_MINUTE` |
| 15 minutes | `FIFTEEN_MINUTE` | Angel `FIFTEEN_MINUTE` |
| 30 minutes | `THIRTY_MINUTE` | Angel `THIRTY_MINUTE` |
| 1 hour | `ONE_HOUR` | Angel `ONE_HOUR` |
| 1 day | `ONE_DAY` | Angel `ONE_DAY` |

### Historical + live flow

```mermaid
sequenceDiagram
    participant UI as React Chart
    participant WS as Backend WebSocket
    participant Cache as Disk Candle Cache
    participant Broker as Angel REST
    participant Stream as Angel SmartStream

    UI->>WS: chart:subscribe(symbol, interval)
    WS->>Cache: Read cache
    alt Cache missing or stale
        WS->>Broker: Fetch historical session chunks
        Broker-->>WS: OHLCV rows
        WS->>Cache: Save normalized candles
    else Same-day cache available
        Cache-->>WS: Cached candles
    end
    WS-->>UI: chart:init
    Stream-->>WS: Live tick
    WS->>WS: Aggregate active candle
    WS-->>UI: chart:update every 300 ms
    WS-->>UI: candle:final at bucket close
    WS->>Cache: Append live finalized candles
```

Historical data is fetched once per cache key and IST day. The cache key is exchange, symbol token and interval. 2-minute candles use 1-minute broker data and are merged locally. Live candles merge over the history without refetching it.

Cache location:

- `.cache/candle-history/` for broker history
- `.cache/candles/` for live aggregation persistence

## 8. Option chain architecture

The option chain UI:

- Loads underlyings and expiries through REST
- Refreshes chain quotes/strike data periodically
- Uses live WebSocket ticks to update displayed LTP, OI and volume
- Subscribes to a selected option contract only while its chart tab is active
- Reuses the same historical-cache and live-candle pipeline

Keeping chart subscription limited to chart view avoids unnecessary symbol subscription and broker history work.

## 9. Paper/live trading architecture

```mermaid
flowchart TD
    Request[Trade Request] --> Risk{Global Risk Halted?}
    Risk -->|Yes| Block[Reject / Stop]
    Risk -->|No| Router{Broker Mode}
    Router -->|PAPER| Paper[PaperBroker]
    Router -->|LIVE| Env{ENABLE_TRADING=true?}
    Env -->|No| Block
    Env -->|Yes| Confirm{Explicit LIVE Confirmation?}
    Confirm -->|No| Block
    Confirm -->|Yes| Live[LiveBroker]
```

Paper mode owns virtual capital and in-memory positions. Paper MARKET orders fill at the latest live price. Paper LIMIT orders stay pending until the live price crosses the limit, and they count toward risk exposure only once filled. Every account's paper broker receives live prices. Live mode uses Angel order APIs. A live switch requires explicit confirmation and is blocked when open positions or pending orders exist.

The server starts in paper mode. `ENABLE_TRADING=true` unlocks the switch to live. After a stop with open real trades or orders the server starts in live mode to watch them (`returnToRealTrades` in `server.js`).

## 10. Order lifecycle and reconciliation

Every live direct order intent is first saved atomically as `PENDING_SUBMISSION`, then broker outcome is persisted as `SUBMITTED`, `REJECTED`, or `UNKNOWN`. Network/response ambiguity reconciles once against the Angel Order Book and never blindly resends the order.

At startup, reconnect and every 30 seconds, the application reconciles orders, trades and positions. Broker or endpoint failures are represented as partial reconciliation errors instead of assuming a clean state.

The in-memory duplicate fingerprint is only a UI-level protection. Persistent intent IDs and broker-order reconciliation are the restart-safe controls.

## 11. Multi-account architecture

Up to three accounts are supported by `MultiAccountManager`.

- Each account has its own `SessionManager` and broker routes.
- Account credentials are persisted encrypted.
- Account poll snapshots are gathered every 30 seconds.
- Risk state is not isolated per account; it is shared by the central `RiskManagementService`.
- Global stop-all and global halt protect the entire application.

## 12. Risk management

`RiskManagementService` tracks:

- Universal maximum loss/profit
- Profit-lock state
- Cost-to-cost exit state
- Stop-loss state
- Consecutive stop-loss limit
- Shared day P&L halt state
- Pending exits and open position state

Risk counters reset at a new IST trading day. A signal/order must pass both broker-mode checks and global risk checks.

## 13. Security controls

- Dashboard password is persisted as a salted scrypt hash; changing it signs out every other session
- HttpOnly auth cookie plus bearer authentication for HTTP and WebSocket
- CORS allowlist through `FRONTEND_ORIGIN` only (no wildcard domains); in production, localhost and `*` are not trusted
- Mutating requests (POST/PUT/PATCH/DELETE) must come from an allowed Origin/Referer
- WebSocket upgrades from an Origin outside the allowlist are rejected (prevents cross-site WebSocket hijacking)
- Dashboard tokens are never accepted in URLs: the browser sends the token as the first WebSocket message `{ "type": "auth", "token": ... }`; unauthenticated sockets are closed after 5 seconds
- Login attempts are throttled per IP (8 failures per 15 minutes)
- `TRUST_PROXY=false` by default; enable only behind a trusted reverse proxy
- AES-256-GCM for trading-account credential storage; the server refuses to start with the placeholder key from `.env.example`
- The SmartAPI SDK's own `error.log` writer (which records request headers and bodies) is silenced; only the sanitized application logger is used
- Live trading disabled by default/configuration
- Max order quantity/value enforced by environment limits; a live MARKET order is rejected when no fresh price exists to check the value limit
- Zod validation and server-side error sanitization

## 14. Persistence

| Data | Location | Purpose |
|---|---|---|
| Dashboard password | `.data/dashboard-auth.json` | Persistent login auth |
| Added account credentials | `.data/trading-accounts.enc.json` | Encrypted account records |
| Historical candles | `.cache/candle-history/*.json` | Daily broker history cache |
| Live candles | `.cache/candles/` | Recent live OHLCV data |
| Indicator settings | `backend/.data` or configured store | Indicator/risk settings and presets |

Sensitive `.env`, `.data` and audit/cache folders should never be committed.

## 15. Error handling and shutdown

The backend handles:

- Broker DNS/endpoint fallback
- JWT refresh fallback to fresh login
- SmartStream reconnects
- Market feed stale transitions
- Broker 403/429 cooldowns
- WebSocket reconnect and chart re-subscription
- Graceful SIGINT/SIGTERM shutdown

Duplicate backend watch processes should not run simultaneously on port 8080. Use `npm start` for one stable server, or stop existing listeners before `npm run dev`.

## 16. Testing strategy

Backend tests in `backend/test/` cover:

- Candle bucket and 2-minute aggregation behavior
- Angel rate-gate limits
- Option-chain parsing
- Dashboard auth
- Risk state machine
- Paper trading
- SmartAPI packet parser
- CORS origin allowlist
- WebSocket origin and token authentication
- Paper LIMIT fills and risk exposure
- Indicator calculations

Run:

```powershell
npm test
npm run build
```

## 17. Risk fail-closed behavior

Risk halt, halt reason, consecutive stop-loss count and IST day counters persist to `.data/risk-state.json`. A halt blocks new exposure but preserves verified exits and cancels.

New live exposure is blocked when SmartStream is stale, disconnected or reconnecting. Exits (risk exits and algo square-offs) and cancels are still sent, so a stop-loss is never blocked by a feed outage. Unknown or stale day-P&L triggers `UNKNOWN_PNL_SAFETY_HALT` instead of trusting a 30-second-old snapshot. Automated live entry signals use LIMIT orders; IOC and automated MARKET entries are prohibited. Risk exits (stop-loss, max-loss, profit-lock) use MARKET orders so that a position is closed even when price moves fast.

## 18. Lot conversion and instrument master source

Order tickets accept lot count. The frontend resolves the broker lot size from the instrument master and converts `lots × lotSize` into the actual quantity sent to Angel One. Multi-account signals use the same broker lot size for the selected symbol; account quantity is stored as lot count.
