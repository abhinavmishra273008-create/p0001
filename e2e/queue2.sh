#!/bin/sh
# Runs the test scripts one after the other (one stack at a time, so timing stays honest) and saves the evidence of each.
# Round 2: results go to evidence2; the queue file is the argument (two queues may run side by side on different copies).
# Lines of it: <copy> <script> <evidence folder> [VAR=value ...]       usage: bash e2e/queue2.sh <queue file>
E=/c/Users/pp/OneDrive/Desktop/p001/p001/e2e
R=/c/Users/pp/p001-e2e-run; EV=$R/evidence2; mkdir -p $EV
Q=$R/$1; shift
while [ -s "$Q" ]; do
  line=$(head -n 1 "$Q"); tail -n +2 "$Q" > "$Q.new"; mv "$Q.new" "$Q"
  set -- $line
  [ -n "$3" ] || continue
  copy=$1; script=$2; ev=$3; shift 3
  echo "$(date +%T) start $script on $copy -> $ev"
  sh "$E/reset.sh" "$copy" || { echo "reset of $copy failed"; continue; }
  env "$@" RUN="$copy" node "C:/Users/pp/OneDrive/Desktop/p001/p001/e2e/$script.mjs" > "$EV/$ev.out" 2> "$EV/$ev.err"
  rc=$?; echo "$(date +%T) end $script (exit $rc)"
  sleep 3
  mkdir -p "$EV/$ev/logs"
  cp "$R/$copy/logs/"* "$EV/$ev/logs/"
  for f in execution-timelines.jsonl order-intents.json recorder-state.json risk-state.json; do cp "$R/$copy/app/backend/.data/$f" "$EV/$ev/" 2>/dev/null; done
  cp "$EV/$ev.out" "$EV/$ev/logs/run.out"; [ -s "$EV/$ev.err" ] && cp "$EV/$ev.err" "$EV/$ev/logs/run.err"
  echo "$(date +%T) saved $ev: $(tail -n 1 "$EV/$ev.out" | cut -c1-200)"
done
echo "$(date +%T) QUEUE EMPTY"
