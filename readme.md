# Angel One SmartAPI Live Trader Dashboard (Phase 1)

View-only live dashboard for one trader. Browser talks only to backend. Backend talks to Angel One SmartAPI.

## Implemented Build Order

1. Login flow (backend TOTP + SDK session)
2. SmartStream WebSocket v2.0 client + binary parser + tests
3. Backend relay WebSocket + secured REST APIs
4. Frontend watchlist and live updates
5. Remaining features: quote detail, depth, account snapshot polling, candles, market-hours indicator, instrument cache/search

## Folder Structure

```text
project001/
	.gitignore
	package.json
	architecture.md
	readme.md
	techstackandupdated.md
	backend/
		.env.example
		package.json
		vitest.config.js
		src/
			config.js
			logger.js
			server.js
			auth/
				smartApiSdk.js
				sessionManager.js
			stream/
				parser.js
				smartStreamClient.js
			services/
				instrumentMasterService.js
				accountPollingService.js
				ipoService.js
			routes/
				apiRoutes.js
		test/
			parser.test.js
	frontend/
		.env.example
		package.json
		vite.config.js
		tailwind.config.js
		postcss.config.js
		index.html
		src/
			main.jsx
			App.jsx
			index.css
			lib/api.js
			hooks/useBackendSocket.js
			components/
				Watchlist.jsx
				SymbolDetail.jsx
				AccountPanel.jsx
				CandleChart.jsx
				TradingPanel.jsx
				IpoPanel.jsx
```

## Security Rules Enforced

- Secrets only in backend env files.
- `.env` is ignored via `.gitignore`.
- No Angel tokens are sent to frontend.
- Error logs pass through redaction utility.
- Dashboard protected by password login and server-managed `httpOnly` session cookie.
- CORS restricted to one frontend origin.

## Environment Setup

### Backend

Copy `backend/.env.example` to `backend/.env` and fill all values.

Required keys:

- `FRONTEND_ORIGIN`
- `DASHBOARD_PASSWORD`
- `COOKIE_SECRET`
- `ANGELONE_API_KEY`
- `ANGELONE_CLIENT_CODE`
- `ANGELONE_PIN`
- `ANGELONE_TOTP_SECRET`

### Frontend

Copy `frontend/.env.example` to `frontend/.env`.

## Install

```bash
npm install
```

## Run

Run in two terminals from repo root:

```bash
npm run dev:backend
```

```bash
npm run dev:frontend
```

Frontend opens at `http://localhost:5173`.

## Test and Build

```bash
npm run test -w backend
npm run build -w backend
npm run build -w frontend
```

## Current Features (Phase 1)

- SmartAPI login via official SDK `generateSession(clientCode, PIN, TOTP)`.
- Token handling in backend memory only.
- Auto reconnect with exponential backoff + jitter.
- Ping/pong handling for SmartStream.
- Binary parser with LTP/Quote/SnapQuote mode support.
- Parser tests include truncated/oversized/malformed buffers and 64-bit LTP decode check.
- Watchlist add/remove with live LTP, delta and delta % vs close.
- Stale ticker detection after 10 seconds.
- Connection badge: `CONNECTED`, `RECONNECTING`, `DISCONNECTED`.
- Symbol detail (OHLC, volume, buy/sell qty, best 5 depth).
- Account snapshot polling every 10 seconds (positions, holdings, RMS, day P&L estimate).
- Candle chart using Lightweight Charts.
- Instrument master download and local cache for symbol lookup.

## Live Trading & Advanced Features Active

- Live order placement via SmartAPI (`NORMAL` & `AMO` varieties, `BUY`/`SELL`, `MARKET`/`LIMIT`).
- Order Book and Trade Book history viewing directly in UI.
- Safety limits enforced: `MAX_ORDER_QTY` and `MAX_ORDER_VALUE` with 2-step confirmation modal.
- Append-only audit log saved to `backend/audit/orders.log`.
- Real-time Angel One Wallet & Margin breakdown (Available Cash, Collateral, Utilized Margin).
- Demat holdings and active intraday positions with individual and total Day P&L.
- Comprehensive Indian IPO Hub tracking active, upcoming, and listed IPOs with GMP and subscription metrics.
- Autocomplete search for instruments (NSE, BSE, MCX) in watchlist.
- Multi-timeframe candlestick charts (1m, 5m, 15m, 1D).

## Notes

- One WebSocket stream connection is used and reconnects automatically.
- Subscription guardrails enforce broker limits in code.
- If SmartAPI methods differ in future SDK versions, verify against official docs before changing payload shape.
