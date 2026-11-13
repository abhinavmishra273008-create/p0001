# Tech Stack And Update Log

## Stack Used

- Backend: Node.js 20+, JavaScript (ESM), Fastify, `ws`, `otplib`, `dotenv`, `zod`, `vitest`
- Frontend: React + Vite + Tailwind CSS (JS/JSX)
- Charts: `lightweight-charts`

## Update Log

### Step 1: Login

- Added SmartAPI SDK integration.
- Added TOTP-based login with `otplib`.
- Session tokens (`jwtToken`, `feedToken`) are memory-only.
- Added manual relogin endpoint for recovery.

### Step 2: SmartStream + Parser + Tests

- Added SmartStream WS v2 connection using required headers.
- Added ping/pong text frame handling.
- Added binary parser with mode-aware offsets and LE reads.
- Added parser tests:
	- truncated packet
	- oversized packet
	- invalid mode
	- malformed safety (no throw)
	- 64-bit LTP decode regression check

### Step 3: Backend Relay

- Added backend WS route for browser clients.
- Added throttled push (~4 fps).
- Added slow-client drop logic.
- Added stale tick detection.

### Step 4: Frontend Watchlist

- Added dashboard login UI.
- Added watchlist add/remove/select.
- Added live LTP + delta + delta % display.
- Added stream connection state badge.

### Step 5: Remaining Phase-1 Features

- Added symbol detail with OHLC/volume/qty/depth.
- Added account snapshot panel with 10-second polling.
- Added candle chart panel.
- Added market-hours status indicator (IST).
- Added local instrument master cache/search service.

## Known Uncertainties To Verify

1. SmartAPI SDK response shape for RMS/holdings/positions can vary by account and SDK version; UI currently treats them generically.
2. Candle API payload formatting (`fromdate`/`todate`) should be re-verified for your account timezone handling.
3. Instrument master field names can change; mapping currently uses common keys (`symbol`, `tradingsymbol`, `token`, `symboltoken`, `exch_seg`).
4. Index-feed-specific sequence-number ignore logic is documented but not explicitly detected by an index-instrument classifier in current code.
5. Session refresh path currently uses relogin strategy; `generateToken(refreshToken)` path can be added after confirming preferred production flow.

## Phase 2 (Prepared, Disabled)

- Trading endpoint exists with:
	- explicit confirmation field
	- max quantity check
	- max order value check
	- append-only audit log
- Live order call intentionally commented as TODO until payload verification.
