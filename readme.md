# Angel One trader dashboard

Live watchlist, chart studio, option chain, portfolio, and order ticket. The browser talks only to this backend. Angel tokens stay on the server.

## Run

Commands must be run from this folder (`project001/project001`), not the outer Desktop folder.

```powershell
npm install
npm run dev:backend
npm run dev:frontend
```

- Backend: `http://localhost:8080`
- Frontend: `http://localhost:5173`
- Login password: `DASHBOARD_PASSWORD` in `backend/.env`

Copy `backend/.env.example` and `frontend/.env.example` if those files are missing. Do not commit `.env`.

## Checks

```powershell
npm test
npm run build -w frontend
```

Backend tests cover the binary parser and live candle bucket alignment. There is no frontend test runner.

## Docs

| File | Use it for |
| --- | --- |
| `FILE-GUIDE.md` | What each source file does |
| `TRADE-WEBSITE-GUIDE.md` | What the site shows, and how the client sees a chart |
| `architecture.md` | Current runtime design |
| `techstackandupdated.md` | Stack and recent behavior changes |
| `PROJECT-ARCHITECTURE-AUDIT.md` | Risks that are still open |
| `NEXT.md` | Work that is still not built |

`postman/` is API tooling notes. The website does not load those files.

## Live chart

The selected terminal symbol, and a selected option contract, join `chart:subscribe`. Angel SmartStream ticks update the current candle. History comes from `POST /api/candles`. A tick older than about 12 seconds does not open a new bar. Hour and day candles align to 09:15 IST.