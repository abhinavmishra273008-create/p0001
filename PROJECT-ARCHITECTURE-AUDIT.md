# Angel One Trader Dashboard — Architecture & Delivery Audit

**Reviewed:** 20 November 2026 (IST)  
**Scope:** source code and configuration in this repository. No broker credentials, live account, or live trading request was used.

## Executive status

This is a React/Vite trading workstation backed by a Fastify service that authenticates to Angel One SmartAPI, obtains instrument data, streams quotes, builds live candles, exposes portfolio/options/IPO endpoints, and can route live orders.

Login, watchlist, live quotes, chart studio, option charts, account snapshot, IPO display, order history, and guarded order submission are implemented. The earlier startup crash is fixed: `logger.js` now exports `logWarn`. Terminal and option charts both subscribe to live candles. A historical login error may still have written secrets to `error.log`; rotate those credentials if that file was ever committed.

Current product and file docs are `TRADE-WEBSITE-GUIDE.md` and `FILE-GUIDE.md`.

## System architecture

```mermaid
flowchart LR
  User[Browser user] --> UI[React + Vite frontend]
  UI -->|HTTPS REST + cookie| API[Fastify API]
  UI <-->|Authenticated WebSocket /ws| API
  API --> Session[SessionManager / TOTP]
  Session --> Broker[Angel One SmartAPI]
  API --> Stream[SmartStreamClient]
  Stream <-->|Binary ticks| Feed[Angel One Smart Stream]
  Stream --> Parser[Packet parser]
  Parser --> TickCache[Watchlist + latest ticks]
  Parser --> Candles[CandleAggregator]
  Candles --> API
  API --> Services[Account, instruments, history, options, IPO]
  Services --> Broker
  API --> Cache[.cache instrument/candle data]
  API --> Audit[audit/orders.log]
```

### Runtime ownership

| Area | Responsibility | State |
|---|---|---|
| Frontend | Login, views, REST calls, WebSocket state, chart rendering | Implemented |
| Fastify API | Cookie gate, input validation, REST and WebSocket endpoints | Implemented |
| Session/auth | SmartAPI SDK and TOTP session renewal | Implemented |
| Market data | Stream connection, reconnection, binary parsing, quote cache | Implemented |
| Chart data | Broker history + in-process OHLCV aggregation + reconciliation | Implemented |
| Trading | Confirmed orders, limits, duplicate window, audit log, timeout reconciliation | Implemented, needs hardening |
| Persistence | Local JSON cache and append-only order audit | Partial; no database/shared state |

## Component architecture

```mermaid
flowchart TB
  App --> Socket[useBackendSocket]
  App --> Watchlist
  App --> SymbolDetail
  App --> CandleChart
  App --> TradingPanel
  App --> AccountPanel
  App --> OptionChain
  App --> IpoPanel
  Socket -->|bootstrap/ticks/feed status| App
  Watchlist -->|search/add/remove| REST[API client]
  CandleChart -->|chart subscribe / candle events| Socket
  TradingPanel -->|order/order book| REST
  AccountPanel -->|account snapshot| REST
  OptionChain -->|expiries/chain| REST
  IpoPanel -->|IPO list| REST
```

## How the chart is produced and updated

```mermaid
sequenceDiagram
  participant C as CandleChart
  participant A as App / socket hook
  participant F as Fastify
  participant H as HistoricalCandleService
  participant B as Angel One
  participant G as CandleAggregator

  C->>A: select symbol / interval
  A->>F: WS chart:subscribe
  A->>F: POST /api/candles
  F->>H: request cached or broker history
  H->>B: getCandleData when cache misses
  H-->>A: normalized ascending OHLCV rows
  F-->>A: WS chart:init
  B-->>G: binary market tick via SmartStream
  G->>G: bucket tick into 1m, 5m, 15m, 1h, 1d OHLCV
  G-->>A: candle:update (forming) / candle:final
  A-->>C: replace live candle or refresh series
  B-->>F: reconnect after gap
  F->>H: re-fetch subscribed chart history
  F-->>A: chart:reconciled
```

`CandleChart.jsx` is a chart studio: candle, OHLC, Heikin, line, area, and baseline, plus client-side indicators. Terminal and option charts both send `chart:subscribe`. The forming bar is patched with `series.update`. REST history and `chart:init` can still overlap; the client ignores a stale response when the symbol or interval changed.

## Setup guide

1. Use Node.js 20+ and npm. Run commands from the repository root.
2. Install dependencies: `npm install`.
3. Create `backend/.env` from `backend/.env.example`. Set real dashboard, cookie, and Angel One values. Use `ENABLE_TRADING=false` until all verification is complete.
4. Create `frontend/.env` from `frontend/.env.example`; local defaults point to port 8080 and Vite port 5173.
5. Start backend: `npm run dev:backend`; start frontend separately: `npm run dev:frontend`.
6. Open the Vite URL, log in with `DASHBOARD_PASSWORD`, then add a valid instrument.

### Missing setup/documentation

- There is still no production deployment guide, OpenAPI spec, or secret-rotation runbook.
- There is no committed `.env` (correct), but no documented secret manager or secret rotation process.

## Confirmed errors and risks

| Priority | Finding | Evidence / impact | Recommended correction |
|---|---|---|---|
| Fixed | Backend import failure | `logWarn` is exported from `logger.js` with the same redaction as the other log helpers. | Keep the export. A startup smoke test is still useful. |
| Critical | Secrets exposed in `error.log` | A past login error can contain client code, PIN, TOTP, and API key. | Rotate exposed SmartAPI credentials if that log was shared or committed. Never log request headers or bodies that contain secrets. |
| High | Live trading defaults on | `.env.example` sets `ENABLE_TRADING=true`. A copied example can enable real order routing. | Default it to `false`; require an explicit production-only enablement and stronger authorization. |
| High | Dashboard sessions are memory-only and unbounded | Sessions are a `Set`, with no expiry, rotation, logout-all, rate limit, or cross-process sharing. | Use a server-side session store with TTL; rate-limit login; set secure cookies in production; add CSRF protection for cookie-authenticated writes. |
| High | IPO data is hard-coded and dated | `IpoService` embeds 2024 records and calls them current. | Replace with a maintained provider/feed or clearly label static demo data and date it. |
| Medium | Option-chain fallbacks can look live | Spot defaults, synthetic OI/price, and assumed volatility are mixed with live data. | Add `source`/`isEstimated` on every derived field and show a prominent UI label. |
| Medium | Watchlist state is global and transient | One user can alter the process-wide watchlist; restart loses it. | Scope watchlists per user/session and persist intentionally. |
| Medium | WebSocket command errors are silently discarded | Malformed/unknown messages and failed subscriptions often return no client acknowledgement. | Define WS schemas and response/error envelopes with correlation IDs. |
| Medium | API errors are hidden as successful empty results | Several account/options/order-book endpoints return `{ ok: true, data: [] }` on failure. | Return appropriate HTTP errors and a safe UI state; log redacted cause and metric. |
| Medium | Order idempotency is weak | A three-second in-memory fingerprint is not a durable idempotency key and does not include user/session. | Accept an `Idempotency-Key`, persist its outcome, and reconcile by broker identifiers/time range. |
| Low | UI quantity max is fixed at 50 | `TradingPanel` does not read `MAX_ORDER_QTY`, so the UI can diverge from server policy. | Return limits from health/config and enforce/display them dynamically. |
| Low | Currency glyphs are garbled in source display | Several strings show `â‚¹` / `âœ•`, indicating encoding corruption. | Save UTF-8 consistently and replace corrupt literals. |

## Optimization and reliability plan

1. **Stabilize first:** rotate secrets if `error.log` was shared, default trading off, and keep a startup smoke test.
2. **Protect orders:** durable idempotency, account-level risk controls, market-calendar checks, structured audit events, and an order-status/reconciliation screen before retry.
3. **Make data truthful:** tag broker vs calculated vs stale data; replace static IPOs; surface upstream failures instead of empty success responses.
4. **Scale transport:** batch or delta-compress 250 ms tick messages, only broadcast symbols subscribed by each browser, apply per-client rate/subscription limits, and measure `bufferedAmount`/dropped messages.
5. **Improve chart efficiency:** use one initialization path (REST *or* WS), cache with bounded/LRU eviction, cancel superseded history requests, and move aggregation/cache state to a shared store if multiple backend instances are needed.
6. **Improve operability:** structured JSON logging, request IDs, metrics for SmartAPI errors/reconnects/latency/order outcomes, readiness endpoint, graceful shutdown, and retention rules for audit/cache files.
7. **Test contracts:** unit-test services and order safety; integration-test REST/WS contracts with a mock SmartAPI; browser-test login, watchlist, chart, and disabled-trading flows.

## Verification performed

- `logWarn` imports successfully from `backend/src/logger.js`.
- `npm run test -w backend` passed parser tests and `candleBucket.test.js` (8 tests).
- `npm run build -w frontend` passed after the chart studio and live-candle work.
- No browser click-through of a live market session was recorded in this audit.

## File-by-file guide

See `FILE-GUIDE.md` for the current per-file explanation. The tables below are a short index.

### Root

| File | Description |
|---|---|
| `package.json` | npm workspace scripts for backend/frontend build, test, and development. |
| `package-lock.json` | Locked npm dependency graph. |
| `readme.md`, `architecture.md`, `FILE-GUIDE.md`, `TRADE-WEBSITE-GUIDE.md` | Current onboarding, design, file map, and product guide. |
| `FULL-PROJECT-MARKDOWN.md`, `NEXT.md`, `techstackandupdated.md` | Updated with the live-chart and logger changes. `NEXT.md` still contains proposed IPO code that is not implemented. |
| `AGENTS.md` | API skill rule, plus a pointer to the current app docs. |

### Backend configuration and entrypoint

| File | Description |
|---|---|
| `backend/package.json` | Backend scripts and Fastify, SmartAPI, WebSocket, Zod, TOTP dependencies. |
| `backend/.env.example` | Required server configuration and trading limits; should default trading off. |
| `backend/vitest.config.js` | Vitest node test settings and coverage reporters. |
| `backend/src/config.js` | Loads and validates environment variables with Zod. |
| `backend/src/logger.js` | `logInfo`, `logWarn`, and `logError`, with secret redaction. |
| `backend/src/server.js` | Composition root: plugins, auth gate, in-memory state, stream/candle event wiring, WS server, bootstrap. |
| `backend/src/routes/apiRoutes.js` | REST endpoints, request schemas, dashboard cookie login, order safety and audit handling. |

### Backend auth, services, and stream

| File | Description |
|---|---|
| `backend/src/auth/smartApiSdk.js` | CommonJS-to-ESM bridge that creates the SmartAPI SDK. |
| `backend/src/auth/sessionManager.js` | Generates TOTP login sessions, deduplicates concurrent logins, and refreshes after expiry. |
| `backend/src/services/accountPollingService.js` | Polls positions, holdings, and RMS; derives margin and daily P&L snapshot. |
| `backend/src/services/historicalCandleService.js` | Gets broker candles, normalizes/validates them, caches them, and merges active candle data. |
| `backend/src/services/instrumentMasterService.js` | Downloads/caches/searches the instrument master and identifies option contracts/expiries. |
| `backend/src/services/ipoService.js` | Returns static IPO records; not live market data. |
| `backend/src/services/optionChainService.js` | Builds option chain, calls broker Greeks/PCR when available, otherwise calculates/estimates values. |
| `backend/src/stream/parser.js` | Safely decodes SmartStream binary packets for modes 1–3. |
| `backend/src/stream/smartStreamClient.js` | Manages broker WS connection, ping/reconnect, subscriptions, and parsed tick callbacks. |
| `backend/src/stream/candleAggregator.js` | Buckets ticks into OHLCV candles. 1h and 1D align to 09:15 IST. Emits updates only when OHLC or volume changes. |
| `backend/src/stream/feedHealthManager.js` | Tracks live, stale, and reconnecting states and emits recovery events. |
| `backend/test/parser.test.js` | Tests valid, truncated, oversized, malformed, and non-throwing binary parser behavior. |
| `backend/test/candleBucket.test.js` | Tests second-vs-millisecond timestamps and 09:15 IST hourly buckets. |

### Frontend

| File | Description |
|---|---|
| `frontend/package.json` | React/Vite/Tailwind/Lightweight Charts dependencies and scripts. |
| `frontend/.env.example` | Browser-exposed backend HTTP and WebSocket URLs. |
| `frontend/index.html` | Vite HTML mount document. |
| `frontend/vite.config.js` | Vite React build configuration. |
| `frontend/tailwind.config.js` | Tailwind source/content configuration. |
| `frontend/postcss.config.js` | Tailwind and Autoprefixer PostCSS plugins. |
| `frontend/src/main.jsx` | React DOM entrypoint and Strict Mode wrapper. |
| `frontend/src/index.css` | Tailwind layers, dark theme, shared panel/badge styles. |
| `frontend/src/App.jsx` | Top-level authentication, navigation, polling, selected-symbol, and chart subscription orchestration. |
| `frontend/src/lib/api.js` | Fetch wrappers with cookies and backend URL helpers. |
| `frontend/src/hooks/useBackendSocket.js` | Browser WebSocket lifecycle, global quote state, and candle-event listener registry. |
| `frontend/src/components/Watchlist.jsx` | Debounced instrument search, add/remove actions, live quote rows. |
| `frontend/src/components/SymbolDetail.jsx` | Quote, OHLC, volume, and five-level depth details. |
| `frontend/src/components/CandleChart.jsx` | Chart studio. Crosshair text is written to `statusRef`, not a `hover` state. |
| `frontend/src/components/TradingPanel.jsx` | Order form, confirmation, order-book view, and API submission. |
| `frontend/src/components/AccountPanel.jsx` | Positions, holdings, margin, and P&L display. |
| `frontend/src/components/OptionChain.jsx` | Expiry selection, chain, and a live option candle chart. |
| `frontend/src/components/IpoPanel.jsx` | IPO cards, status filter, and static-data presentation. |

### Supporting project material

| Path | Description |
|---|---|
| `postman/skills/**` | Local Postman procedural guidance and references; these are development instructions, not runtime application code. |
| `.cache/**` | Runtime-generated instrument/candle cache; should not be treated as source of truth. |
| `audit/orders.log` | Runtime-generated order intent/result log; sensitive operational data, protect and rotate it. |
| `error.log` (parent directory) | Sensitive historical SDK error log; rotate credentials and remove/ignore it. |

## Recommended target deployment shape

```mermaid
flowchart LR
  Browser --> TLS[HTTPS reverse proxy]
  TLS --> Web[Static frontend]
  TLS --> API[Fastify replicas]
  API --> Redis[(Redis: sessions, idempotency, quote fan-out)]
  API --> DB[(Database: users, watchlists, audit, orders)]
  API --> Secrets[Secret manager]
  API --> Angel[Angel One REST + stream]
  API --> Obs[Logs, metrics, alerts]
```

For single-user local development, the current in-memory/local-file model can run. For real-money or multi-user use, the target shape above is the minimum direction: durable state, secrets management, monitored order reconciliation, and explicit data provenance.
