#!/usr/bin/env bash
#
# Runs the engine as a macOS background service that starts at login, restarts
# if it crashes, and keeps the Mac awake while it runs. A second agent,
# scripts/watchdog.sh, restarts it if it is alive but stops answering.
#
#   bash scripts/service.sh install | uninstall | status | logs | restart
#
# The service runs on this computer on purpose. Topstep requires that all
# trading originate from your own device and prohibits VPS, VPN and remote
# servers, so this must not be moved to a cloud host.

set -euo pipefail

LABEL="com.marketai.engine"
WATCHDOG="com.marketai.watchdog"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
WPLIST="$HOME/Library/LaunchAgents/$WATCHDOG.plist"
LOG_DIR="$ROOT/logs"
DOMAIN="gui/$(id -u)"

die() {
  echo "error: $*" >&2
  exit 1
}

[[ "$(uname)" == "Darwin" ]] || die "the background service is macOS-only for now. On Linux or WSL, run: bun run start (in tmux or screen to keep it going)"

find_bun() {
  command -v bun 2>/dev/null || {
    [[ -x "$HOME/.bun/bin/bun" ]] && echo "$HOME/.bun/bin/bun"
  } || die "bun was not found; install it from https://bun.sh"
}

# Replace an agent. bootout returns before the old instance is gone, and a
# bootstrap in that window fails with "Input/output error", so wait for it
# to leave and try more than once.
replace_agent() {
  local label="$1" plist="$2" tries
  launchctl bootout "$DOMAIN/$label" 2>/dev/null || true
  for tries in $(seq 1 20); do
    launchctl print "$DOMAIN/$label" >/dev/null 2>&1 || break
    sleep 0.5
  done
  for tries in 1 2 3 4 5; do
    launchctl bootstrap "$DOMAIN" "$plist" 2>/dev/null && return 0
    sleep 2
  done
  launchctl bootstrap "$DOMAIN" "$plist" # once more, showing the error
}

install() {
  local bun
  bun="$(find_bun)"
  [[ -f "$ROOT/.env" ]] || die "no .env file in $ROOT; copy .env.example to .env and fill it in"
  # scripts/move.sh export leaves this when the engine moves to another Mac.
  # Two engines on one account would each spend its whole risk budget.
  if [[ -f "$ROOT/data/MOVED" ]]; then
    die "this copy has moved to another computer ($(cat "$ROOT/data/MOVED")). Delete data/MOVED only if the other copy is stopped for good."
  fi

  # The service does not inherit your shell's environment, so every setting
  # it needs has to be in .env.
  if ! grep -q '^OPENROUTER_API_KEY=.\+' "$ROOT/.env"; then
    echo "warning: OPENROUTER_API_KEY is not set in .env."
    echo "         A key exported in your shell is not visible to the service."
    echo "         Without it the engine will run but will not open trades."
  fi

  mkdir -p "$LOG_DIR" "$(dirname "$PLIST")"

  cat >"$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/caffeinate</string>
    <string>-is</string>
    <string>$bun</string>
    <string>run</string>
    <string>src/cli.ts</string>
    <string>start</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$ROOT</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>60</integer>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>$LOG_DIR/engine.log</string>
  <key>StandardErrorPath</key>
  <string>$LOG_DIR/engine.err.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$(dirname "$bun"):/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
</dict>
</plist>
PLIST

  replace_agent "$LABEL" "$PLIST"
  launchctl kickstart -k "$DOMAIN/$LABEL" >/dev/null

  # The watchdog restarts an engine that is alive but no longer answering,
  # which launchd's KeepAlive cannot see. See scripts/watchdog.sh.
  cat >"$WPLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$WATCHDOG</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$ROOT/scripts/watchdog.sh</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$ROOT</string>
  <key>StartInterval</key>
  <integer>300</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardErrorPath</key>
  <string>$LOG_DIR/watchdog.err.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
</dict>
</plist>
PLIST
  replace_agent "$WATCHDOG" "$WPLIST"

  local port
  port="$(grep -E '^DASHBOARD_PORT=' "$ROOT/.env" | cut -d= -f2 | tr -d '"' || true)"
  echo "Installed and started."
  echo "  Dashboard: http://127.0.0.1:${port:-4317}"
  echo "  Logs:      bash scripts/service.sh logs"
  echo "  Stop:      bash scripts/service.sh uninstall"
  echo
  echo "The Mac stays awake while the service runs, as long as it is plugged in."
  echo "Closing a laptop's lid still puts it to sleep unless an external display is attached."
}

uninstall() {
  launchctl bootout "$DOMAIN/$WATCHDOG" 2>/dev/null || true
  rm -f "$WPLIST"
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "Stopped and removed. Any open position keeps its stop and target at the broker."
}

status() {
  if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
    launchctl print "$DOMAIN/$LABEL" | grep -E '^\s*(state|pid|last exit code|runs) =' || true
  else
    echo "not installed"
  fi
  if launchctl print "$DOMAIN/$WATCHDOG" >/dev/null 2>&1; then
    echo "watchdog: installed, checks every 5 minutes"
    [[ -f "$LOG_DIR/watchdog.log" ]] && tail -n 3 "$LOG_DIR/watchdog.log" | sed 's/^/  /'
  else
    echo "watchdog: not installed (run: bun run service:install)"
  fi
}

logs() {
  mkdir -p "$LOG_DIR"
  touch "$LOG_DIR/engine.log" "$LOG_DIR/engine.err.log"
  tail -n 100 -f "$LOG_DIR/engine.log" "$LOG_DIR/engine.err.log"
}

case "${1:-}" in
  install) install ;;
  uninstall) uninstall ;;
  restart) launchctl kickstart -k "$DOMAIN/$LABEL" && echo "restarted" ;;
  status) status ;;
  logs) logs ;;
  *)
    echo "usage: bash scripts/service.sh install | uninstall | restart | status | logs"
    exit 1
    ;;
esac
