# What it costs to run

**Estimated: about $27 a month for AI while models are being compared,
plus a one-time $15 to replay history, plus your broker's API
subscription.** Once the comparison settles, between $11 and $18 a month
depending on which model is used. These are estimates; your own use, model
prices and settings decide the real figure, and the dashboard's AI costs
view shows it.

What each call costs was measured against the real service on 2026-09-29.
How many calls there are in a month still comes from a simulated run.

## Monthly total

| | Monthly |
|---|---|
| AI, typical volume, while comparing models | **$27.49** |
| Broker API subscription (TopstepX, when last checked) | about $29 a month; check the firm's current price |
| Electricity, a Mac running continuously | about $1 to $4 |
| News and economic calendar | $0 (public feeds) |
| Market data | $0 (included with the API) |
| **Total** | **about $57 to $61** |

One-time, in the first few days: **$14.95** to replay history.

This is on top of any evaluation or account fees you pay your firm.

Trading fees are separate and are not a cash cost on a Combine or Express
Funded account: they come out of the account's simulated balance. Expect
$1.22 to $1.92 per contract per round turn on micros, and $2.82 on Micro
Bitcoin.

## How often the AI is called

The bot runs around the clock, but the LLM does not. Nothing calls it on a
timer. It is called when a setup appears and survives the classifier.

Per trading day, with 5 instruments:

| Stage | Per day | Uses |
|---|---|---|
| Strategy checks by the scouts | about 21,000 | No AI. Ordinary code |
| Opportunities found and scored | 42 | Jev |
| Headlines scored | about 250 | Jev |
| Open positions checked | 5 | Jev |
| Opportunities passed to the LLM | about 10 | LLM, once per model compared |
| Doubtful positions reviewed | 2 | LLM, once per model compared |
| Closed trades reviewed | 1 | LLM |
| Session briefings | 2 | LLM |
| New strategy ideas | 1 | LLM |
| Trades placed | 1 to 2 | |

**Jev makes about 300 calls a day.** The model in use makes about 15. While
five models are being compared, each of the 10 opportunities goes to all
five, which brings LLM calls to about 60 a day.


## Which model is used is measured

The models named in `.env` are where measurement starts, not a decision. See
[ARCHITECTURE.md](ARCHITECTURE.md#which-model-does-each-job).

Putting one opportunity to all five models costs $0.100. Measured:

| Model | One decision | Time to answer |
|---|---|---|
| Claude Fable 5.1 | $0.0553 | 12.7 s |
| Claude Opus 5.5 | $0.0197 | 9.0 s |
| Claude Sonnet 5.5 | $0.0108 | 8.1 s |
| GPT-5.6 Sol | $0.0089 | 6.6 s |
| Gemini 3.8 Flash | $0.0048 | 8.5 s |

**Measuring costs about $8.73 a month more than using Fable 5.1 alone.**

## Where the money goes

Typical volume, per month, while comparing.

| Job | Monthly |
|---|---|
| Jev: scoring opportunities, headlines and positions | $0.09 |
| Trade decisions by the model in use | $10.34 |
| Trade decisions by the models being compared | $11.62 |
| Position reviews, all models | $0.56 |
| Reviews of closed trades | $0.26 |
| Session briefings | $2.63 |
| Inventing strategies | $1.98 |
| **Total** | **$27.49** |

By volume:

| | Quiet | Typical | Busy |
|---|---|---|---|
| While comparing | $16.05 | **$27.49** | $96.12 |

- **Quiet**: 5 instruments, the classifier passes 10% of opportunities
- **Typical**: 5 instruments, the classifier passes about 20%
- **Busy**: 8 instruments, the classifier passes 40%

The busy figure is above the default monthly limit of $75, at which the
engine stops calling the AI and stops opening trades. Raise
`AI_MONTHLY_BUDGET_USD`, or compare fewer models, before running that way.

## Once the comparison settles

A model that is clearly behind is set aside and asked about only one
opportunity in five, so it can come back if it improves. Typical volume:

| If the model in use turns out to be | Monthly |
|---|---|
| Claude Fable 5.1 | $17.91 |
| Claude Sonnet 5.5 | $11.93 |
| Gemini 3.8 Flash | $11.12 |

Which of these it will be is not known. That is what is being measured.

## Replaying history

A one-time cost in the first few days. It spends no more than 70% of the
daily AI budget, so at the default of $5 a day it takes about five days.

| Opportunities put to every model | Cost |
|---|---|
| 150 (default) | $14.95 |
| 300 | $29.90 |
| 500 | $49.84 |
| 1,000 | $99.67 |

More cases find smaller differences between models. See the timing table in
[ARCHITECTURE.md](ARCHITECTURE.md#how-long-an-answer-takes). Set the number
with `ARENA_HISTORY_CASES`, or run `bun run ai-backtest --cases 500 --budget 40`.

## What Jev saves

One Fable decision costs about 1,600 times what one Jev score costs. If an
LLM did the screening instead, every opportunity would go to it, not one in
five. With Fable 5.1 alone that would be about $55 a month against $19: a
saving of 66%.

The saving in dollars is modest because the volume is modest. The scouts are
ordinary code and cost nothing, so only about 36 opportunities a day reach any
AI at all. Jev's larger contributions are not on this page:

- **Speed.** A score comes back in a fraction of a second. An LLM decision
  takes several seconds, during which price moves.
- **Learning data.** Because a score costs almost nothing, every opportunity
  is scored, including the ones that cannot be traded. That is what lets the
  system measure whether the classifier is any good.
- **A number, not an opinion.** Jev returns a probability, which can be
  checked against outcomes and corrected. An LLM's confidence cannot be
  checked the same way.

## How these numbers were produced

Be clear about what is measured and what is assumed.

**Measured against the real service, 2026-09-29.** What one call of each
kind costs, on each model, using the requests the engine itself sends:

| Job | Model | One call |
|---|---|---|
| Scoring an opportunity | Jev 1.13 | $0.000034, in 0.2 s |
| Trade decision | the five above | $0.0048 to $0.0553 |
| Position review | Opus, Sonnet, Flash, GPT-5.6 Luna | $0.0114, $0.0070, $0.0034, $0.0003 |
| Review of a closed trade | Opus 5.5 | $0.0104 |
| Session briefing | Fable 5.1 | $0.0606 |
| Inventing three strategies | Fable, Opus, GPT-5.6 Sol, Flash | $0.1718, $0.0507, $0.0225, $0.0192 |

These came in about 30% above the estimates made before the service could
be reached. The requests are longer in tokens than their length in
characters suggested, and Gemini and GPT spend tokens reasoning before they
answer.

**Measured in a simulated run.** How many calls there are: 5 simulated
trading days, 5 instruments, 17 strategies, synthetic prices. It found 42
opportunities a day.

**Taken from published prices.** Per-token prices are from OpenRouter's model
list, and were confirmed against it on 2026-09-29:

| Model | Input, per million tokens | Output |
|---|---|---|
| typesafe/jev-1.13 | $0.042 | free |
| anthropic/claude-fable-5.1 | $10.00 | $50.00 |
| anthropic/claude-opus-5.5 | $4.00 | $20.00 |
| anthropic/claude-sonnet-5.5 | $2.00 | $10.00 |
| openai/gpt-5.6-sol | $2.00 | $10.00 |
| google/gemini-3.8-flash | $0.75 | $3.75 |
| openai/gpt-5.6-luna | $0.20 | $1.20 |

**Still assumed.**

1. **How many opportunities Jev passes.** The simulated run used a
   placeholder that passed 21%. This is the largest uncertainty, which is
   why the table gives a range.
2. **How many opportunities real markets produce.** Bitcoin in particular
   moves more than the synthetic prices do, and may produce more.
3. **How many headlines arrive.** Assumed 250 a day.

**Once the system is running on real data the AI costs tab replaces all of
this with actual figures,** including a projection from the last 7 days.

## Spending limits

The engine cannot run up a surprise bill. Two limits are enforced before
every call:

```bash
AI_DAILY_BUDGET_USD=5
AI_MONTHLY_BUDGET_USD=75
```

At either limit the engine stops calling the AI and stops opening trades.
Open positions keep their stops at the broker. It resumes when the day or
month turns over.

Comparing models and replaying history stop earlier, at 70% of the daily
limit (`ARENA_BUDGET_SHARE`), so that measuring can never use up the budget
the model in use needs for real decisions.

The defaults are far above expected spending. They are a backstop against a
fault, not a target.

Create a separate OpenRouter key for this software with its own monthly
limit, set at openrouter.ai/settings/keys. A key shared with other work can
be used up by that work, and its limit is not a limit on this software.

During an outage the engine backs off rather than retrying every request: it
pauses for a minute after three failures and doubles the pause up to ten
minutes.
