#!/bin/sh
# Another isolated copy from one already built, without building again (only the backend port in the page changes).
# usage: sh e2e/clone.sh <from> <fromPort> <to> <backendPort>
set -e
SRC=/c/Users/pp/OneDrive/Desktop/p001/p001
A=/c/Users/pp/p001-e2e-run/$1/app
B=/c/Users/pp/p001-e2e-run/$3/app
[ -e "$B" ] && { echo "$3 exists"; exit 1; }
mkdir -p "$B/backend" "$B/frontend" "$B/../logs"
cp -r "$A/backend/src" "$A/backend/package.json" "$B/backend/"
cp -r "$A/shared" "$A/package.json" "$B/"
cp -r "$A/frontend/dist" "$B/frontend/"
sed -i "s/localhost:$2/localhost:$4/g" "$B"/frontend/dist/assets/*.js
for d in node_modules backend/node_modules; do cmd //c mklink //J "$(cygpath -w "$B/$d")" "$(cygpath -w "$SRC/$d")" >/dev/null; done
sh "$SRC/e2e/reset.sh" "$3"
echo ok "$3"
