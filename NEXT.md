# Next Steps & In-Depth Technical Guide

Updated against the current source. The sections below mix facts that are already true with proposals that are not in the running code.

## Status

| Item | State |
| --- | --- |
| Live terminal candles | Done. `chart:subscribe`, tick bucket, `series.update`. |
| Live option candles | Done. The selected contract joins the same room. |
| Chart types and indicators | Done in `CandleChart.jsx` and `indicators.js`. |
| `logWarn` export | Done. Server can start. |
| Chart `hover` crash | Done. Status text uses `statusRef`. |
| Live IPO feed | Not done. `ipoService.js` is still static 2024 sample data. The `ipos.markets` code below is a proposal only. |
| IPO bidding | Not done. |
| Stop-loss, GTT, cancel, modify | Not done. |

---

## 1. Data Transmission: Polling vs WebSocket (Is Polling Correct?)

### Transmission Matrix

| Metric | Update Frequency | Protocol / Channel | Why This Channel Is Used |
| :--- | :--- | :--- | :--- |
| **LTP, OHLC, 5-Level Depth** | Real-time (~4 updates/sec) | **SmartStream WebSocket v2.0** (Binary) | Exchange prices update in milliseconds. A persistent WebSocket is required to receive streaming Little-Endian ticks without HTTP request overhead. |
| **Cash Balance, Margin, Positions, Day P&L** | Every 10 seconds | **REST API Polling** (`/getRMS`, `/getPosition`) | **Angel One provides NO WebSocket stream for RMS margin, balance, or positions.** Polling is the only mechanism supported by the broker. |
| **Order Book & Trade Book** | Every 5 seconds (when viewed) | **REST API Polling** (`/getOrderBook`) | Angel One's experimental order socket is prone to connection drops during peak volatility. REST polling guarantees 100% reliable execution status retrieval. |

### The Verdict: Is Polling Correct?
**YES.** Polling for balance, margins, positions, and order status is completely correct:
1. **Broker Limitation:** Brokerage Risk Management Systems (RMS) do not emit WebSocket tick packets for ledger balances or portfolio adjustments. The official SmartAPI SDK routes all account metrics through HTTPS REST endpoints.
2. **Frequency Optimization:** Account balances only change when trades fill or positions fluctuate. Polling every 10 seconds is well within Angel One's rate limits (max 3 req/sec for account endpoints) and does not burden server resources.
3. **Hybrid Architecture:** The project uses a hybrid architecture: **WebSocket for sub-second market data** and **REST polling for transactional account state**.

---

## 2. Real IPO Data via `ipos.markets` & Trade/Chart Sync

### Why Can't You Trade or Chart an Unlisted IPO?
* **Pre-Listing Phase (Bidding/Allotment):** An IPO undergoing bidding or awaiting allotment does not trade on the stock exchange order book. There are no matched buy/sell orders, no Last Traded Price (LTP), no tick packets, and therefore **no candlestick bars can physically exist**.
* **Post-Listing Phase (Listing Day at 10:00 AM IST):** The stock receives an official exchange trading symbol (e.g. `SWIGGY-EQ`, token `21154`). At 10:00 AM IST on listing day, regular trading begins on NSE/BSE. From that exact second:
  1. The instrument appears in the scrip master.
  2. Searching the symbol in the Watchlist subscribes to live SmartStream ticks.
  3. Real-time candlesticks render on the chart.
  4. Market and Limit orders can be routed to the live exchange.

### Connecting Live Indian IPO Data (Replacing Static Samples)
To fetch live Indian IPO subscriptions, price bands, and dates from the free, public `ipos.markets` API, update `backend/src/services/ipoService.js` with the following implementation:

```javascript
export class IpoService {
    async getAll() {
        try {
            // Free public Indian IPO endpoint (no API key required)
            const response = await fetch('https://api.ipos.markets/v1/ipos');
            if (!response.ok) throw new Error(`HTTP error ${response.status}`);
            const data = await response.json();

            return data.map((item) => ({
                id: item.id || item.symbol,
                name: item.name,
                symbol: item.symbol,
                category: item.is_sme ? 'SME' : 'Mainboard',
                priceRange: `₹${item.min_price} - ₹${item.max_price}`,
                lotSize: item.lot_size,
                minInvestment: item.min_price * item.lot_size,
                issueSize: item.issue_size,
                openDate: item.bidding_start_date,
                closeDate: item.bidding_end_date,
                listingDate: item.listing_date,
                status: item.status?.toUpperCase() || 'UPCOMING',
                subscription: `${item.total_subscription || '0'}x`,
                gmp: item.gmp ? `+₹${item.gmp}` : 'N/A',
                description: item.about || 'Indian public issue'
            }));
        } catch (error) {
            console.error('Failed to fetch live IPO data from ipos.markets, using cached data:', error.message);
            return this.getFallbackData();
        }
    }

    getFallbackData() {
        // Fallback dataset to prevent blank UI if the external network is unreachable
        return [
            {
                id: 'ntpc-green',
                name: 'NTPC Green Energy Limited',
                symbol: 'NTPCGREEN',
                category: 'Mainboard',
                priceRange: '₹102 - ₹108',
                lotSize: 138,
                minInvestment: 14904,
                issueSize: '₹10,000 Cr',
                openDate: '2024-11-19',
                closeDate: '2024-11-22',
                listingDate: '2024-11-27',
                status: 'OPEN',
                subscription: '2.42x',
                gmp: '+₹12.00 (+11.1%)',
                description: 'Renewable energy arm of NTPC focused on solar and wind power portfolio expansion.'
            }
        ];
    }
}
```

---

## 3. Candlestick Chart: Implementation & Interactivity

The project includes an interactive candlestick chart rendered with **TradingView Lightweight Charts v4**.

* **Component:** `frontend/src/components/CandleChart.jsx`
* **Supported Intervals:**
  * `1m` (One-Minute bars — defaults to 2 hours of historical lookback)
  * `5m` (Five-Minute bars — defaults to 8 hours of historical lookback)
  * `15m` (Fifteen-Minute bars — defaults to 24 hours of historical lookback)
  * `1D` (Daily bars — defaults to 30 days of historical lookback)

### How It Operates:
1. When a symbol is clicked in the Watchlist, `App.jsx` constructs an ISO datetime range (`fromdate`, `todate`) based on the selected interval.
2. An HTTP `POST /api/candles` request is sent to the backend.
3. The backend invokes `sdk.getCandleData({ exchange, symboltoken, interval, fromdate, todate })`.
4. The returned OHLC array is sorted chronologically and loaded into the Lightweight Charts candlestick series.
5. Up-candles are colored green (`#10b981`), down-candles are colored red (`#ef4444`). The chart dynamically recalculates dimensions on window resize.

---

## 4. Dashboard Password: Purpose & Implementation

### Why Is a Dashboard Password Required?
Your backend server runs with direct access to your **Angel One production API credentials**:
* `ANGELONE_API_KEY`
* `ANGELONE_CLIENT_CODE`
* `ANGELONE_PIN`
* `ANGELONE_TOTP_SECRET`
* Active in-memory session tokens (`jwtToken`, `feedToken`) capable of executing market orders with real funds.

Without authentication:
* Any machine on your local network (LAN/Wi-Fi) could load `http://localhost:5173` or call port `8080`.
* An unauthorized party could view your real-time Demat holdings, see your cash ledger balance, and place live BUY/SELL orders that deduct real money from your trading account.

### Implementation Details:

```mermaid
sequenceDiagram
    participant Browser as Frontend (React)
    participant Server as Fastify Backend
    participant AngelOne as Angel One SmartAPI

    Browser->>Server: POST /api/dashboard/login { password: "..." }
    Server->>Server: Validate against DASHBOARD_PASSWORD in .env
    alt Password Invalid
        Server-->>Browser: 401 Unauthorized { error: "Invalid credentials" }
    else Password Valid
        Server->>Server: Generate crypto.randomUUID()
        Server->>Server: Store sessionId in dashboardSessions Set
        Server-->>Browser: Set-Cookie: dash_auth=<UUID>; HttpOnly; SameSite=Lax; Path=/
    end

    Note over Browser,Server: Subsequent API & WebSocket calls
    Browser->>Server: GET /api/account/snapshot (Cookie: dash_auth=<UUID>)
    Server->>Server: Fastify preHandler hook verifies session in dashboardSessions
    Server->>AngelOne: Fetch real account margins & positions
    Server-->>Browser: Return account snapshot
```

1. **Password Match:** `POST /api/dashboard/login` compares the submitted password against `env.DASHBOARD_PASSWORD`.
2. **`httpOnly` Session Cookie:** On successful login, the server generates a cryptographically secure random UUID (`crypto.randomUUID()`), stores it in an in-memory `Set`, and responds with a `dash_auth` cookie marked `httpOnly: true`. This prevents client-side JavaScript (e.g. cross-site scripting vulnerabilities) from stealing the session token.
3. **Route Guard:** Fastify executes a global `preHandler` hook on all API endpoints (excluding `/api/health` and `/api/dashboard/login`). If `request.cookies.dash_auth` is missing or not registered in the active sessions `Set`, the backend terminates the request with `401 Unauthorized` before interacting with Angel One.
4. **WebSocket Authentication:** The `/ws` endpoint inspects the initial HTTP upgrade handshake cookies. If `dash_auth` is missing or invalid, it immediately closes the socket with code `1008` (Policy Violation).
