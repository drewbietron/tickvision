#!/usr/bin/env bash
#
# Checks that the engine answers on its dashboard port, and restarts the
# service when it has not for two checks running. launchd already restarts
# the engine when it exits; this covers an engine that is alive but stuck.
# It also rotates the engine's logs, which launchd never does.
#
# The com.marketai.watchdog agent that scripts/service.sh installs runs this
# every five minutes. It is safe to run by hand: bash scripts/watchdog.sh

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LABEL="com.marketai.engine"
DOMAIN="gui/$(id -u)"
LOG_DIR="$ROOT/logs"
STRIKES_FILE="$LOG_DIR/watchdog.strikes"
LOG="$LOG_DIR/watchdog.log"
# Restart after this many failed checks in a row
STRIKES_TO_RESTART=2
# Rotate a log once it is this large, in MB, keeping the last part of it
LOG_ROTATE_MB=200

mkdir -p "$LOG_DIR"
say() { echo "$(date '+%Y-%m-%d %H:%M:%S') $*" >>"$LOG"; }

port="$(grep -E '^DASHBOARD_PORT=' "$ROOT/.env" 2>/dev/null | cut -d= -f2 | tr -d '"' || true)"
port="${port:-4317}"

# Nothing to watch when the service is not installed, and nothing to judge
# in an engine that is still starting up.
info="$(launchctl print "$DOMAIN/$LABEL" 2>/dev/null)" || exit 0
pid="$(echo "$info" | awk '/^[[:space:]]*pid = /{print $3}')"
if [[ -n "$pid" ]]; then
  # macOS ps prints elapsed time as [[dd-]hh:]mm:ss; under two minutes is "00:ss" or "01:ss".
  etime="$(ps -o etime= -p "$pid" 2>/dev/null | tr -d ' ')"
  if [[ "$etime" =~ ^0[01]:[0-9]{2}$ ]]; then
    rm -f "$STRIKES_FILE"
    exit 0
  fi
fi

# The engine judges itself: 200 when it can see the market, 503 when it
# cannot (src/server/health.ts). No answer at all counts the same as 503.
reply="$(curl -sS --max-time 10 -w '\n%{http_code}' "http://127.0.0.1:$port/api/health" 2>/dev/null || true)"
code="${reply##*$'\n'}"
body="${reply%$'\n'*}"
if [[ "$code" == "200" ]]; then
  rm -f "$STRIKES_FILE"
else
  strikes=$(( $(cat "$STRIKES_FILE" 2>/dev/null || echo 0) + 1 ))
  echo "$strikes" >"$STRIKES_FILE"
  say "engine unhealthy (HTTP ${code:-none}) ${body:-no answer} (strike $strikes of $STRIKES_TO_RESTART)"
  if (( strikes >= STRIKES_TO_RESTART )); then
    say "restarting $LABEL"
    launchctl kickstart -k "$DOMAIN/$LABEL" 2>>"$LOG" || say "restart failed"
    rm -f "$STRIKES_FILE"
    osascript -e 'display notification "The engine stopped answering and was restarted." with title "Tick Vision"' \
      >/dev/null 2>&1 || true
  fi
fi

# launchd opens these for append, so truncating in place is safe.
for f in "$LOG_DIR/engine.log" "$LOG_DIR/engine.err.log"; do
  [[ -f "$f" ]] || continue
  size_mb=$(( $(stat -f %z "$f") / 1048576 ))
  if (( size_mb >= LOG_ROTATE_MB )); then
    tail -c 20000000 "$f" >"$f.1"
    : >"$f"
    say "rotated $(basename "$f") at ${size_mb}MB"
  fi
done
