# Backend on a server (VPS) with Docker

Needs: Ubuntu server in India, 2 GB RAM, static IPv4, ports 80 and 443 open. The frontend stays on Vercel.

## 1. Check that Angel One answers this server

```sh
curl -s -o /dev/null -r 0-200 -w "%{http_code}\n" https://margincalculator.angelone.in/OpenAPI_File/files/OpenAPIScripMaster.json
```

`200` or `206`: go on. `403`: Angel One blocks this server, take another provider.

## 2. Install Docker and get the code

```sh
curl -fsSL https://get.docker.com | sudo sh
git clone https://github.com/abhinavmishra273008-create/p0001.git app
cd app
```

## 3. Settings

`DOMAIN` is the address of the backend. With an own domain, point an A record to the static IP. Without one, use the IP with dashes and `.sslip.io`, for example `13-233-10-20.sslip.io`.

```sh
echo "DOMAIN=13-233-10-20.sslip.io" > .env
cp backend/.env.example backend/.env
nano backend/.env
sudo chown 1000:1000 backend/.env && sudo chmod 600 backend/.env
```

In `backend/.env`: fill in the Angel One values, a password, the two secret keys, `FRONTEND_ORIGIN` = the exact address of the Vercel page, and keep `ENABLE_TRADING=false` for now.

## 4. Start

```sh
sudo docker compose up -d --build
sudo docker compose logs -f backend
```

Good: `Backend listening on 8080`, and `https://DOMAIN/health` opens in a browser.

## 5. Connect the page

In Vercel, set these and deploy again:

```
VITE_BACKEND_HTTP_URL=https://DOMAIN
VITE_BACKEND_WS_URL=wss://DOMAIN/ws
```

## Later

| What | Command |
|---|---|
| New version (market closed) | `git pull && sudo docker compose up -d --build` |
| After a change of `backend/.env` | `sudo docker compose restart backend` |
| Log | `sudo docker compose logs --tail 100 backend` |
| Stop | `sudo docker compose down` |

- Never `docker compose down -v`: `-v` deletes the rules, open trades and recordings.
- Run the backend in one place only. Two copies with one Angel One account disturb each other.
- Real trading: see [Real trading](SETUP.md#real-trading).
