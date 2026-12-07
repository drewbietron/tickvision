# How it works

## The pipeline

Every five minutes, for every instrument:

```
  market data
      |
      v
  SCOUTS          your strategies checked against the new bar     free
      |           (ordinary code, no AI)
      v
  JEV             scores the opportunity: win probability,        ~$0.00003
      |           setup quality, regime, news risk
      v
  REVIEW          an LLM checks each setup against its strategy's ~$0.04
      |           rules and conditions, may skip or shrink it,
      |           and writes the reason
      v
  RISK ENGINE     final say. Sets the size. Nothing overrides it.  free
      |
      v
  BROKER          market order with a stop and a target
```

Each stage is cheaper and faster than the next, and each discards most of
what it sees. In a simulated run across 16 strategies, the scouts made about
17,000 checks a day and found 36 opportunities; 7 reached the review and 1
or 2 were taken. Jev made about 290 calls a day and the LLM about 13. How
many your strategies produce depends entirely on them.

The scouts check only the strategies you have: ones you wrote or had
drafted on the Edge view, ones the research lab has produced from them, and
the bundled examples if you set `EXAMPLE_STRATEGIES=true`. The examples are
off by default. They show the strategy format; they are not
recommendations.

Every opportunity is recorded with the furthest stage it reached and the
reason it stopped. That record is the dashboard's Decisions tab.

## Who decides what

| | Decides | Cannot |
|---|---|---|
| **Scouts** | Whether a setup exists; where the stop and target go | |
| **Jev** | Whether the odds justify an LLM's attention | Explain itself |
| **Review (LLM)** | Take or skip a setup the strategy found; may reduce size and tighten management | Find a trade, increase size, widen a stop, override risk |
| **Risk engine** | Whether the trade is allowed, how large, and whether whole minis or micros carry it | Be overridden by anything |

The AI reviews; it never finds or enlarges a trade. The risk engine is
ordinary code with no AI in it, and every value the LLM returns is clamped
before use.

## How it learns

Four loops, from fastest to slowest.

### 1. Every opportunity is followed to its outcome

Whether or not an opportunity was traded, the system tracks what would have
happened: did price reach the target or the stop first? This is the
foundation of everything else. It means the system learns from about 36
outcomes a day instead of 1 or 2.

Hypothetical outcomes use pessimistic assumptions: slippage on every fill,
fees on every trade, the stop assumed hit first when a bar touches both
levels.

### 2. The bandit: which strategy, in which conditions

For each strategy in each combination of market regime and session, the
system keeps a running estimate of what it earns. This is a contextual bandit,
the reinforcement-learning core.

- An estimate for a context with little data borrows from the strategy's
  record in other contexts.
- Evidence fades with a 30-day half-life, so an edge that stops working is
  noticed.
- Real trades count fully. Hypothetical outcomes count half.
- Position size grows with confidence and with track record. Confidence from
  a handful of trades does not earn full size.

### 3. Calibration: is the classifier right?

Jev returns a probability. Whether that probability means anything in this
market is an empirical question, and the system answers it rather than
assuming.

Once 60 outcomes are graded, the system measures whether Jev's scores
separate winners from losers (AUC), and if so, corrects its probabilities to
match actual win rates.

**If Jev turns out to have no predictive power here, the dashboard will say
so**, and the system will stop relying on its probabilities. This was tested:
with a placeholder that returns arbitrary scores, the system correctly
reported an AUC of 0.51 and declined to trust it.

### 4. Similar cases: how Jev learns from experience

Jev judges the state it is given. To make it learn from this system's
history, that history is put in the state: for each new opportunity the most
similar past setups are retrieved, with their actual outcomes, and attached.
As history accumulates the same model makes better-informed calls.

### 5. Lessons

After each closed trade an LLM reviews it and records a lesson if there is
one worth keeping. Lessons are fed into later decisions.

Lessons are held to account. Each tracks the results of the trades it was
shown for, and one that keeps company with losing trades is retired.

### 5a. What the strategies can see

Every strategy, the classifier and the LLM read the same set of features at
each five-minute bar close. Alongside the usual indicators (moving averages,
ATR, RSI, ADX, Bollinger bands, VWAP, opening range, prior day and overnight
levels) the set carries the day's auction structure:

| Feature | Meaning |
|---|---|
| `poc`, `vah`, `val` | Yesterday's point of control and 70% value area, from a volume profile |
| `dev_poc`, `dev_vah`, `dev_val` | Today's, as it develops |
| `value_pos`, `open_vs_value` | Where price, and the regular-hours open, sit against yesterday's value |
| `accept_above`, `accept_below` | Consecutive closes outside value: acceptance rather than a probe |
| `ib_high`, `ib_low`, `ib_ext_up`, `ib_ext_down` | The first hour's initial balance, and how far the day has extended beyond it |
| `period_index`, `period_high`, `period_low`, `period_half_back`, `day_half_back`, `one_timeframing` | The 30-minute periods a market profile is drawn from (A at 08:30 through M at 14:30): the prior period's range and its half-back, the day's half-back, and how many periods in a row have held above or below the one before |
| `delta_ratio`, `delta_ratio_3` | Order flow: volume bought at the offer less volume sold at the bid, as a share of all volume, for the bar and the last three |
| `cvd_session`, `cvd_rth` | Cumulative delta since the 17:00 open and since the 08:30 open, in average bars of volume |

Order flow comes from the trade stream, counted per minute by the side that
crossed the spread (`src/market/flow.ts`). A minute's count is kept only if
the stream was up for all of it and the volume counted is within half of the
volume the bar reports; otherwise the bar has no flow at all. Bars built from
minutes carry flow only if every minute had it, and flow is stored apart
from the bars so rebuilding history never loses it. The gateway keeps no
history of it, so the flow features exist only from the day recording
began: a condition on them is false on older bars, and strategies that read
them are judged on forward results until enough has been recorded to
backtest them. Two of the bundled examples read them, as a demonstration
of the format.

Price history is kept per contract, as traded, with a table of rolls that
says which contract stood for each market from when, and by how much its
prices stand to the one before, as a ratio and as an offset
(`src/market/history.ts`). Reading a market's series brings each older
stretch to the current contract, in proportion by default, so the record
is continuous, never crosses zero, and today's prices are the real ones
orders go in at; a roll adds one row and rewrites no bar. The gateway serves about 60 days.
Years come from one import of the exchange's own record (see
[OPERATIONS.md](OPERATIONS.md#years-of-history)), which the gateway then
keeps current a bar at a time.

A market is named by its full-size contract and kept under that name
everywhere: `NQ` is the Nasdaq-100's prices, tests, signals and trades. An
`InstrumentSpec` is a market in one contract size: `symbol` is the market
(`NQ`) and `root` the contract (`NQ` or `MNQ`). The engine carries each
market in its smallest size, the unit trades are sized and judged in, and
the risk engine sends an order in the full-size contract when the budget
buys one. Orders, broker positions and Topstep's per-product rules go by
the root. Bitcoin and Ether are `BTC` and `ETH`, read from the full-size
contracts' record and traded in their micros, the only size Topstep
offers. The engine can cover every market the gateway offers, 36 in all
(`MARKETS` in `core/instruments.ts`); it watches only those you list in
`SYMBOLS`. A market that keeps shorter hours than the account, as
the grains and livestock do, carries them as `hours`; the risk checks, the
engine's entry gate and close-out, the shadow tracker and the backtester's
calendar all ask `sessionFor(rules, hours)` what that market allows.

Several of the bundled examples use these features, to show how a strategy
can refer to them. Like every strategy, they are untested hypotheses until
your own data says otherwise.

### 6. The research lab

Runs on a schedule (every 15 minutes by default, `LAB_INTERVAL_MINUTES`), including nights and weekends.

```
  candidate --backtest on seen and unseen data--> shadow
  shadow    --results on live data------------->  live
  live      --decay----------------------------> shadow
  shadow    --persistent losses---------------->  retired
```

New candidates come from three sources: variations of what is working, new
ideas from an LLM once a day if you set `AI_STRATEGY_IDEAS=true` (off by
default), and your own
ideas, written as rules by an LLM from your plain description and checked
by you. Your idea is judged by the same bar and forward-tested whatever its
backtest says; its variations are tried at once.

**On an evaluation or funded account, a strategy's setups become orders
only after its forward record on live data clears the bar.** A good
backtest is necessary and not sufficient. Clearing the bar is a statistical
test on hypothetical results; it is not proof that a strategy will make
money (see [DISCLAIMER](../DISCLAIMER.md#backtests-and-other-hypothetical-results)).

Strategies are data, not code. An LLM proposes a strategy as a JSON document
in a fixed format, which is validated before anything runs. No generated code
is ever executed.

## Which model does each job

This is measured, not chosen. The models named in `.env` are only where the
measurement starts.

### How

Every opportunity is followed to its outcome whether or not it was traded.
So every model can be asked the same question about the same opportunity and
graded on the same result.

1. Each opportunity the classifier passes is written out as a question, once.
2. The model currently in use answers, and its answer is acted on.
3. Every other model answers the identical question in the background. Their
   answers are recorded and never acted on.
4. When the outcome is known, every answer is graded. "Take" is worth the
   outcome. "Skip" is worth nothing.

Because all models face identical cases they are compared in pairs, case by
case. Two models that mostly agree differ only where they disagree, and that
is where the comparison gets its power.

### The rule

**Use the least expensive model that is statistically as good as the best
one. Change only on evidence.**

"As good as" is always measured against the best model, never against the
one currently in use. Otherwise quality could erode a step at a time, each
step inside the margin.

A model's own cost counts against it. It is converted into the same units as
its results and subtracted.

### Why an ordinary significance test would be wrong here

The evidence is re-examined every few cases. Check a fixed threshold often
enough and it will be crossed by chance. In testing, a rule that switched at
85% confidence changed between two *identical* models in 43% of runs, and
promoted a worse model twice in 60.

The system uses a mixture sequential probability ratio test instead. Its
error rate holds however often it is checked. At the default odds of 8 to 1,
the chance of ever acting on a difference that is not there is at most 1 in
8. In simulation it was about 1 in 20.

The price is patience. The odds reach 8 when a difference is about 2.8
standard errors from zero, against 1.6 for a one-off test.

### How long an answer takes

Cases needed before the evidence reaches 8 to 1, and trading days at 9
opportunities a day. Median of 300 simulated runs.

| The models give different answers on | Better by 0.05R | Better by 0.10R | Better by 0.20R |
|---|---|---|---|
| 10% of cases | 505 (56 days) | 150 (17 days) | 85 (9 days) |
| 25% of cases | 990 (110 days) | 300 (33 days) | 95 (11 days) |
| 50% of cases | 2,180 (242 days) | 585 (65 days) | 150 (17 days) |

**A large difference between models is found in about two weeks, or at once
from replayed history. A small one takes months.** That is a property of
trading outcomes, which are noisy, not of this system. Any method claiming to
rank models faster is reporting noise.

To show that a cheaper model is as good as a dearer one takes 185 cases when
they differ on 5% of answers, and 1,180 when they differ on 25%.

### Replaying history

Live trading produces about 9 graded decisions a day. Price history already
holds hundreds of opportunities whose outcomes are known, so on first start
the system rebuilds them and puts each to the classifier and to every model.

Every question is built only from what was knowable at the time. A case's
track record and its similar past setups come from cases that had already
resolved before it, and so is the calibration it is judged with: the
classifier's scores on the cases resolved before it, once there are enough
of them, and the raw thresholds until then. This is why the replay scores
everything first, which is cheap, and only then decides what the models see.

This gives a measured answer in the first few days, and also tells you
whether the classifier can separate winners from losers before any money is
at risk.

What a replay cannot reproduce:

- **News.** No headlines or calendar are attached to historical cases.
- **Lessons and briefings**, which did not exist yet.
- **Training data.** A model may have been trained on the period being
  replayed. It cannot look up a five-minute bar, and the questions carry no
  dates, but the risk is not zero. Set `ARENA_HISTORY_AFTER` to replay only
  recent history.

Live results are free of all three. The dashboard counts the two separately.

### Whether an LLM earns its place at all

Two rules that need no model are always measured next to the models: taking
every trade the classifier passes, and taking none. The model in use is
tested against both, after its own cost, by the same test and at the same
odds that a change of model requires. The dashboard states which of four
things the evidence shows:

| Finding | What it means |
|---|---|
| Better than both rules | The LLM is adding to the classifier |
| Worse than taking everything | The LLM is taking away from the classifier. Trade without it, or change the question it is asked |
| Worse than taking nothing | The opportunities themselves lose money. No choice of model will fix that |
| None of these | Not shown either way yet |

### The other jobs

| Job | How it is measured |
|---|---|
| Trade decisions | As above |
| Reviews of open positions | The same way. An early exit is worth the result at that moment, less what holding would have returned |
| Inventing strategies | By how many of each model's ideas survive testing. Only one model is asked a day, so models have to be tried to be measured |
| Reviews of closed trades | Cannot be graded by an outcome. Follows the model measured best at reviewing |
| Session briefings | Cannot be graded by an outcome. Follows the model in use for trade decisions. A briefing describes each market's condition from data (trending up, trending down or balanced); it is not a forecast |

Only the choice to take or skip is graded. A model's suggestions for managing
a trade are applied when its answer is acted on, but are not part of the
comparison.

### If a model stops answering

After three failures running it is left out, first for half an hour, then
for twice as long each time it is tried and fails, up to a day. The
best-measured other model stands in. Until models have been measured, that is
the next one in configured order.

### 7. Whether the account is the limit

Every opportunity is followed to its outcome whether or not it was taken,
so the opportunities the account's own limits turned away can be added up.
The Account tab shows, from those hypothetical outcomes, whether the
account's own limits were what turned setups away, and says so only on
enough cases. It is a measurement of the past, not a forecast.

## Not fooling itself

The hard part of automated strategy search is that testing enough variations
will always turn up some that look good by luck. The defenses:

| Defense | What it does |
|---|---|
| Unseen data | Every strategy is tested on data the search never saw |
| A rising bar | The significance required goes up with the number of experiments run |
| Forward test | Shadow trading on live data before any real trade |
| Lineage cap | At most two variations of one idea, so the pool holds different ideas |
| No repeats | The same rules are not tested twice within a month, so a repeat cannot raise the bar or pass by retrying |
| Lasting results | The history is cut into half-year stretches, at least four; a strategy must make money in three quarters of them, and in the most recent, so one lucky stretch cannot carry it and an edge that has gone does not pass |
| Recent trades weigh most | The test for luck weighs each trade by how recent it is, halving every year: years of history inform the verdict without outvoting the present |
| The other side | A strategy in play whose record is well below chance is faded: the same trigger, traded the other way, bred once as its own lineage |
| Order flow on its own days | A strategy that reads order flow is judged, and its record made, on the days flow was recorded rather than the years before |
| How often, for how much | Any strategy's record over the whole history, streamed on request (`src/learning/projection.ts`): trades a week, days it fired, dollars for one contract and one mini, drawdown, year by year, the last setups. A rare setup is said to be rare |
| The whole record, streamed | History is read a month at a time through every strategy a cycle tests (`BacktestRun` in `src/backtest/engine.ts`), so nine years cost a minute of processor time a cycle and a few megabytes of memory, never the record held whole |
| Scrambled prices | Some of each cycle's ideas are tested again on the same history with its order scrambled. Ideas that do no better on real prices than on these are finding luck |
| Pessimistic fills | No strategy can pass by depending on fills a real market would not give |
| Minimum hold | Strategies that hold under 15 minutes on average are rejected |
| Sequential testing | Models are compared by a test that stays valid however often it is checked |
| No hindsight in replays | Each replayed question uses only what had resolved before it |

Tested: on price data with no exploitable structure, the search admitted
fewer than 5% of what it tried.

## Accounts and firm rules

The firm rules the software applies are in `src/topstep/`: the rules as
numbers, where an account stands in the firm's program, exchange price
limits, and the replay that measures the choices left to you. They are
summarized in [COMPLIANCE](COMPLIANCE.md#using-it-with-a-prop-firm-account).

The **account desk** (`src/engine/accountDesk.ts`) owns which account is
traded. It:

- holds the list of accounts the engine may trade, and refuses any other
- keeps the account chosen on the dashboard and goes back to it on restart
- works out that account's rules, from the dashboard, then `.env` where it
  names that account, then the account's own name
- keeps each account's balance, loss limit, trades and daily results apart,
  so a Combine's record is not mixed with a funded account's
- records payouts, and recognizes one from the balance on a live account

What is learned is not kept apart. A strategy's record, the classifier's
calibration and the lessons carry from one account to the next, because they
are about markets, not accounts.

## Limits and checks

| Situation | What happens |
|---|---|
| No account on the allowed list | Nothing is traded |
| An account that is not on the list | Cannot be selected or traded |
| No account selected | Nothing is traded. Opportunities are still followed, so learning goes on |
| Several accounts listed, none chosen | The engine does not choose for itself |
| Price within 2.5% of an exchange limit | No new trades in that product, and any open position in it is closed |
| A position is too large to carry into a release | It is closed before the release |
| Closing would pass the Combine | The position is closed |
| AI unreachable or over budget | No new trades. Open positions keep their stops |
| Engine crashes | Stops and targets rest at the broker, not in the engine |
| Engine restarts | Open trades and risk state are restored |
| A stop cannot be placed or confirmed | The position is closed immediately |
| An order request times out | The account is checked before anything is resent, so a position is never doubled |
| Broker poll fails | Treated as unknown, not as flat |
| Price moved while the LLM was thinking | The trade is skipped |
| Daily loss budget reached | Flatten, halt until the next session |
| Cushion down to 25% of the loss limit | Flatten, halt until resumed by hand |
| 10 minutes before the daily close | Everything is flattened |
| VPN detected in live mode | Live orders are refused |

## Layout

```
src/
  core/           types, config, clock, Central Time sessions, instruments
  features/       indicators and the per-bar feature engine
  strategies/     the strategy format, bundled examples, mutation
  backtest/       backtester, metrics, the shared exit simulation
  topstep/        the firm's rules, the program's stages, payouts, price
                  limits, and the replay that measures payout choices
  risk/           the risk engine
  clients/
    projectx/     ProjectX Gateway REST and realtime client
    openrouter/   Jev and LLM client, cost ledger, budgets
  intelligence/   the Jev gate, the LLM review, news
  execution/      paper broker, live broker, trade manager, and the
                  read-only directory of your accounts
  learning/       bandit, calibration, lessons, shadow tracker, lab,
                  model arena, AI backtest
  market/         feeds, bar aggregation, contract resolution
  engine/         the orchestrator, the account desk, runtime, compliance
                  checks
  server/         API and dashboard
  storage/        SQLite schema and journal
```

One SQLite file, `data/market-ai.db`, holds everything. Simulated runs use
`data/simulation.db` so they can never be mixed with real results.
