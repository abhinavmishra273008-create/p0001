#!/bin/sh
# Fresh .data/.cache for a test copy that is already built (keeps src + dist). usage: sh e2e/reset.sh <name>
SRC=/c/Users/pp/OneDrive/Desktop/p001/p001
RUN=/c/Users/pp/p001-e2e-run/$1
[ -n "$1" ] && [ -d "$RUN/app/backend" ] || { echo "no test copy $1"; exit 1; }
# the backend of the last run needs a few seconds to let go of its files
for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  rm -rf "$RUN/app/backend/.data" "$RUN/app/backend/.cache" "$RUN/logs" 2>/dev/null && break
  sleep 1
done
set -e
[ ! -e "$RUN/app/backend/.data" ] && [ ! -e "$RUN/app/backend/.cache" ] || { echo "files of $1 are still in use"; exit 1; }
mkdir -p "$RUN/logs"
cp -r "$SRC/backend/src" "$RUN/app/backend/"; cp -r "$SRC/shared" "$RUN/app/" # today's backend code; the frontend comes from setup.sh
cp -r "$SRC/backend/.data" "$SRC/backend/.cache" "$RUN/app/backend/"
rm -rf "$RUN/app/backend/.data/dashboard-auth.json" "$RUN/app/backend/.data/dashboard-sessions.json" "$RUN/app/backend/.data/ticks" "$RUN/app/backend/.data/recordings" "$RUN/app/backend/.cache/candle-history" "$RUN/app/backend/.cache/candles"
touch "$RUN/app/backend/.cache/instruments.json"
echo "$1 ready"
