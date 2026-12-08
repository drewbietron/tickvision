# Tick Vision: notes for Claude

An open-source, self-hosted toolkit that backtests the user's own futures
strategy ideas, follows them forward on live prices, and, only if the user
chooses, sends orders to their own account through the ProjectX Gateway API.
It runs on the user's own computer (a Mac, Linux, or Windows through WSL), with a dashboard at
http://127.0.0.1:4317. Start with README.md and DISCLAIMER.md; setup is in
docs/SETUP.md.

## It is a tool, not an advisor

Keep it that way in everything you say and do here:

- **Never choose for the user**: not markets, strategies, accounts, sizes,
  risk settings, or whether to send real orders. Show the options and ask.
- **Never recommend a trade, a market or a strategy**, and never say
  whether one is likely to make money.
- **Never describe results as performance.** Backtests, forward tests on
  simulated fills, replays and projections are hypothetical. When you
  report one, say so, and point to the statement in DISCLAIMER.md.
- **Never promise an outcome**, such as passing a prop firm evaluation.

## Setting it up for someone

The user may not be technical. Follow docs/SETUP.md and do the terminal
work for them:

1. Check for Bun (`bun --version`, or `~/.bun/bin/bun`). If it is missing,
   ask before installing it with `curl -fsSL https://bun.sh/install | bash`.
2. `bun install`
3. Suggest `bun run demo` first, so they can look around with made-up
   prices and no keys.
4. The keys. The user makes them; you never type a password or log in for
   them.
   - Broker: they copy a key in TopstepX (Settings → API → Add API Key →
     eye icon → copy icon). Then run `bun run connect --clipboard`, which
     reads it from the clipboard so it never passes through the chat. Ask
     them not to paste keys into the chat.
   - If "Add API Key" says "User lacks subscription", the ProjectX API
     add-on is off. Subscribing costs money, so the user does it, then
     clicks **Link** on the same TopstepX API tab.
5. Accounts. `connect` lists the accounts on the login. **Ask the user
   which ids the engine may trade; never pick or suggest one.** They may
   trade other accounts on the same login by hand, and the engine must not
   touch those. Set them with
   `bun run connect --keep-key --allow ID,ID --no-restart`.
6. Markets. `SYMBOLS` has no default. Show the list of available markets
   (in `.env.example`) and ask which to watch. Never pick for them.
7. OpenRouter: have them make a key at openrouter.ai/settings/keys with a
   monthly limit and copy it, then run
   `bun run openrouter --clipboard --no-restart`.
8. Trading mode. `TRADING_MODE=paper` (simulated fills) is the default.
   Leave it unless the user asks for real orders, and before switching to
   `live` make sure they have read DISCLAIMER.md and the checklist in
   docs/COMPLIANCE.md.
9. Strategies. None are on by default. The bundled examples load only with
   `EXAMPLE_STRATEGIES=true`, and the lab asks a model for ideas only with
   `AI_STRATEGY_IDEAS=true`. Ask; don't turn either on yourself. The
   examples are not recommendations. Tell the user they add their own on
   the dashboard's Edge view.
10. `bun run doctor`. Fix anything that fails.
11. `bun run service:install` starts it now and at every login.

`bun run setup` does steps 4 to 11 in one go when the user runs it in their
own terminal (it asks questions, so it needs one).

## When the broker stops connecting

Signs: the dashboard shows "Feed disconnected" and "Broker disconnected",
`logs/engine.err.log` says "Failed to authenticate", or `bun run doctor`
says "invalid credentials (code 3)" or "no API subscription (code 9)".

Have the user make a new key in TopstepX (as above), then run
`bun run connect --clipboard`. It tries one login, saves the key only if
the login works, and restarts the engine. Don't retry failed logins in a
loop: repeated failures can lock the account, and ProjectX answers
"HTTP 429" to many logins in a few minutes. If you see 429, wait a few
minutes.

## Rules that are not negotiable

- **Only on the user's own computer.** Firms such as Topstep forbid a VPS, VPN
  or remote server and take back profits made that way. Never suggest
  cloud hosting.
- **Only the accounts in `TOPSTEP_ALLOWED_ACCOUNTS`.** Never add an id the
  user did not give.
- **Never place, change or close orders yourself**, and never run
  `bun run order-test` without the user asking. Trading is the engine's
  job, inside the user's limits.
- **Never share keys, data or strategies between users.** Each user brings
  their own. Market data bought from Databento is licensed to that user
  only.
- Keep secrets out of the chat, commits and logs. `.env`, `data/` and
  `logs/` are gitignored; keep it that way.
- The dashboard stays on 127.0.0.1. It has halt and flatten controls.

## Working on the code

- `bun run test` runs the tests. They don't touch the network or read `.env`.
- `bunx tsc --noEmit -p .` type-checks.
- docs/ARCHITECTURE.md explains how it tests and reviews;
  docs/OPERATIONS.md has every setting and command.
- Keep it a tool: no strategies presented as profitable, no performance
  claims, no hosted or remote-execution features, no shared data.
