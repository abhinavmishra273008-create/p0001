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
- `ACCOUNT_ENCRYPTION_KEY`: dedicated 32+ character key
- `ENABLE_TRADING=false`: keep real orders disabled until approved
- `MAX_ORDER_QTY`: maximum quantity per order
- `MAX_ORDER_VALUE`: maximum order value
- `EXPECTED_STATIC_IPS`: comma-separated approved outbound IP values for live trading infrastructure
- `TRUST_PROXY=false`: set true only behind a correctly configured trusted reverse proxy

Live switching is blocked until `EXPECTED_STATIC_IPS` is configured. The application does not discover or validate broker-side IP registration; the registered static IP and broker account policy must be verified in Angel One infrastructure.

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

## Static IP setup

- The outbound IP used to reach Angel One must match the IP/profile registered with the broker, if Angel One or your account requires IP whitelisting.
- Pin egress through one approved NAT/VPN/firewall device.
- Test DNS and HTTPS connectivity to `apiconnect.angelone.in` and `smartapisocket.angelone.in`.
- Do not run live trading through changing residential or mobile IP addresses.
- The application cannot add or verify broker-side static-IP registration; that must be done in Angel One/account configuration.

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
