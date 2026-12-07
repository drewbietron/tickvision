#!/usr/bin/env bash
#
# Moves the engine to another Mac with everything it has learned.
#
#   On this Mac:      bash scripts/move.sh export [--out FILE] [--force]
#   On the new Mac:   clone the repo, install Bun, then
#                     bash scripts/move.sh import FILE [--force] [--no-start]
#
# The code is in git; what makes it this system is not. .env holds the
# Topstep and OpenRouter keys and the account whitelist. data/market-ai.db
# holds the strategies the lab has bred, what it believes about them, model
# grades, lessons, every opportunity and trade, and the day-by-day results
# the Topstep rules are tracked from (best day, winning days, payouts).
#
# export stops the engine here, removes its background service and marks
# this copy as moved, so it will not trade again if it is ever started: two
# copies on one account would each spend the account's whole risk budget.
# It refuses while a position is open, since nothing would manage it during
# the move and positions must be flat by the hard close.
#
# The bundle holds your keys. Keep it private and delete it once the new
# Mac is running.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA="$ROOT/data"
DB="$DATA/market-ai.db"
LABEL="com.marketai.engine"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

die() {
  echo "error: $*" >&2
  exit 1
}
say() { echo "  $*"; }

[[ "$(uname)" == "Darwin" ]] || die "this script is for macOS"

# The dashboard port an env file sets, this copy's by default.
port() {
  local p
  p="$(grep -E '^DASHBOARD_PORT=' "${1:-$ROOT/.env}" 2>/dev/null | cut -d= -f2 | tr -d '"' || true)"
  echo "${p:-4317}"
}

# Anything answering on the dashboard port is an engine.
answering() {
  local code
  code="$(curl -s -o /dev/null --max-time 3 -w '%{http_code}' "http://127.0.0.1:$(port "${1:-}")/api/health" || true)"
  [[ -n "$code" && "$code" != "000" ]]
}

# The background service belongs to this folder, not another copy.
service_here() {
  [[ -f "$PLIST" ]] || return 1
  local wd
  wd="$(/usr/libexec/PlistBuddy -c "Print :WorkingDirectory" "$PLIST" 2>/dev/null || true)"
  [[ "$wd" == "$ROOT" ]]
}

find_bun() {
  command -v bun 2>/dev/null || { [[ -x "$HOME/.bun/bin/bun" ]] && echo "$HOME/.bun/bin/bun"; } || true
}

# ------------------------------------------------------------------ export

export_bundle() {
  local out="" force=false
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --out) out="${2:-}"; shift 2 ;;
      --force) force=true; shift ;;
      *) die "unknown option $1" ;;
    esac
  done
  [[ -f "$ROOT/.env" ]] || die "no .env here, so nothing to move"
  [[ -f "$DB" ]] || die "no database at data/market-ai.db"
  [[ ! -f "$DATA/MOVED" ]] || die "this copy has already moved: $(cat "$DATA/MOVED")"
  command -v sqlite3 >/dev/null || die "sqlite3 was not found"
  local bun
  bun="$(find_bun)"
  [[ -n "$bun" ]] || die "bun was not found"
  out="${out:-$HOME/Desktop/market-ai-move-$(date '+%Y%m%d-%H%M').tgz}"

  echo "Exporting market-ai from $ROOT"

  # 1. Nothing open that the move would leave unmanaged.
  if answering; then
    local counts
    counts="$(curl -s --max-time 5 "http://127.0.0.1:$(port)/api/state" |
      "$bun" -e 'const s = JSON.parse(await Bun.stdin.text()); console.log(`${s.positions.length} ${s.approvals.length}`)' 2>/dev/null || echo "? ?")"
    local positions="${counts% *}" approvals="${counts#* }"
    if [[ "$positions" == "?" ]]; then
      $force || die "could not read the engine's positions. Check the console, then use --force if it is flat"
    elif [[ "$positions" != "0" ]] && ! $force; then
      die "$positions position(s) open. Move when flat: nothing manages a position during the move, and positions must be flat by the hard close. --force moves anyway"
    fi
    [[ "$approvals" == "0" || "$approvals" == "?" ]] || say "$approvals trade(s) waiting for approval will lapse."
  fi

  # 2. Stop it here for good.
  if service_here; then
    say "Stopping the engine and removing its background service"
    bash "$ROOT/scripts/service.sh" uninstall >/dev/null
  elif [[ -f "$PLIST" ]]; then
    say "The background service runs another copy ($(/usr/libexec/PlistBuddy -c "Print :WorkingDirectory" "$PLIST" 2>/dev/null)); leaving it alone"
  fi
  local i
  for i in $(seq 1 30); do
    answering || break
    sleep 1
  done
  if answering; then
    die "an engine still answers on port $(port). Stop it (Ctrl-C where bun run start runs) and export again"
  fi
  trap 'echo "The export did not finish. The engine is stopped; bun run service:install starts it again here." >&2' ERR

  # 3. A consistent copy of the database, and the keys.
  local tmp
  tmp="$(mktemp -d)"
  mkdir "$tmp/market-ai-move"
  say "Copying the database"
  sqlite3 "$DB" ".backup '$tmp/market-ai-move/market-ai.db'"
  # One self-contained file; the engine turns its journal back on when it opens it.
  sqlite3 "$tmp/market-ai-move/market-ai.db" "PRAGMA journal_mode=DELETE" >/dev/null
  [[ "$(sqlite3 "$tmp/market-ai-move/market-ai.db" 'PRAGMA integrity_check')" == "ok" ]] || die "the copied database failed its integrity check"
  cp "$ROOT/.env" "$tmp/market-ai-move/env"
  [[ -d "$DATA/order-tests" ]] && cp -R "$DATA/order-tests" "$tmp/market-ai-move/order-tests"
  {
    echo "Exported: $(date '+%Y-%m-%d %H:%M:%S %Z')"
    echo "From: $(scutil --get ComputerName 2>/dev/null || hostname) $ROOT"
    echo "Commit: $(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo unknown) on $(git -C "$ROOT" branch --show-current 2>/dev/null || echo unknown)"
    sqlite3 "$tmp/market-ai-move/market-ai.db" \
      "SELECT 'Trades: ' || (SELECT COUNT(*) FROM trades) || ', opportunities: ' || (SELECT COUNT(*) FROM candidates) || ', strategies: ' || (SELECT COUNT(*) FROM strategies) || ', experiments: ' || (SELECT COUNT(*) FROM experiments) || ', bars: ' || (SELECT COUNT(*) FROM bars);"
  } >"$tmp/market-ai-move/MANIFEST.txt"
  rm -f "$tmp/market-ai-move/market-ai.db-"*
  mkdir -p "$(dirname "$out")"
  (umask 077 && tar -czf "$out" -C "$tmp" market-ai-move)
  rm -rf "$tmp"

  # 4. This copy will not trade again unless the marker is removed.
  echo "Moved to another computer on $(date '+%Y-%m-%d %H:%M %Z') with scripts/move.sh export ($(basename "$out"))." >"$DATA/MOVED"
  trap - ERR

  echo
  echo "Done. Bundle: $out ($(du -h "$out" | cut -f1 | tr -d ' '))"
  sed 's/^/  /' <(tar -xOzf "$out" market-ai-move/MANIFEST.txt)
  echo
  echo "It holds your Topstep and OpenRouter keys: move it privately (AirDrop or a USB drive) and"
  echo "delete it once the new Mac runs. On the new Mac:"
  echo "  git clone $(git -C "$ROOT" remote get-url origin 2>/dev/null || echo "<this repo's url>") market-ai && cd market-ai"
  echo "  bash scripts/move.sh import /path/to/$(basename "$out")"
  echo
  echo "This copy is marked as moved and will refuse to trade (data/MOVED)."
}

# ------------------------------------------------------------------ import

import_bundle() {
  local bundle="" force=false start=true
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --force) force=true; shift ;;
      --no-start) start=false; shift ;;
      -*) die "unknown option $1" ;;
      *) bundle="$1"; shift ;;
    esac
  done
  [[ -n "$bundle" ]] || die "say which bundle: bash scripts/move.sh import FILE"
  [[ -f "$bundle" ]] || die "no such file: $bundle"
  local bun
  bun="$(find_bun)"
  [[ -n "$bun" ]] || die "install Bun first: curl -fsSL https://bun.sh/install | bash"
  command -v sqlite3 >/dev/null || die "sqlite3 was not found"
  if service_here; then
    die "the background service already runs this folder. Stop it first: bun run service:uninstall"
  fi
  if ! $force; then
    [[ ! -f "$DB" ]] || die "a database is already here. --force replaces it (the old one is kept beside it)"
    [[ ! -f "$ROOT/.env" ]] || die "a .env is already here. --force replaces it (the old one is kept beside it)"
  fi

  local tmp
  tmp="$(mktemp -d)"
  tar -xzf "$bundle" -C "$tmp"
  local src="$tmp/market-ai-move"
  [[ -f "$src/market-ai.db" && -f "$src/env" ]] || die "that is not a market-ai move bundle"
  [[ "$(sqlite3 "$src/market-ai.db" 'PRAGMA integrity_check')" == "ok" ]] || die "the bundled database failed its integrity check"
  rm -f "$src/market-ai.db-"*
  if answering "$src/env"; then
    die "an engine is already running on this Mac (port $(port "$src/env") answers). Stop it before importing"
  fi
  echo "Importing into $ROOT"
  sed 's/^/  /' "$src/MANIFEST.txt"

  mkdir -p "$DATA"
  local stamp
  stamp="$(date '+%Y%m%d-%H%M%S')"
  if [[ -f "$DB" ]]; then
    mv "$DB" "$DB.before-import-$stamp"
    say "Kept the old database as data/$(basename "$DB").before-import-$stamp"
  fi
  # A leftover journal belongs to the old database and would corrupt the new one.
  rm -f "$DB-wal" "$DB-shm"
  mv "$src/market-ai.db" "$DB"
  if [[ -f "$ROOT/.env" ]]; then
    mv "$ROOT/.env" "$ROOT/.env.before-import-$stamp"
    say "Kept the old .env as .env.before-import-$stamp"
  fi
  (umask 077 && cp "$src/env" "$ROOT/.env")
  [[ -d "$src/order-tests" ]] && mkdir -p "$DATA/order-tests" && cp -R "$src/order-tests/." "$DATA/order-tests/"
  # This copy becomes the one that trades.
  rm -f "$DATA/MOVED"
  rm -rf "$tmp"

  say "Installing dependencies"
  (cd "$ROOT" && "$bun" install --frozen-lockfile >/dev/null)

  echo
  echo "Checking credentials, connectivity and compliance"
  if ! (cd "$ROOT" && "$bun" run src/cli.ts doctor); then
    echo "Fix what doctor reports, then: bun run service:install"
    exit 1
  fi
  if $start; then
    bash "$ROOT/scripts/service.sh" install
  else
    echo "Imported. Start it with: bun run service:install"
  fi
  echo
  echo "Delete the bundle now that it is imported: it holds your keys."
}

case "${1:-}" in
  export) shift; export_bundle "$@" ;;
  import) shift; import_bundle "$@" ;;
  *)
    echo "usage: bash scripts/move.sh export [--out FILE] [--force]"
    echo "       bash scripts/move.sh import FILE [--force] [--no-start]"
    exit 1
    ;;
esac
