# Architecture

## High-Level

```mermaid
flowchart LR
	FE[React Dashboard] -->|HTTP + WS| BE[Node Fastify Backend]
	BE -->|SDK login, REST calls| AO[Angel One SmartAPI]
	BE -->|SmartStream WS 2.0| SS[Smart Stream Service]
	BE --> CACHE[(Instrument Cache)]
```

## Trust Boundary

- Frontend is untrusted.
- SmartAPI credentials and session tokens are backend-only.
- Browser never talks directly to Angel One endpoints.

## Backend Modules

- `sessionManager`: logs in via TOTP + SDK, stores jwt/feed tokens in memory.
- `smartStreamClient`: connects to SmartStream WS v2.0, keeps subscriptions, reconnects with backoff.
- `parser`: pure function for Little Endian binary packets, returns safe result object.
- `instrumentMasterService`: downloads/caches instrument master locally.
- `accountPollingService`: fetches positions/holdings/RMS every 10s.
- `apiRoutes`: exposes guarded endpoints for frontend.

## Real-Time Flow

1. Backend logs into SmartAPI.
2. Backend opens SmartStream socket with required headers.
3. Backend sends ping every 30s.
4. Backend parses binary ticks and updates in-memory state.
5. Backend pushes throttled updates (~4/sec) to frontend WebSocket.
6. Frontend renders watchlist and symbol detail.

## Reliability Measures

- Exponential reconnect + jitter.
- Subscription replay after reconnect.
- Slow client eviction (`bufferedAmount` threshold).
- Process-level `uncaughtException` and `unhandledRejection` logging and feed restart attempt.
- Stale state if no tick >10s.

## Security Measures

- Cookie-based dashboard login (`httpOnly` cookie).
- CORS restricted to configured frontend origin.
- Redacted logs (tokens/secrets hidden).
- `.env` ignored from git.

## Parser Design

- Input: `Buffer`.
- Output: tagged union `{ ok: true, data } | { ok: false, error }`.
- Never throws to caller.
- Enforces exact packet size by mode.
- Reads LTP as 64-bit LE (not 32-bit) per observed packet format.

## Phase 2 Prepared (Disabled)

- Trade endpoint exists behind `ENABLE_TRADING` flag.
- Confirmation and order limits are validated before any future live call.
- Append-only audit logging is already wired.
