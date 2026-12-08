#!/usr/bin/env bash
# Tick Vision installer.
#
#   curl -fsSL https://tickvision.com/install.sh | bash
#
# What it does, and nothing else:
#   1. Checks for git (on a Mac, Apple's command line tools).
#   2. Installs Bun from bun.sh if you don't have it.
#   3. Downloads Tick Vision from GitHub into ~/tickvision (or updates it).
#   4. Installs its packages.
# It asks for no keys, changes no settings and starts nothing.
# Read the source: https://github.com/drewbietron/tickvision
set -euo pipefail

DIR="${TICKVISION_DIR:-$HOME/tickvision}"
REPO="https://github.com/drewbietron/tickvision"
SHOW="${DIR/#$HOME/~}"

say() { printf '\033[1m%s\033[0m\n' "$*"; }
fail() { printf '\033[31m%s\033[0m\n' "$*" >&2; exit 1; }

case "$(uname -s)" in
  Darwin)
    if ! xcode-select -p >/dev/null 2>&1; then
      xcode-select --install >/dev/null 2>&1 || true
      fail "Apple's command line tools are needed for git. A window to install them should have opened; when it finishes, run this again."
    fi
    ;;
  Linux)
    command -v git >/dev/null 2>&1 || fail "git is needed. Install it (for example: sudo apt install git unzip) and run this again."
    command -v unzip >/dev/null 2>&1 || command -v bun >/dev/null 2>&1 || fail "unzip is needed to install Bun. Install it (for example: sudo apt install unzip) and run this again."
    ;;
  *)
    fail "On Windows, run this inside WSL (Ubuntu): https://learn.microsoft.com/windows/wsl/install"
    ;;
esac

fresh_bun=0
if ! command -v bun >/dev/null 2>&1 && [ ! -x "$HOME/.bun/bin/bun" ]; then
  say "Installing Bun (bun.sh)…"
  curl -fsSL https://bun.sh/install | bash
  fresh_bun=1
fi
export PATH="$HOME/.bun/bin:$PATH"

if [ -d "${DIR}/.git" ]; then
  say "Updating Tick Vision in ${DIR}…"
  git -C "${DIR}" pull --ff-only
elif [ -e "${DIR}" ]; then
  fail "${DIR} already exists and isn't a Tick Vision download. Move it, or set TICKVISION_DIR to another folder."
else
  say "Downloading Tick Vision into ${DIR}…"
  git clone --depth 1 "${REPO}" "${DIR}"
fi

say "Installing packages…"
(cd "${DIR}" && bun install)

echo
say "Tick Vision is installed in ${SHOW}."
if [ "$fresh_bun" = 1 ]; then echo "Bun was just installed: open a new terminal window first so it's found."; fi
echo
echo "  Try it with made-up prices, free:   cd ${SHOW} && bun run demo"
echo "  Connect Topstep and go:             cd ${SHOW} && bun run setup"
echo
echo "Software, not advice. Read DISCLAIMER.md before trading with it."
