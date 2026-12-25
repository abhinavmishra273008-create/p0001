# Setup and Operations

## Prerequisites

- Node.js 20 or newer
- Angel One SmartAPI credentials
- Frontend and backend dependencies installed
- Optional HTTPS/reverse proxy for client deployment

## Install

```powershell
npm install
```

## Environment configuration

Create `backend/.env` from `backend/.env.example`, then set:

- `PORT`: backend port, normally `8080`
- `FRONTEND_ORIGIN`: frontend origin allowlist
- `DASHBOARD_PASSWORD`: initial dashboard password
- `COOKIE_SECRET`: stable cookie signing secret
- `ANGELONE_API_KEY`: SmartAPI public key
- `ANGELONE_CLIENT_CODE`: Angel account client code
- `ANGELONE_PIN`: Angel PIN
- `ANGELONE_TOTP_SECRET`: TOTP seed
- `ACCOUNT_ENCRYPTION_KEY`: dedicated 32+ character key. Generate one with:
  `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`
  The server refuses to start with the placeholder from `.env.example`.
- `ENABLE_TRADING=false`: keep real orders disabled until approved
- `MAX_ORDER_QTY`: maximum broker units per order; this limit is checked after converting lots to units (default example: 1800, the NIFTY freeze quantity)
- `MAX_ORDER_VALUE`: maximum estimated order value in rupees (default example: 500000)
- `TRUST_PROXY=false`: set true only behind a correctly configured trusted reverse proxy

Do not commit real secrets. Keep `ACCOUNT_ENCRYPTION_KEY` stable once added-account credentials are saved.

## Start development

```powershell
npm run dev:backend
npm run dev:frontend
```

Open:

- Frontend: `http://localhost:5173`
- Backend health: `http://localhost:8080/api/health`

Do not start multiple backend watch processes on the same port.

## Build and test

```powershell
npm test
npm run build
```

The build script builds backend validation and the Vite frontend bundle.

## Stop by port

Find listener PID:

```powershell
Get-NetTCPConnection -LocalPort 8080 -State Listen |
Select-Object OwningProcess
```

Kill listener:

```powershell
$listenerId = (Get-NetTCPConnection -LocalPort 8080 -State Listen).OwningProcess
Stop-Process -Id $listenerId -Force
```

Frontend port:

```powershell
$listenerId = (Get-NetTCPConnection -LocalPort 5173 -State Listen).OwningProcess
Stop-Process -Id $listenerId -Force
```

## Production checklist

- Set unique dashboard password and cookie secret
- Set a dedicated account encryption key
- Keep `ENABLE_TRADING=false` until live approval
- Set the real frontend HTTPS origin
- Deploy the backend behind HTTPS
- Restrict CORS to the deployed frontend origin
- Store `.env` and `.data` outside source control
- Backup `.data/dashboard-auth.json` and `.data/trading-accounts.enc.json`
- Restart the backend after changing account encryption configuration
- Monitor Angel SmartAPI rate limits and feed health

## Sessions

Dashboard sessions are held in server memory for 12 hours. Restarting the backend signs every user out; the password itself persists. Changing the password signs out every other session.

## Backups and ENABLE_TRADING

Back up these separately:

- `.env`: contains broker credentials and `COOKIE_SECRET`
- `.data/dashboard-auth.json`: dashboard password hash
- `.data/trading-accounts.enc.json`: encrypted added-account credentials
- `ACCOUNT_ENCRYPTION_KEY`: store in a separate secret manager or password vault

The encryption key and encrypted account file must be restored together. Losing the key makes the account file unreadable.

`ENABLE_TRADING=false` means:

- All live order, modify and cancel calls are hard-blocked in `LiveBroker`
- Added accounts remain in paper mode
- Paper trading and market data can still operate
- Switching an account to LIVE is rejected
- It does not replace broker-side controls, IP whitelisting or exchange risk controls

## Real trading

`ENABLE_TRADING=true` in `backend/.env` unlocks the **Real** button (restart the backend after changing it). The app starts in Paper; real orders need the button and its confirm window. Only one case starts in Real by itself: the app stopped while real trades or orders were open. It goes on watching them, and starts in Paper when they turn out to be closed.

The owner of the Angel One account must do this first:

1. Create the SmartAPI key with the **static IPv4 address** of the internet connection the backend runs on. Since 1 April 2026 Angel One refuses orders from any other address.
2. Switch on the F&O segment and have enough funds.
3. Ask Angel One whether an app written by somebody else may be used with this key. Exchange rules make a difference between own algos and algos of a vendor.
4. Place the first real order with one lot, by hand, and compare it with the order book in Angel One's own app.

Real orders are always LIMIT orders, because Angel One takes no MARKET orders from apps: "Market" is sent as a limit 1 % (the max slippage setting) through the last price.

## Hosted frontend/backend setup

- Leave `VITE_BACKEND_HTTP_URL` and `VITE_BACKEND_WS_URL` blank for a same-origin deployment.
- If frontend and backend are on separate domains, set the frontend variables to the deployed backend HTTP and WSS URLs.
- Set backend `FRONTEND_ORIGIN` to the exact deployed frontend HTTPS origin(s), separated by commas, for example `FRONTEND_ORIGIN=https://p001-78zy.vercel.app`. Wildcard domains are not trusted: every origin that should reach the backend, including Vercel preview URLs, must be listed. Requests and WebSocket connections from any other origin are rejected.
- Set `NODE_ENV=production` on the hosted backend so the auth cookie is `Secure` and localhost origins are no longer trusted.
- Localhost values are automatically ignored when the frontend is opened from a hosted domain.
