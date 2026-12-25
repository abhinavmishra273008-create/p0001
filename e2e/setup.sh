#!/bin/sh
# Builds an isolated test copy of the app (own .data/.cache, no real .env).
# usage: sh e2e/setup.sh <name> <backendPort> <webPort>
set -e
SRC=/c/Users/pp/OneDrive/Desktop/p001/p001
RUN=/c/Users/pp/p001-e2e-run/$1
rm -rf "$RUN/app/backend/.data" "$RUN/app/backend/.cache" "$RUN/logs"
mkdir -p "$RUN/app/backend" "$RUN/app/frontend" "$RUN/logs"
cp -r "$SRC/backend/src" "$SRC/backend/package.json" "$RUN/app/backend/"
cp -r "$SRC/shared" "$SRC/package.json" "$RUN/app/"
cp -r "$SRC/backend/.data" "$SRC/backend/.cache" "$RUN/app/backend/"
# fresh test password / sessions; no real recordings in the test copy
rm -rf "$RUN/app/backend/.data/dashboard-auth.json" "$RUN/app/backend/.data/dashboard-sessions.json" "$RUN/app/backend/.data/ticks" "$RUN/app/backend/.data/recordings" "$RUN/app/backend/.cache/candle-history" "$RUN/app/backend/.cache/candles"
touch "$RUN/app/backend/.cache/instruments.json"
for d in node_modules backend/node_modules frontend/node_modules; do
  [ -e "$RUN/app/$d" ] || cmd //c mklink //J "$(cygpath -w "$RUN/app/$d")" "$(cygpath -w "$SRC/$d")" >/dev/null
done
# frontend is built from the real source into the test copy
(cd "$SRC/frontend" && VITE_BACKEND_HTTP_URL=http://localhost:$2 VITE_BACKEND_WS_URL=ws://localhost:$2/ws npx vite build --outDir "$(cygpath -w "$RUN/app/frontend/dist")" --emptyOutDir >"$RUN/logs/build.log" 2>&1)
echo ok "$1"
