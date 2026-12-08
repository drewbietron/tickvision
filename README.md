# Tick Vision

**Describe a futures strategy in plain words. Test it on years of history.
Let what survives trade automatically on your Topstep account.**

<a href="https://www.topstep.com"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/topstep-logo.png">
  <img src="site/topstep-logo-dark.png" alt="Works with Topstep" height="36">
</picture></a>

**Works with Topstep.** Tick Vision connects to your own Topstep account
through Topstep's API (the ProjectX Gateway), knows the rules of the Trading
Combine, Express Funded and Practice accounts, and sends orders only for
strategies that have cleared its tests. Tick Vision is independent and is not
affiliated with or endorsed by Topstep.

[tickvision.com](https://tickvision.com) · [Disclaimer](DISCLAIMER.md) · [Setup](docs/SETUP.md) · [FAQ](docs/FAQ.md)

An open-source, self-hosted toolkit for testing your own futures strategy
ideas against years of price history, following them forward on live prices
with simulated fills, and, only if you choose, running them automatically on
your own broker or prop firm account through its API.

> [!IMPORTANT]
> **Not financial advice. Use at your own risk.** Tick Vision is software you
> run yourself. It recommends nothing, sends no signals and promises no
> results. Backtests and simulated results are hypothetical and do not
> predict real ones. Futures trading can lose more than you expect. The
> authors never see your keys, accounts or orders, and are not affiliated
> with any broker, prop firm or data provider. Read the full
> [DISCLAIMER](DISCLAIMER.md) before you use it.

## What it is, and what it is not

| It is | It is not |
|---|---|
| A backtester, a forward tester and an order router you run on your own computer | A signal service, a fund, an advisor or a hosted platform |
| A way to state a strategy as rules and see how those rules would have behaved | A source of strategies. It ships none turned on |
| Strict about overfitting: held-back data, a bar that rises with every experiment, a test on scrambled prices | Evidence that any strategy makes money. Nothing here is |
| Simulated fills by default. Real orders only when you set `TRADING_MODE=live` | A way to pass a prop firm evaluation. Most traders do not pass, and software does not change that |
| Your keys in a local `.env` file, your data on your disk | Connected to its authors in any way. There is no server, telemetry or account |

## How it works

```
  your strategy rules        written by you, or drafted by an AI model you
          |                  choose from your own description, then checked by you
          v
  BACKTEST              on stored history, with pessimistic fills, part of
          |             the history held back, and a bar for luck that rises
          v             with every experiment
  FORWARD TEST          on live prices with simulated fills. Every setup is
          |             followed to its outcome, taken or not
          v
  REVIEW                an AI model you choose checks each setup against
          |             your rules and writes why. It may skip or shrink, never enlarge
          v
  RISK LIMITS           ordinary code, your limits, no AI. Nothing overrides them
          |
          v
  ORDERS                simulated fills (default), or your broker account if
                        you set TRADING_MODE=live
```

On an evaluation or funded account a strategy's setups become orders only
after its forward record clears a fixed statistical bar. Every backtest and
lab result, in the dashboard and the command line, is shown next to the
CFTC Rule 4.41 hypothetical-performance statement quoted in the
[DISCLAIMER](DISCLAIMER.md#backtests-and-other-hypothetical-results). More
in [ARCHITECTURE](docs/ARCHITECTURE.md).

## Quick start

On a Mac or Linux, or Windows through WSL, one line installs Bun (if needed) and Tick Vision into
`~/tickvision`. It asks for no keys and starts nothing
([read the script](site/install.sh)):

```bash
curl -fsSL https://tickvision.com/install.sh | bash
```

Look around first, with made-up prices, no keys and no cost:

```bash
cd ~/tickvision && bun run demo            # dashboard at http://127.0.0.1:4317
```

Or by hand:

```bash
curl -fsSL https://bun.sh/install | bash   # installs Bun
git clone https://github.com/drewbietron/tickvision && cd tickvision
bun install
```

To use it on real prices:

```bash
bun run setup
```

`setup` asks, one step at a time, for your broker API key and which of
your accounts it may touch, your AI model key, and your choices: which
markets to watch, whether to load the example strategies or let the lab
ask a model for ideas (both off unless you say yes), and whether to send
real orders (you type `live`) or keep simulated fills (the default). Then it
checks everything and starts the engine in the background. The plain-language
walkthrough is [SETUP](docs/SETUP.md).

If you use Claude Code, open it in this folder and say "set this up for me".
[CLAUDE.md](CLAUDE.md) tells it how, and what it must never do.

## Requirements

- **Your own computer**: a Mac, Linux, or Windows through WSL. Never a
  server or VPS, which Topstep prohibits. On a Mac `setup` installs it as a
  background service that starts at login; elsewhere run `bun run start` in a
  terminal you leave open.
- **[Bun](https://bun.sh)**, the JavaScript runtime it is written for.
- **Broker API access.** Today it supports one API, the ProjectX Gateway
  API, and its account rules are written for Topstep's programs (Trading
  Combine, Express Funded Account, Practice). You need your own account and
  API subscription.
- **An [OpenRouter](https://openrouter.ai) key** of your own, with a
  spending limit you choose, for the AI review and for drafting rules from
  your descriptions. See [COSTS](docs/COSTS.md).
- **Optional: price history** from [Databento](https://databento.com),
  bought with your own account and stored only on your disk. Nothing is
  bundled.

## Rules you are responsible for

The software checks some of these. You are responsible for all of them.

- **Run it on your own computer.** Firms such as Topstep prohibit trading
  from a VPS, VPN or remote server, with forfeiture of profits as the
  stated penalty. Do not host it.
- **Keep your API key to yourself.** Do not share it or commit it. `.env`
  is ignored by git.
- **Do not coordinate.** Many firms prohibit trading the same strategy in
  concert with other people. Your strategies and settings are yours to
  choose; do not run copies of someone else's setup across people.
- **List only the accounts it may touch.** It never trades an account that
  is not in `TOPSTEP_ALLOWED_ACCOUNTS`, and it refuses Live Funded accounts.
- **Read your firm's current rules.** A summary, with links, is in
  [COMPLIANCE](docs/COMPLIANCE.md). Firms change them without notice.

## Documentation

| | |
|---|---|
| [SETUP](docs/SETUP.md) | Install, connect, reconnect. Plain language |
| [OPERATIONS](docs/OPERATIONS.md) | Every command and setting, the dashboard, troubleshooting |
| [ARCHITECTURE](docs/ARCHITECTURE.md) | How strategies are tested, how the review and risk limits work |
| [COMPLIANCE](docs/COMPLIANCE.md) | Firm rules you must follow, and what the software checks |
| [COSTS](docs/COSTS.md) | What the AI calls cost, and how to cap them |
| [FAQ](docs/FAQ.md) | Short answers to the usual questions |
| [PROJECTX_CLIENT](docs/PROJECTX_CLIENT.md) | The TypeScript API client, usable on its own |
| [DISCLAIMER](DISCLAIMER.md) | Read it |
| [site/](site/) | The tickvision.com website: static files, no build step |

## Common commands

| Command | What it does |
|---|---|
| `bun run setup` | First-time setup, step by step |
| `bun run doctor` | Checks keys, connections and rules, and says what is wrong |
| `bun run connect --clipboard` | Puts in a new broker API key you just copied |
| `bun run demo` | Made-up prices, placeholder AI, no cost |
| `bun run backtest` | Backtests strategies over stored history |
| `bun run service:status` | Whether the engine is running |
| `bun run test` | Runs the tests. None touch the network |

The full list is in [OPERATIONS](docs/OPERATIONS.md#commands).

## Make it your own

Fork it and change whatever you like: the rules, the checks, the brokers,
the look. It is MIT licensed, so your fork is yours to run and share.

This repository is maintained by one person and is not run as a community
project. Bug reports are welcome as issues; pull requests may sit unreviewed,
so a fork is the faster way to get what you want. If you share a fork, keep
it a tool: no strategies presented as profitable, no performance claims, no
hosted or remote-execution features. `bun run test` and
`bunx tsc --noEmit -p .` should pass before you trust a change.

## License and trademarks

[MIT](LICENSE). Provided as is, without warranty.

Topstep, TopstepX, ProjectX, Databento, OpenRouter, CME and the names of AI
models are trademarks of their owners, named only to say what this software
connects to. Tick Vision is independent and is not affiliated with, endorsed
by or sponsored by any of them.
