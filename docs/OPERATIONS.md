# Running it

## Setup

```bash
bun install
bun run setup            # asks for everything below, checks it, and starts the service
```

Step by step, in plain language: [SETUP.md](SETUP.md). By hand: copy
`.env.example` to `.env`, fill it in, and run `bun run doctor`.

You need two credentials, and four decisions of your own.

**Broker API key.** For a Topstep account: in TopstepX, open Settings, then
API, and create a key. The ProjectX API add-on must be active (a paid
subscription; check the current price). `bun run connect --clipboard` puts
it in `.env`.

**OpenRouter.** Create a key at openrouter.ai/settings/keys. Make it a
separate key for this software with its own monthly limit. One key serves
both Jev and the LLM. `bun run openrouter --clipboard` puts it in `.env`.

The decisions, which `bun run setup` asks for and nothing makes for you:

| | Setting | Default |
|---|---|---|
| Which accounts it may touch | `TOPSTEP_ALLOWED_ACCOUNTS` | none, so nothing is traded |
| Which markets it watches | `SYMBOLS` | none; you choose from the list in `.env.example` |
| Simulated fills or real orders | `TRADING_MODE` | `paper`: simulated fills on real prices |
| Whether to load the bundled example strategies | `EXAMPLE_STRATEGIES` | `false` |
| Whether the lab asks a model for new strategy ideas | `AI_STRATEGY_IDEAS` | `false` |

## Commands

| Command | What it does |
|---|---|
| `bun run setup` | First-time setup, step by step: keys, accounts, checks, background service |
| `bun run connect --clipboard` | Puts in a new Topstep key you just copied, and restarts the engine |
| `bun run connect --keep-key` | Shows the accounts and asks which ones the engine may trade |
| `bun run openrouter --clipboard` | Puts in a new OpenRouter key you just copied |
| `bun run doctor` | Checks credentials, connectivity and compliance. Run this first |
| `bun run start` | Runs the engine and dashboard in the foreground |
| `bun run demo` | Runs on synthetic prices with placeholder AI. Costs nothing |
| `bun run backtest` | Backtests strategies over stored history |
| `bun run report` | Writes an audit report of trades and their reasons |
| `bun run accounts` | Lists the accounts on the login, and where the one in use stands |
| `bun run models` | Shows how each model has measured up |
| `bun run ai-backtest` | Grades the classifier and the models on price history |
| `bun run order-test --account ID` | Sends one contract through the live broker code on a Practice account, and checks every step |
| `bun run import-history` | Buys years of price history from Databento, once, and stores it. See "Years of history" |
| `bun run service:install` | Installs the background service |
| `bun run service:status` | Shows whether the service is running |
| `bun run service:logs` | Follows the service's logs |
| `bun run service:uninstall` | Stops and removes the service |
| `bun run move:export` | Packs this copy up to move to another Mac, and stops it here for good. See "Moving to another Mac" |
| `bun run move:import FILE` | Sets up a fresh clone from that bundle and starts it |
| `bun run test` | Runs the tests. None touch the network, and `.env` is not read, so they run the same on any Mac |
| `bun run test:integration` | Tests against the live Topstep API |

The dashboard is at http://127.0.0.1:4317, in two parts:

- **The console**, at `/`, is one screen for reading the system: the day's
  profit and loss against its limits, positions, markets, releases and
  activity around the edges, and in the middle a view per subject (market
  profile, edge, price, decisions, trades, strategies, models, lab, AI
  cost, news). Keys 1 to 9 and 0 switch views. It changes nothing about
  trading; it sends only questions (see "Asking the console") and your own
  strategy ideas for the lab to test (see "How close is it to an edge?").
- **The controls**, at `/classic`, are the account box, account settings,
  payouts, approvals, pause and the kill switch. **Controls** at the top
  right of the console opens them.

The service keeps both up whenever the engine runs, so a browser left open
on the console follows it around the clock.

### Market profile

The console's Profile view draws TPO profiles from the stored five-minute
bars (about two months are kept), with the minute bars since the last one
filling in the session still trading. Choose the market, the session
(regular hours, the whole Globex day, the overnight, or any window of the
day), how many sessions or which dates, the letter period, and whether to
show each session on its own or merged into a composite. Row height fits the
screen unless set with − and +.

Each profile marks the point of control (gold), the 70% value area (cyan),
the volume point of control (magenta), the initial balance (the bar at its
left), the open and close, single prints and naked points of control that
no later trade has reached. The readout lists the numbers for the session
under the pointer; click a session to hold it there. The same readings are
at `/api/profile`, for example
`/api/profile?symbol=NQ&session=rth&days=5` or
`/api/profile?symbol=GC&session=custom&start=07:00&end=12:00&from=2026-09-01&to=2026-09-29&mode=composite`.

### How close is it to an edge?

The **Edge** view (key 2) answers that in one paragraph at the top, written
by the engine from the lab's own criteria and graded outcomes, never by
judgment. "Edge" here means only that a strategy has passed the
statistical tests below on hypothetical results; it is not a prediction
that it will make money. Every backtest and simulated figure on this view
is shown with the hypothetical-performance statement in the
[DISCLAIMER](../DISCLAIMER.md#backtests-and-other-hypothetical-results).

| Verdict | Means |
|---|---|
| No edge yet | Nothing has shown one on live data |
| A lead on live data | A strategy is beating the promotion average over ten or more forward outcomes |
| Getting close | A strategy meets two of the three conditions for promotion |
| Promoted, not cleared for real money | A strategy passed promotion on recent live results, but not the bar for real orders (below) |
| Cleared for real money | A strategy passed the bar for real orders. The dashboard's label; it is a test result, not a promise |

### The bar for real orders

Promotion from shadow testing reads recent live results only, so a few good
days can carry a strategy that years of history say loses. In live mode on a
Trading Combine or Express Funded account, a strategy's setups go to the
broker only when it also clears this bar (`src/learning/production.ts`), and
everything else is tracked without trading.

A Practice account holds no money, so in live mode it takes every setup
paper would, cleared or not, as real orders through Topstep. That tries the
order path (brackets, fills, stops moved, closes) on every trade instead of
on simulated fills.

The bar:

- **Its full history passes the lab's test**, the same one every new
  strategy faces: profitable in the years it was fitted on and in the years
  held back, in most stretches of time including the latest, and past the
  luck test, whose bar rises with every experiment run. The test is
  refreshed daily; one more than three days old is not trusted.
- **Its live results agree, counted by trading day.** At least 10 days and
  20 results, each day's average counting once, averaging +0.05R a day or
  better with a t-statistic of at least 1. Thirty setups on one afternoon
  are one afternoon.

The console's **Real $** chip counts the strategies that clear it; hover it
to see why each promoted strategy does not. The Strategies view shows the
same per strategy in its **Real orders** column.

A backtest that nearly passed is shown but never raises the verdict: in a
search of thousands of ideas, a few look good by chance, which is what the
luck test is for.

Below it:

- **What it is close to**: the forward test of the strategy nearest to
  trading, classifier calibration, model grading and the history replay,
  each against what it needs, and when the lab and the LLM next run.
- **Closest to trading**: every strategy being forward-tested, nearest
  first by the system's belief that it makes money, with its forward
  outcomes against the 20 needed, its average against +0.10R, its chance of
  being profitable against 70%, today's verdict on its backtest, and what it
  still needs, in words, with roughly how many trading days until it has
  enough outcomes: at its backtest's pace for its first five days, then at
  its own.
- **Where ideas stop**: how many of the lab's experiments stopped at each
  test, and how high the luck test's bar has risen. Below it, the same
  ideas on scrambled prices: each cycle eight of the lab's ideas are tested
  again on the real history with its order scrambled (each bar's move taken
  from the same time of day on a random day, so volatility keeps its shape
  but no pattern survives). If the ideas do no better on the real prices
  than on these, the search is finding luck, whatever the bar says.
- **Does each step add anything?**: what the opportunities reaching each
  step (found, passed the classifier, analyst said take, traded) went on to
  make, live and in replayed history. A step helps only if its average
  beats the one above it. The classifier is graded on whether what it
  passes does better than what it turns away (not on whether it beats
  taking everything, which any gate that trades less would do while every
  opportunity loses), at the 8-to-1 odds a change of model needs and by the
  same test, which stays honest however often the console checks it.
- **Nearest misses**: the experiments that got furthest, and why each
  stopped.
- **Your ideas**: see below.

The same readings are at `/api/edge`, and the voice answers "how close are
you to an edge?" from them.

### Your own strategy ideas

Describe a setup in your own words under **Your ideas** on the Edge view
("after the first hour, buy when price reclaims VWAP on above-average
volume; stop 1.5 ATR, target 2R") and press **Write it as rules**. A model
writes it in the strategy format and the console reads it back in words:
the entry conditions, stop, target, hours and markets, what it filled in
that you left out, and anything it cannot see (order flow, the tape,
another market). Check that it says what you meant; edit the rules directly
if it does not, or write them yourself with **Or write the rules**.

**Test it** then does what the lab does with any idea, with no shortcuts:

1. Backtests it on the stored history, on the same terms and the same bar
   as the lab's own ideas. The experiment counts toward the rising bar.
2. Tries 16 variations of it at once. Any that pass join the forward test
   as its children, at most two at a time.
3. Forward-tests the idea itself on live data **whatever the backtest
   said**: a couple of months of history
   cannot judge a setup that fires once a week.

On an evaluation or funded account its setups become orders only when its
forward results clear the same bar as everything else. The lab keeps breeding from it while it ranks among the
best, and never prunes it to make room; it leaves only on forward evidence
or when you withdraw it. Remember that the "unseen" part of the backtest was
unseen by the search, not necessarily by you: only the forward test is new
to everyone.

Writing an idea as rules costs a few cents on the research model and counts
against the trading AI's budget. Testing costs nothing.

### Asking the console

Press **V** (or the **ASK** button at the top right) and ask out loud, or
press **/** and type. For example "what are you looking at this morning?",
"why did you skip that one?", "how close are you to an edge?".

Voice takes the whole screen: a reactor in the middle moves with your voice
while you speak and with the answer while it is spoken, and what you said
and the answer run underneath as captions, the earlier ones dimmed above.
After a spoken answer it listens once more for a follow-up and goes quiet if
none comes. **Space** talks (or interrupts), **/** types, **Esc** closes.

- **It answers from what the engine sees at that moment**: positions,
  approvals, each market and its conditions, the market profile levels,
  today's opportunities and why each was taken or skipped, limits, the AI
  budget, upcoming releases. It says so when the snapshot doesn't cover it.
- **Short by default.** One sentence, about 12 to 25 words. Ask for detail
  ("give me more on that") and it gives more.
- **It cannot act.** It can't place, change or cancel anything or approve a
  trade; those are on the controls page.
- **It describes; it does not advise.** It is told never to suggest
  trades or say what to buy or sell. Treat anything it says as a
  description of the engine's state, not a recommendation.
- **Spoken by a text-to-speech model** on OpenRouter, not the Mac's own
  voice. The voice menu at the top right of the voice screen lists the four
  fastest models measured and their voices; ▶ plays a sample. The choice is
  remembered.
- **About 1.5 to 2 seconds** from the end of the question to the first
  words, when the engine is not busy. The answer is written by
  `anthropic/claude-sonnet-5.5` at low reasoning effort (about 1 s to the
  first words; Opus 5.5 took 6 to 7 s at any effort), then each sentence is
  spoken as soon as it is whole.
- **Its own budget**, $1 a day and $20 a month by default
  (`ASK_DAILY_BUDGET_USD`, `ASK_MONTHLY_BUDGET_USD`), counted apart from the
  trading AI's so asking can never stop trading. A question costs about 2
  cents to answer and a fraction of a cent to speak. The voice screen shows
  what has been spent today.
- **Voice input is Chrome's speech recognition**, which sends the audio to
  Google to transcribe. The first time, Chrome asks to use the microphone;
  allow it for 127.0.0.1. Typing works without it. The reactor listens to
  the microphone as well, only to move; that sound goes nowhere.
- **Chrome plays sound only after the page has been clicked or typed on**,
  and not in a tab that is hidden; the answer is spoken when the tab is in
  front.

To change the defaults, in `.env`: `ASK_MODEL`, `ASK_REASONING_EFFORT`
(`none` for a model that does not reason by default, or it will start to)
and `ASK_VOICE` (`model|voice`, from the list in
`src/intelligence/speech.ts`).

## Running continuously

```bash
bun run service:install
```

This installs two macOS background agents:

- **`com.marketai.engine`** runs the engine, starts it at login, restarts it
  within a minute if it exits, and keeps the Mac awake while it runs.
- **`com.marketai.watchdog`** asks the engine every five minutes whether it
  can see the market (`/api/health`). launchd only notices a process that
  has exited; the watchdog covers one that is alive but stuck, or cannot get
  bars during the session. After two bad answers in a row it restarts the
  engine and posts a macOS notification. It also rotates the engine's logs
  at 200 MB. `bun run service:status` shows both.

The engine itself reconnects a dropped quote stream (SignalR gives up after
half a minute; the feed tries again every minute, then less often, and runs
on one-minute bars meanwhile) and renews its Topstep session when the
gateway asks it to log in again.

**It runs on this computer on purpose.** Topstep requires all trading to
originate from your own device. Do not move it to a cloud server.

### Keeping it up around the clock

What restarts on its own: a crash (launchd), a hang or a blind engine (the
watchdog), a dropped quote stream or expired session (the engine). What
does not, and is yours:

- **Power.** Keep the Mac plugged in; it stays awake only on power. A
  laptop's battery carries it through a power cut without a reboot.
- **The lid.** Closing a laptop's lid puts it to sleep unless an external
  display is attached. Leave it open, or attach one. The display itself can
  sleep; only the system must not.
- **A reboot needs a login.** The agents start when you log in. With
  FileVault on, the Mac cannot log in by itself after a restart, so after a
  power cut that drains the battery, or a forced update, the engine is down
  until you log in. Open positions keep their stops at the broker meanwhile.
- **Turn off automatic macOS updates** that install and restart on their
  own (System Settings → General → Software Update → Automatic updates).
  Install updates by hand outside market hours.
- **Network.** Wi‑Fi outages are survived; the feed and broker reconnect.
  Ethernet is steadier if it is available.
- **Look at it daily.** The dashboard's status line, or `bun run
  service:status`, which also shows the watchdog's last lines. A restart
  by the watchdog is logged in `logs/watchdog.log`.

Things to know:

- **Credentials come from `.env`, whatever your shell has exported.** The
  service reads only `.env`, so the engine takes its Topstep and OpenRouter
  credentials from there when started by hand as well, and says so if the
  shell had a different value. Everything else on the command line still
  wins over the file.
- **Keep the Mac plugged in.** It stays awake only on power.
- **Closing a laptop lid puts it to sleep** unless an external display is
  attached. While asleep the engine does nothing. Open positions are still
  protected by their stops at the broker.
- **Markets are open about 23 hours a day, 5 days a week.** The engine trades
  Sunday 5:00 PM to Friday 3:10 PM Central, with a daily break from 3:10 PM
  to 5:00 PM. The research lab runs the rest of the time.

After changing `.env`:

```bash
bash scripts/service.sh restart
```

## Moving to another Mac

Only one copy may run at a time. Two copies on one account would each
spend the account's whole risk budget, and each would see the other's
positions as opened by hand and leave them unmanaged.

A clone of the repository has the code but not what makes it this system:
`.env` (the Topstep and OpenRouter keys and the account whitelist) and
`data/market-ai.db` (the strategies the lab has bred and what it believes
about them, model grades, lessons, every opportunity and trade, and the
day-by-day results the Topstep rules are tracked from: days traded, best
day, winning days, payouts). Price history downloads again by itself; the
rest does not. So the move carries both:

```bash
# On this Mac, when flat
bun run move:export             # writes ~/Desktop/market-ai-move-DATE.tgz

# On the new Mac: install Bun, then
git clone https://github.com/drewbietron/tickvision && cd tickvision
bun run move:import ~/Downloads/market-ai-move-DATE.tgz
```

**export** refuses while a position is open (nothing manages it during
the move, and positions must be flat by the hard close). It stops the
engine and removes its background service, takes a consistent copy of the
database, packs it with `.env`, and marks this copy as moved: `data/MOVED`.
A copy marked as moved refuses to `start`, run `order-test` or install the
service, and `doctor` reports it. Delete `data/MOVED` only if the other copy
is stopped for good.

**import** refuses if an engine already answers on this Mac, or if a
database or `.env` is already here (`--force` keeps the old ones beside
the new). It puts both files in place, installs the dependencies, runs
`doctor`, and installs the service if everything passes (`--no-start` to
leave that to you).

The bundle holds your keys. Move it privately (AirDrop or a USB drive) and
delete it once the new Mac is running. Then apply the power, lid and
update settings under "Keeping it up around the clock" on the new Mac.

Topstep's rule is that trading comes from your own device, not a VPS or a
VPN; another Mac of your own qualifies.

## Choosing the account

A Topstep login can hold several accounts. Two settings decide which the
engine trades.

**1. The accounts it may trade.** In `.env`:

```bash
bun run accounts                           # shows the id of each account
TOPSTEP_ALLOWED_ACCOUNTS=1234567           # the ids it may trade
```

It never trades or touches an account that is not listed. With nothing
listed it trades nothing. Restart the engine after changing the list.

**2. The one in use.** Of the accounts listed, the engine trades one at a
time. Choose it in the **Account** box at the top of the dashboard. The
choice is remembered across restarts. With one account listed there is
nothing to choose.

```bash
bun run accounts --use 1234567    # chooses one without the dashboard
```

| | |
|---|---|
| Nothing listed | The engine trades nothing |
| Several listed, none chosen | The engine trades nothing until you choose |
| Changing account | Refused while a position is open. On a live account, trading stays paused on the new account until you press Resume |
| The account you left | Left exactly as it was. Nothing is cancelled or closed on it |
| Each account's results | Kept apart. Go back to an account and its balance, loss limit and history are as you left them |
| Live Funded accounts | Cannot be traded, listed or not |

`TOPSTEP_ACCOUNT_ID` only says which listed account to start on the first
time. It does not allow an account that is not listed.

### Telling the engine about an account

The kind of account and its size are read from its name. The **Account** tab
shows what was read and where each fact came from. Correct anything that is
wrong there: the rules applied depend on it.

| Setting | Why it matters |
|---|---|
| Kind of account | A Combine has a profit target. A funded account has payouts and a scaling plan |
| Size | Sets the loss limit, position limit and payout cap |
| Payout path | On the Consistency path the engine keeps days balanced. On Standard it limits the risk taken once a day is past the qualifying mark |
| Payout cap doubled | Changes how much the dashboard says can be requested |
| Daily Loss Limit | The engine keeps inside it if it is on the account |
| Maximum Loss Limit level | The API does not report it. Enter the figure from TopstepX |

### After a Combine passes

1. Activate the Express Funded Account in the Topstep dashboard, choosing
   the payout path. The Account tab compares the two paths first.
2. Add the new account's id to `TOPSTEP_ALLOWED_ACCOUNTS` in `.env` and
   restart the engine.
3. Select it on the dashboard. Set its payout path on the Account tab.

### Payouts

The engine cannot request a payout. When one is available the dashboard says
so, and shows what a replay of the account's own daily record would have
paid with different amounts left in the account. Those figures are
hypothetical; how much to take, and when, is your decision. Request it on
the firm's site.

- **Live account:** nothing more to do. The engine finds the payout from the
  balance within a minute, and moves the loss limit to $0.
- **Paper account:** enter the amount on the Account tab and press **Record
  a payout**, twice.

## Going live

By default nothing is sent to a broker: `TRADING_MODE=paper` follows real
prices and fills every trade in simulation. Real orders start only when you
set `TRADING_MODE=live` in `.env` (or answer yes to that question in
`bun run setup`) and restart the engine. Complete the checklist in
[COMPLIANCE.md](COMPLIANCE.md#before-you-send-real-orders) first.

In live mode, what becomes an order depends on the account selected:

- **A Practice account** takes every setup, as paper would, as real orders.
  It holds no money, and every trade tries the order path for real.
- **A Trading Combine or Express Funded account** takes only setups from
  strategies that clear the [bar for real orders](#the-bar-for-real-orders).
  Until one does, nothing is sent there.

Simulated prices (`FEED=sim`, `bun run demo`) are always paper.

Also before going live, enter the account's **Maximum Loss Limit level** on
the Account tab, from the TopstepX dashboard. The API does not report this
number. Without it the engine has to infer it from the balance, and if the
account made gains before the engine was pointed at it, the inference will be
too generous.

In TopstepX settings, enable **Auto OCO Brackets**. With it, the stop and
target are attached to the entry order and the broker cancels one when the
other fills. Without it ("Position Brackets"), the gateway rejects the
attached brackets and the engine places them as separate orders and cancels
the leftover itself, which leaves a short window where a leftover order could
fill. **The setting is per account.** Enable it on each account the engine
trades; the order test's "Brackets" step shows which is in force.

### The order test

The live broker code is tested against a simulated exchange, including the
failure cases, but a real gateway can behave differently. For example, it
keeps an order's custom tag even when it rejects the order, which a
simulation did not show. Before the engine trades an account that matters,
run the test once against that login:

```bash
bun run order-test --account ACCOUNT_ID
```

It sends one contract of MNQ (`--symbol` names another contract size, and
`--side` the direction; a market's name means its smallest size) through
the same code the engine uses: enters at market with a stop and a target,
reads the protection back from the broker, moves the stop and reads it back,
closes, and checks that no position and no order is left. Each step prints
as PASS or FAIL, and the whole record is written to `data/order-tests/`.

It refuses to start unless:

- the account is on `TOPSTEP_ALLOWED_ACCOUNTS`, and is the one named;
- it is a Practice account. `--allow-non-practice` overrides this, and the
  round trip then counts as a trading day on that account;
- the market is open with at least twenty minutes before the hard close, and
  the gateway has a price less than ten minutes old;
- the account is flat, with no working orders;
- the engine is not sending live orders to the same account.

Whatever happens, it cancels and closes what it sent before it finishes. If
it cannot, it says so in capitals: open TopstepX and flatten the account by
hand at once.

The "Brackets" step tells you whether **Auto OCO Brackets** is on: the
broker either attached the stop and target to the entry, or the engine had to
place them separately.

The Practice account Topstep gives with a subscription must be active to be
traded; an expired one is hidden from the API. Activate it in TopstepX, then
add its id to `TOPSTEP_ALLOWED_ACCOUNTS`.

## Risk settings

Defaults are conservative. All are in `.env.example`.

| Setting | Default | Meaning |
|---|---|---|
| `RISK_PER_TRADE_PCT` | 0.06 | Share of the remaining cushion risked per trade |
| `MAX_RISK_PER_TRADE_USD` | 200 | Hard cap per trade |
| `DAILY_LOSS_PCT_OF_CUSHION` | 0.25 | Stop for the day after losing this share |
| `MAX_MINI_EQUIVALENTS` | 2 | Exposure cap. 2 minis is 20 micros |
| `PREFER_MINI` | `true` | Send a trade in whole contracts when the budget buys at least one; see "Markets and contract sizes" |
| `MAX_CONCURRENT_POSITIONS` | 2 | |
| `MAX_TRADES_PER_DAY` | 0 | No cap. A number caps trades a day on each account |
| `MAX_CONSECUTIVE_LOSSES` | 3 | Then pause for `COOLDOWN_MINUTES` |
| `CUSHION_HALT_PCT` | 0.25 | Halt with this share of the loss limit still in hand |

On a $50K Combine with its full $2,000 cushion, the first trade risks at most
$120, and the engine stops for the day after losing $500.

Size shrinks as the cushion shrinks. A strategy new to the system trades at a
quarter of that until it has a track record.

## The search for strategies

The lab runs every 15 minutes while the engine runs: a few seconds of work,
done a piece at a time so the engine goes on handling prices, trades and
the console in between, never waiting more than about a tenth of a second.
Each cycle tests 32 variants of the strategies in play (small changes to thresholds, stops,
targets, filters, and which markets a strategy trades) against six months
of price history, in-sample and out-of-sample, and admits what passes a bar
that rises with the number of experiments. With `AI_STRATEGY_IDEAS=true`
(off by default) it also asks a model for new ideas once a day. You add
your own on the Edge view (see "Your own strategy ideas").
The model is told where the lab's recent experiments stopped and which came
nearest, so its ideas can aim past them. The same rules are not tested twice
within 30 days, whatever they are called: a repeat teaches nothing and would
raise the bar for every other test.
When a strategy in play loses steadily on the whole record (its
t-statistic below −2), its other side is bred once as a lineage of its own:
the same trigger, traded against, since a trigger that fails more often
than chance is structure too. Strategies that read order flow are judged
on the days flow was recorded, not on the years before it existed, and
their experiments say so. Testing costs nothing; only the ideas cost AI.
The Edge view shows where the search stands.

| Setting | Default |
|---|---|
| `LAB_HISTORY_DAYS` | `0`: everything stored. Set a number of days to test against less; see "How much history" below |
| `ARENA_HISTORY_DAYS` | `180`. History the model replay builds its cases from, unless `ARENA_HISTORY_AFTER` sets a date |
| `LAB_INTERVAL_MINUTES` | `15` |
| `LAB_TESTS_PER_CYCLE` | `32` |
| `LAB_MAX_SHADOW` | `40`. Strategies kept in shadow testing at once |

The engine also records order flow from the live trade stream (see
[Architecture](ARCHITECTURE.md#5a-what-the-strategies-can-see)); the Edge
view counts the trading days recorded. The gateway's trade message format is
not documented, so the first one received is written to the log ("First
trade message for NQ: … trade(s) read") for checking, and the feed's status
says what share of bars carried flow. If it stays at 0% while quotes are
live, the messages are not being read; nothing else is affected.

History is kept per contract and read as one series across the rolls (see
[ARCHITECTURE.md](ARCHITECTURE.md#5a-what-the-strategies-can-see)). A market's record is its
full-size contract's: NQ's prices, ES's, and so on, and Bitcoin's full-size
contract from the import. When a contract rolls, the engine stops itself once flat and
the service starts it again on the new contract, which it joins to the old
one where the two traded side by side.

**The gateway serves about 60 days of bars and nothing older**, for any
contract; that was measured on 2026-09-29. The engine keeps every bar it
has seen, so after an outage of up to about two months the gap is filled on
the next start. Years of history come from the import below.

### Markets and contract sizes

A market is named by its full-size contract: the Nasdaq-100 is `NQ`, gold
is `GC`. Everything is kept under that name: the price record, the tests,
the signals, the trades and the dashboard. A micro (`MNQ`, `MGC`) is not a
second market. It is a smaller size of the same one, a tenth of it (a fifth
for silver), trading the same prices, and it matters only when an order is
sized.

At sizing the engine prices the stop in dollars and sends the trade in
whole contracts when the risk budget buys at least one, since ten micros
cost about three times a full-size contract's round-turn fee for the same
exposure. Whatever a whole contract does not cover is left untraded: one
size per trade, never both together. When the budget is short of one, or
Topstep's rules around a release bar minis while allowing micros, the
micros carry it. The decision is written in the size check on each
opportunity ("1 NQ, whole mini in place of 10 MNQ"), and the trade records
the market it was found on and the contract size it went in ("NQ, in
MNQ"). Tests are costed at the smaller size's fees, the size that can
always carry the trade, so they are never flattered.

Bitcoin and Ether are `BTC` and `ETH`. Topstep does not offer their
full-size contracts, so they trade in Micro Bitcoin and Micro Ether alone,
which Topstep counts as whole contracts. The euro, the pound and the
Australian dollar have micros as well. Micro EUR/USD and Micro AUD/USD
tick at twice their full-size contract's step, so those two markets are
priced on the coarser grid, which is valid in both sizes. The Nikkei,
heating oil, gasoline, platinum, the six Treasuries, the other five
currencies, the grains and the livestock trade in their one size. With the
default budget on a $50K Combine, about $120 a trade, a single contract of
most of those does not fit at the minimum stop: they are forward-tested
and learned from, and traded once the budget allows.

The engine can watch any of the 36 markets the ProjectX gateway offers;
it watches only those you list in `SYMBOLS`. The grains (corn,
wheat, soybeans, meal, oil) and the livestock (live cattle, lean hogs)
keep their own hours: the engine opens and holds positions in them only
in the day session, from 08:30 CT, and is flat five minutes before each
closes, 13:15 for the grains and 13:00 for the livestock. Their overnight
bars are recorded and read but never traded. Their exchange price limits
are set in cents and reset twice a year; the engine holds a careful
percentage for each (`MARKET_PRICE_LIMITS` in `src/topstep/priceLimits.ts`),
to be looked at when CME resets them in May and November.

`SYMBOLS` in `.env` is the list of markets, and has no default; a micro's
name written there is read as its market. A new market starts with the gateway's sixty
days and earns forward outcomes from its first session; its years come
from an import (see "Years of history").

On a $50K Combine with the default budget no full-size contract fits at
the minimum stop, so the micros carry nearly every trade until the cushion
or `MAX_RISK_PER_TRADE_USD` grows. `PREFER_MINI=false` keeps to micros.

### A strategy's record: how often, and for how much

A strategy that passes every test still has to be worth running. The
Strategies tab's **Record** button, and `bun run projection --strategy ID`,
stream one strategy through the whole history and say how often it would
have fired (trades a week and a month, the days it fired, the longest gap
between trades), what one contract would have made after fees and a tick
of slippage (in all, a trading day, a trade; best and worst day; deepest
drawdown), the same for one contract of the market's mini, the record year
by year, a running total, and the last setups bar by bar with entry, stop
and target drawn in. A setup that fired on a handful of days in nine years
is flagged in plain words, whatever those days made. The record takes a
few seconds to make and is kept for a quarter of an hour.

### Years of history

`bun run import-history` buys the exchange's own record from
[Databento](https://databento.com) once and stores it: one-minute bars for
every contract of each market, resampled to five minutes, with the rolls
read from them. Databento sells by the byte, and a new account carries $125
of credit, which covers this many times over. Minute bars before 2017-05-21
come from a coarser feed, so the import starts there unless told otherwise.

The data is bought with your own Databento account and licensed to you
under Databento's terms, which restrict sharing it or anything derived
from it. It stays in `data/`, which is never committed. Do not publish or
pass it on.

1. Make an API key at databento.com/portal/keys and put it in `.env` as
   `DATABENTO_API_KEY=...`.
2. `bun run import-history` shows the cost and buys nothing.
3. `bun run import-history --yes` buys it and stores it. Allow a few
   minutes per market.
4. Restart the engine so it picks the record up.

| Option | Default |
|---|---|
| `--markets ES,NQ` | The markets of the configured instruments. `all` for every market the engine knows |
| `--from 2017-05-21` | First day. Databento's record begins 2010-06-06 |
| `--to YYYY-MM-DD` | Last day, exclusive. Databento's latest |
| `--key` | The Databento key, instead of `.env` |
| `--rebuild` | Buys nothing: remakes the five-minute bars and the rolls from the minute bars already stored, as after an interrupted run |
| `--all-contracts` | Every contract and spread of the market rather than the front two by volume. Several times the cost, and nothing a joined history needs |

The command can be run again at any time: what is stored is kept, and the
rolls are rebuilt from all of it. If the engine was off for longer than the
gateway serves, run it for the missing stretch with `--from` and `--to`.
A run that stopped partway leaves minute bars without their five-minute
bars; `--rebuild` for that market finishes the job for free.

Older stretches are read brought to today's contract in proportion: each
roll records what the newer contract's price was as a multiple of the
older's where the two traded together, and an older stretch is multiplied
by the product of the ratios between it and now. Returns and the shape of
every move are as traded; price levels and point sizes are scaled by the
carry since, a factor of about 1.2 for crude and under 2 for the Nasdaq
over nine years. The alternative, adding up the rolls' offsets, keeps
point moves exact but carried crude's 2017 to 2021 prices through zero,
where nothing measured in proportion to price means anything. The offsets
are still recorded, and `journal.series` reads either form. A market whose
rolls predate the ratios reads by offsets until `bun run import-history
--rebuild` remakes them. The five markets' imports cost $81 in all and the
database grew to 1.5 GB.

### How much history

All of it, by default. The lab streams each market's record a month at a
time: about 8,600 five-minute bars, their features and the calendar, a few
megabytes however many years there are. Every strategy a cycle tests runs
over the same stream, so the record is read once a cycle and nothing more
than a month is held. Measured on this engine:

| | Nine years, one market, 40 strategies |
|---|---|
| Features | 3.6 s |
| Calendar | 0.4 s |
| The 40 backtests | 8.0 s |
| Peak memory | 58 MB |

Five markets come to about a minute of processor time a cycle, every
fifteen minutes, with the engine answering bars and the console throughout
since the lab pauses after every strategy and every month. The strategies
already in play have their backtests remade once a day rather than every
cycle; years of results do not move in a quarter of an hour.

The lab judges on all of it:

- the history is cut into half-year stretches, at least four, and a
  strategy must make money in three quarters of them, and in the most
  recent: what worked once and stopped is not an edge;
- the test for luck weighs each trade by how recent it is, halving every
  year, so 2019 cannot outvote last quarter;
- the earlier seven tenths of the window are in sample and the rest unseen,
  so on nine years the last two and a half are the unseen test.

`LAB_HISTORY_DAYS` narrows the window when wanted, for a quick look at how
an idea does on recent history alone.

### Years of history

`bun run import-history` buys the exchange's own record from
[Databento](https://databento.com) once and stores it: one-minute bars for
every contract of each market, resampled to five minutes, with the rolls
read from them. Databento sells by the byte, and a new account carries $125
of credit, which covers this many times over. Minute bars before 2017-05-21
come from a coarser feed, so the import starts there unless told otherwise.

The data is bought with your own Databento account and licensed to you
under Databento's terms, which restrict sharing it or anything derived
from it. It stays in `data/`, which is never committed. Do not publish or
pass it on.

1. Make an API key at databento.com/portal/keys and put it in `.env` as
   `DATABENTO_API_KEY=...`.
2. `bun run import-history` shows the cost and buys nothing.
3. `bun run import-history --yes` buys it and stores it. Allow a few
   minutes per market.
4. Restart the engine so it picks the record up.

| Option | Default |
|---|---|
| `--markets ES,NQ` | The markets of the configured instruments. `all` for every market the engine knows |
| `--from 2017-05-21` | First day. Databento's record begins 2010-06-06 |
| `--to YYYY-MM-DD` | Last day, exclusive. Databento's latest |
| `--key` | The Databento key, instead of `.env` |
| `--rebuild` | Buys nothing: remakes the five-minute bars and the rolls from the minute bars already stored, as after an interrupted run |
| `--all-contracts` | Every contract and spread of the market rather than the front two by volume. Several times the cost, and nothing a joined history needs |

The command can be run again at any time: what is stored is kept, and the
rolls are rebuilt from all of it. If the engine was off for longer than the
gateway serves, run it for the missing stretch with `--from` and `--to`.
A run that stopped partway leaves minute bars without their five-minute
bars; `--rebuild` for that market finishes the job for free.

Older stretches are read brought to today's contract in proportion: each
roll records what the newer contract's price was as a multiple of the
older's where the two traded together, and an older stretch is multiplied
by the product of the ratios between it and now. Returns and the shape of
every move are as traded; price levels and point sizes are scaled by the
carry since, a factor of about 1.2 for crude and under 2 for the Nasdaq
over nine years. The alternative, adding up the rolls' offsets, keeps
point moves exact but carried crude's 2017 to 2021 prices through zero,
where nothing measured in proportion to price means anything. The offsets
are still recorded, and `journal.series` reads either form. A market whose
rolls predate the ratios reads by offsets until `bun run import-history
--rebuild` remakes them. The five markets' imports cost $81 in all and the
database grew to 1.5 GB.

### How much history

The lab holds `LAB_HISTORY_DAYS` of five-minute bars in memory, with their
features, about a kilobyte a bar, and adds each new bar as it closes rather
than starting over; a cycle recomputes nothing. The history is built again
only when a roll moves the older prices. What more history costs, measured
on this engine's backtester with one calendar shared across strategies:

| Window | Bars, five markets | Memory, with the scrambled copy | One backtest, one market | A cycle of about 90 backtests |
|---|---|---|---|---|
| 180 days | 175,000 | about 350 MB | 0.02 s | about 10 s |
| 2 years | 700,000 | about 1.3 GB | 0.08 s | about 40 s |
| 9 years | 3.2 million | about 6 GB | 0.4 s | about 3 minutes |

A cycle runs every 15 minutes and yields to the engine throughout, so even
nine years leaves the engine responsive; what grows is the share of the
Mac's processor and memory the lab takes. Raise the window as far as the
machine allows and the lab judges on all of it:

- the history is cut into half-year stretches, at least four, and a
  strategy must make money in three quarters of them, and in the most
  recent: what worked once and stopped is not an edge;
- the test for luck weighs each trade by how recent it is, halving every
  year, so 2019 cannot outvote last quarter.

## Choosing models

You do not choose them. The system measures which model decides best and
uses the least expensive one that is as good as the best. See
[ARCHITECTURE.md](ARCHITECTURE.md#which-model-does-each-job).

What you set is which models take part.

| Setting | Default |
|---|---|
| `LLM_MODEL` | `anthropic/claude-fable-5.1`. Where trade decisions start |
| `MODELS_ENTRY` | Opus 5.5, Sonnet 5.5, GPT-5.6 Sol, Gemini 3.8 Flash. Compared on trade decisions |
| `MODELS_REVIEW` | Sonnet 5.5, Gemini 3.8 Flash, GPT-5.6 Luna. Compared on position reviews |
| `MODELS_RESEARCH` | Opus 5.5, GPT-5.6 Sol, Gemini 3.8 Flash. Compared on inventing strategies |
| `MODEL_ARENA` | `true`. Set `false` to use the configured models as they are |
| `ARENA_EVIDENCE` | `8`. Odds required before changing model |
| `ARENA_MIN_SAMPLES` | `40`. Graded decisions before a model can be judged |
| `ARENA_MARGIN_R` | `0.05`. How much worse a cheaper model may be and still count as equal |
| `ARENA_HISTORY_CASES` | `150`. Opportunities from history put to every model. `0` turns the replay off |
| `ARENA_HISTORY_AFTER` | Unset. A date; replay only history after it |
| `ARENA_BUDGET_SHARE` | `0.7`. Comparing stops at this share of the models' daily budget |

Any model on OpenRouter that supports structured output can take part. Give
its id as OpenRouter lists it.

### AI budgets

Three budgets, each counting only its own calls, so none can spend what
another needs:

| Budget | Settings | Default | What stops when it is spent |
|---|---|---|---|
| The models | `AI_DAILY_BUDGET_USD`, `AI_MONTHLY_BUDGET_USD` | $5, $75 | The analyst's decisions (so new trades), comparing models, the history replay, inventing strategies, lessons, the briefing |
| The classifier | `JEV_DAILY_BUDGET_USD`, `JEV_MONTHLY_BUDGET_USD` | $1, $10 | Scoring opportunities. At about a hundredth of a cent a call it rarely does |
| Console questions | `ASK_DAILY_BUDGET_USD`, `ASK_MONTHLY_BUDGET_USD` | $1, $20 | Answers on the console |

When the models' budget is spent, the classifier still scores every
opportunity and is graded on its outcome, and every opportunity is still
followed to its outcome for the strategies' records and the lab. Keep the
three monthly figures together under the OpenRouter key's own limit, or the
key stops first.

A model added later is measured on everything that came before it: the
questions are stored, and it is asked the ones it missed.

To measure before trading:

```bash
bun run ai-backtest --cases 300 --budget 25
bun run models
```

The replay stops at its budget and picks up where it left off next time.

## Dashboard controls

These are on the controls page, `/classic`.

| Control | Effect |
|---|---|
| Pause new trades | No new entries. Open positions are managed normally |
| Resume trading | Clears a pause or a halt |
| Kill switch | Closes every position the engine opened and halts. Asks for a second click |
| Arm live trading | Only with `REQUIRE_DAILY_ARM=true`. Live trading is off each day until armed |
| Approve, Reject | Only with `AUTONOMY=approve` |

The engine only touches positions it opened. A position you opened by hand is
counted against limits but never closed or changed.

**Do not trade the same contracts by hand on the same account.** Positions
are netted per contract, so your trade and the engine's would merge.

## Troubleshooting

**"Topstep login failed: invalid credentials (code 3)"**, or the dashboard
says "Feed disconnected" and "Broker disconnected"
The API key is wrong or has been replaced, often because the ProjectX API
subscription lapsed. To reconnect:

1. In TopstepX, open Settings, API. Make sure the API subscription is active,
   then create a new API key and copy it.
2. Run `bun run connect --clipboard`. It reads the key from the clipboard,
   tries one login, and saves the key to `.env` only if the login works. It
   then lists the accounts on the login and restarts the engine.
3. It asks which accounts the engine may trade, from the ids in its table.
   Only the ids you give are ever traded; leave out any you trade by hand.
   To change them later: `bun run connect --keep-key`.
4. Run `bun run doctor` to confirm.

Without `--clipboard` it asks for the key and hides it as you type. Add
`--user NAME` if the TopstepX username changed.

**"No API subscription (code 9)"**
The TopstepX API add-on is not active. Turn it on in TopstepX under
Settings, API, then follow the steps above.

**"AI unavailable: Key limit exceeded"**
The OpenRouter key has reached its spending limit. Raise it, or create a
separate key for the bot.

**A button on the console answers "Forbidden" (403)**

The page's control token is minted when the engine starts. A page that was
open across a restart carried the old one. The page now reloads itself
when it sees the engine has restarted, and a post that is refused fetches
the current token once and tries again; if a button still says the console
is out of date, reload the page.

**"Using OPENROUTER_API_KEY from .env. Your shell exports a different value"**
Not a problem. The file's key is used. To stop the message, remove the
export from your shell profile.

**A model's replies are "cut off"**
Some models reason before they answer, and that counts against the reply's
token allowance. The engine leaves 4,000 tokens of room for it. If a model
regularly needs more, it will show here as a model that does not answer,
and the engine measures and uses the others.

**The dashboard shows opportunities but no trades**
Check, in order:

1. The AI chip in the header. If it is not green, nothing can be traded.
2. The Decisions tab. Every opportunity states why it stopped.
3. The Strategies tab. On a Combine or Express Funded account only
   strategies marked Cleared in the Real orders column place orders. On a
   Practice account, and in paper mode, every strategy trades.

**"Brackets cannot be used with Position Brackets"**
Enable Auto OCO Brackets in TopstepX. The engine falls back to separate
orders in the meantime.

**A model shows "set aside"**
It has been measured as clearly behind the best. It is still asked about one
opportunity in five, and returns if its results improve.

**The model in use has not changed after weeks**
Either no other model has been shown to be better, which the Models tab will
say, or the differences are too small to have been found yet. Small
differences take months. See the timing table in ARCHITECTURE.md.

**"No account on this login is on the list this engine may trade"**
Set `TOPSTEP_ALLOWED_ACCOUNTS` in `.env` to the ids it may trade, and
restart. `bun run accounts` shows the ids.

**"2 accounts may be traded. Choose one on the dashboard"**
More than one account is listed and none has been chosen. Choose one in the
Account box at the top of the dashboard.

**An account is missing from the Account box**
Only accounts on the allowed list are offered. The Account tab shows every
account on the login and whether it is listed.

**The rules shown are for the wrong kind of account**
The account's name did not say what it is, or said it unclearly. Correct it
on the Account tab.

**The engine halted and will not resume**
A halt at the cushion limit returns immediately if the cushion is still below
the limit. That is deliberate. Lower `CUSHION_HALT_PCT` only if you accept
trading with very little room.

**Bar timestamps**
The API does not document whether a bar's timestamp is its open or its close.
The engine measures this at startup and logs what it found. Check that line
in the log on the first run.

## Files

| Path | Contents |
|---|---|
| `data/market-ai.db` | Everything: prices, decisions, trades, learning state, costs, for every account |
| `data/simulation.db` | The same, for simulated runs only |
| `data/MOVED` | Present when this copy has moved to another Mac; it will not trade |
| `data/reports/` | Audit reports |
| `logs/` | Service logs |

To start over, stop the engine and delete `data/market-ai.db`. This discards
everything the system has learned.
