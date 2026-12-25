# AngelOne Trading Dashboard

A full-stack market, option-chain and paper/live trading dashboard built with React, Fastify, Angel One SmartAPI and Angel SmartStream.

## Features

- Live watchlist and market feed
- Historical + live candlestick charts
- Timeframes: 1m, 2m, 3m, 5m, 10m, 15m, 30m, 1h and 1D
- Option chain, expiry and Greeks views
- Paper broker and optional live broker mode
- Shared global risk management
- Up to three encrypted trading accounts
- Persistent dashboard authentication
- Disk-backed candle history cache
- Broker-derived lot-size ordering with lots converted to actual units automatically

## Stack

- React 18 + Vite 6
- Tailwind CSS
- Lightweight Charts
- Node.js + Fastify 5
- Angel One SmartAPI REST
- Angel SmartStream WebSocket
- Zod, Vitest and AES-256-GCM

## Run locally

```powershell
npm install
npm run dev:backend
npm run dev:frontend
```

Frontend: `http://localhost:5173`  
Backend: `http://localhost:8080`

## Build and test

```powershell
npm test
npm run build
```

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Setup and operations](docs/SETUP.md)
- [Backend on a server with Docker](docs/DEPLOY.md)

`ENABLE_TRADING=true` unlocks the Real button; the app still starts in Paper. Read [Real trading](docs/SETUP.md#real-trading) first.
