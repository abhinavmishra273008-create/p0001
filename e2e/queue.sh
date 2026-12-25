#!/bin/sh
# Runs the test scripts one after the other (one stack at a time, so timing stays honest) and saves the evidence of each.
# Lines of queue.txt: <copy> <script> <evidence folder> [VAR=value ...]       usage: bash e2e/queue.sh
E=/c/Users/pp/OneDrive/Desktop/p001/p001/e2e
R=/c/Users/pp/p001-e2e-run
Q=$R/queue.txt
while [ -s "$Q" ]; do
  line=$(head -n 1 "$Q"); tail -n +2 "$Q" > "$Q.new"; mv "$Q.new" "$Q"
  set -- $line
  [ -n "$3" ] || continue
  copy=$1; script=$2; ev=$3; shift 3
  echo "$(date +%T) start $script on $copy -> $ev"
  sh "$E/reset.sh" "$copy" || { echo "reset of $copy failed"; continue; }
  env "$@" RUN="$copy" node "C:/Users/pp/OneDrive/Desktop/p001/p001/e2e/$script.mjs" > "$R/$ev.out" 2> "$R/$ev.err"
  echo "$(date +%T) end $script (exit $?)"
  sleep 3
  mkdir -p "$R/evidence/$ev/logs"
  cp "$R/$copy/logs/"* "$R/evidence/$ev/logs/"
  for f in execution-timelines.jsonl order-intents.json recorder-state.json risk-state.json; do cp "$R/$copy/app/backend/.data/$f" "$R/evidence/$ev/" 2>/dev/null; done
  cp "$R/$ev.out" "$R/evidence/$ev/logs/run.out"; [ -s "$R/$ev.err" ] && cp "$R/$ev.err" "$R/evidence/$ev/logs/run.err"
  echo "$(date +%T) saved $ev: $(tail -n 1 "$R/$ev.out" | cut -c1-200)"
done
echo "$(date +%T) QUEUE EMPTY"
