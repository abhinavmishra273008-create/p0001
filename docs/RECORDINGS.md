# Play a recording that somebody sent you

You need the app on your own computer. You do not need an Angel One account, and you should not ask for the one of the sender.

## Once

1. Install Node.js 20 or newer.
2. Get the app folder from the sender, **without** `backend/.env`, `backend/.data`, `backend/.cache` and `node_modules`.
3. In the app folder:

```powershell
npm install
Copy-Item backend/.env.example backend/.env
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

4. In `backend/.env`: set `ACCOUNT_ENCRYPTION_KEY` to the text the last command printed, and choose your own `DASHBOARD_PASSWORD` and `COOKIE_SECRET` (16 characters or more). Leave the `ANGELONE_` lines as they are and `ENABLE_TRADING=false`.

## Every time

1. Start both, each in its own window: `npm run dev:backend` and `npm run dev:frontend`.
2. Open `http://localhost:5173` and log in with your `DASHBOARD_PASSWORD`.
3. Replay Lab: **Add a recording**, choose the file (`.jsonl.gz`).
4. Choose **Recording** at the top, choose the recording, press **Open**.
5. Set Algo 1 or Algo 2, switch it on and press **Play**. All orders are pretend.

Without an Angel One account there are no live prices. Only recordings work.
