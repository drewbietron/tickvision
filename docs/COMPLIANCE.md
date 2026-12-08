# Rules you are responsible for

Tick Vision can send orders to an account through the ProjectX Gateway API.
Its account rules are written for Topstep's programs, which use that API.
This page summarizes the firm rules that matter most for automated trading,
and says which ones the software checks.

> **Read the firm's own pages.** This is a summary, read from Topstep's
> published help pages on 2026-09-29; the API Access page and Terms of Use
> were read again on 2026-12-07. Firms change their rules without notice, and a summary can
> miss a clause. The firm's current terms always win. This page is not
> legal advice. See [DISCLAIMER](../DISCLAIMER.md).
>
> Tick Vision is independent. It is not affiliated with, endorsed by or
> sponsored by Topstep or ProjectX.

Sources, at help.topstep.com unless noted:

- [TopstepX API Access](https://help.topstep.com/en/articles/11187768-topstepx-api-access)
- [Express Funded Account Parameters](https://help.topstep.com/en/articles/8284215-express-funded-account-parameters)
- [Prohibited Trading Strategies](https://help.topstep.com/en/articles/10305426-prohibited-trading-strategies-at-topstep)
- [Prohibited Conduct](https://help.topstep.com/en/articles/10296582-prohibited-conduct)
- [Understanding Hedging](https://help.topstep.com/en/articles/13747047-understanding-hedging)
- [Topstep Payout Policy](https://help.topstep.com/en/articles/8284233-topstep-payout-policy)
- [Terms of Use](https://www.topstep.com/terms-of-use) (topstep.com)

## What the firm says about automation

| Question | The firm's wording, in short | Source |
|---|---|---|
| Is automation allowed? | Yes, with conditions. The firm won't help set it up or cover malfunctions | Express Funded Account Parameters |
| Which accounts? | Trading Combine, Express Funded, Practice. Not Live Funded accounts | TopstepX API Access |
| Where may it run? | Only on your personal device. VPS, VPN and remote servers are prohibited | TopstepX API Access; Terms of Use §28 |
| May a server do anything? | Research, backtesting, data storage, logging and read-only dashboards. Not placing, changing or cancelling orders | TopstepX API Access |
| Are errors reversed? | No. Orders sent through the API are final | TopstepX API Access |
| Your API key | Never share it or put it in a public repository | TopstepX API Access |
| What can happen if rules are broken? | Warning, a trading day removed, reset, closure, or a payout delayed or denied | Prohibited Conduct |

## The rules most likely to matter

### Your own device, no VPN

Running anywhere but your own computer, or with a VPN on, breaks the rules,
and the stated penalty includes forfeiting profits.

What the software checks:

- It runs on your own computer. There is no hosted version.
- In live mode it looks for a VPN every minute and refuses live orders while
  one is found. On macOS it checks two ways (VPN services macOS reports as
  connected, and a default route through a tunnel interface); on Linux, the
  default route; under WSL, also the network adapters Windows has up.
- It refuses to start in live mode on anything that looks like a server.

What you do: never run it on a VPS or cloud host, and turn off any VPN,
including always-on corporate VPNs and privacy relays.

### No coordinated trading

The Terms of Use (§27) prohibit trading in concert with other people,
including performing the same trading strategy as other traders at the
same time, and trading on behalf of others.

What this means for you: choose and write your own strategies. Do not run
a copy of someone else's setup in coordination with them, and do not let
anyone else operate your account or use your key. The software ships no
strategies turned on, sends no signals, and trades only the accounts you
list.

### No exploiting the simulator

Evaluation and funded accounts trade in a simulation, and the firm
prohibits using it "to gain an unfair edge". Its examples include scalping
algorithms that rely on unrealistic fills, hundreds of rapid trades,
tight brackets or auto-breakeven used for favorable fills, and trades held
for seconds. Profiting this way can cost withdrawals on every account you
hold with the firm (Terms of Use §27).

What the software does, by default:

| Rule in the code | Default | Setting |
|---|---|---|
| Signals are checked once per closed 5-minute bar, never on ticks | fixed | |
| Minimum stop distance | half an ATR, and a per-market floor | `minStopTicks` |
| Breakeven stop no earlier than | +1R | fixed |
| Trades per day | no cap | `MAX_TRADES_PER_DAY` (0 is none) |
| Minutes between entries | 5 | `MIN_MINUTES_BETWEEN_ENTRIES` |
| A strategy is rejected if its average hold is under | 3 bars (15 minutes) | `MIN_AVG_HOLD_BARS` |
| Backtests and simulated fills assume | 1 tick of slippage on every market and stop fill; a target fills only when price trades through it | |

### Software and AI

The Terms of Use (§27) prohibit using software, AI, ultra-high speed or
mass data entry that "might manipulate, abuse, or give User an unfair
advantage", and the firm alone decides whether a rule was kept. Read in
context this targets abuse, and the same firm sells API access for
automated trading, but the wording is broad. Decide for yourself whether
your use is within it. `bun run report` writes a record of every trade and
the reason it was taken.

### News

Prohibited: purposefully trading full maximum position size into a
scheduled major news event.

What the software does:

- No new entries from 10 minutes before to 10 minutes after a high-impact
  US release. The window cannot be set narrower than the firm's own for CPI.
- Within 30 minutes of one, exposure is capped at half the account's limit,
  and a larger position is closed before the release.
- Around CPI, full-size contracts are not held and micros are capped at
  the firm's limit for the account size.
- If the economic calendar cannot be loaded, it assumes a release at the
  usual release times (07:30, 09:00 and 13:00 Central).

### Opposite positions across your accounts

The firm prohibits holding opposite positions in the same or related
markets across your accounts at once.

**The software does not check this by default.** It trades only its own
accounts and does not read the others. With `CROSS_ACCOUNT_GUARD=true` it
reads the positions of your other accounts on the same login before every
order, refuses a trade that would be opposite to one, and closes its own
position if another account moves opposite to it. It never trades those
accounts.

### Other rules and how they are handled

| Rule | How it is handled |
|---|---|
| Flat by 3:10 PM Central | No entries after 2:45 PM; everything is closed at 3:00 PM. The close cannot be set later than 3:10 |
| No position over a weekend or holiday | Same |
| Maximum Loss Limit | Tracked in real time, open losses included. The engine halts and closes everything with 25% of the limit still left |
| Position limits, and the scaling plan on funded accounts | Checked before every order, with the engine's own lower cap on top |
| Temporary limits on volatile products | Checked per product. See [below](#temporary-product-limits) |
| Micro Bitcoin and Micro Ether count as a full contract | Counted that way |
| Consistency rules | The engine stops for the day before one day's profit can become too large a share |
| No position within 2% of an exchange price limit | No entry, and open positions closed, 2.5% short of the limit |
| An account idle for 30 days may be closed | The dashboard warns after 20 |

## The accounts the software may trade

A login can hold several accounts. The software may trade only those you
list, by id:

```bash
TOPSTEP_ALLOWED_ACCOUNTS=1234567            # one account
TOPSTEP_ALLOWED_ACCOUNTS=1234567,2345678    # or several
```

`bun run connect --keep-key` shows the ids and asks which ones to allow.
Leave out every account you trade by hand. Of those listed, it trades one
at a time, chosen on the dashboard.

How this is enforced:

- **An account that is not listed cannot be selected or traded.** The check
  is made where the account is chosen and again in the code that sends
  orders.
- **With an empty list it trades nothing.**
- **The list is set in `.env` and nowhere else.** The dashboard chooses
  among the accounts listed and cannot add to them.
- **`TOPSTEP_ACCOUNT_ID` does not give permission.** It only says which
  listed account to start on.
- **Every request names its account,** so nothing lands on another by
  default.
- **With more than one account listed it never chooses for itself.**
- **It cannot change account while it holds a position.**
- **It cancels and closes only on the account selected.**
- **It does not read other accounts' positions, orders or trades** unless
  `CROSS_ACCOUNT_GUARD=true`. It sees their names and balances, because the
  API returns every account in one list.
- **Live Funded accounts are refused,** listed or not. The API does not
  work there.

These are covered by tests in `src/execution/accounts.test.ts` and
`src/engine/accountDesk.test.ts`.

## Using it with a prop firm account

What follows is how Topstep's programs worked when last checked. It is here
so the software's behavior makes sense. It is not a plan, and it is not a
reason to buy an evaluation. Check the firm's current pages before relying
on any figure.

### The stages

| Stage | What it is | Can the software trade it? |
|---|---|---|
| Trading Combine | An evaluation in a simulated account. Monthly fee | Yes, if you list it |
| Express Funded Account | A simulated account on which the firm may pay you | Yes, if you list it |
| Live Funded Account | Real capital, at the firm's invitation | **No.** The API does not work there |
| Practice | A simulated account for practice | Yes, if you list it |

### Trading Combine

| | $50K | $100K | $150K |
|---|---|---|---|
| Profit target | $3,000 | $6,000 | $9,000 |
| Maximum Loss Limit | $2,000 | $3,000 | $4,500 |
| Position limit | 5 contracts | 10 | 15 |

- The balance, open losses included, must never touch the Maximum Loss
  Limit. The limit trails the end-of-day balance up, never down, and stops
  at the starting balance.
- The best day may be at most 55% of the profit target. A larger best day
  raises the target. A Combine cannot be passed in one day.

What the software does on a Combine:

| | |
|---|---|
| Stops trading the account once the target is reached | No further risk is taken on a passed account |
| Closes an open position if closing it would reach the target | The same reason |
| Stops for the day at 80% of the best-day limit | So one day does not raise the target |
| Halts and closes everything with 25% of the loss limit left | So the limit is not touched |

**Most people who attempt an evaluation do not pass.** Nothing in this
software changes that, and nothing in it says a strategy will pass.

### Express Funded Account

- The balance starts at $0, and the Maximum Loss Limit that far below it
  (−$2,000 on a $50K account). It trails the balance up to $0. Hitting it
  closes the account for good.
- Position limits rise with the balance, from the next session:

| Balance | $50K | $100K | $150K |
|---|---|---|---|
| Below $1,500 | 2 | 3 | 3 |
| $1,500 to $2,000 | 3 | 4 | 4 |
| $2,000 to $3,000 | 5 | 5 | 5 |
| $3,000 to $4,500 | 5 | 10 | 10 |
| Above $4,500 | 5 | 10 | 15 |

- Payouts follow one of two paths, chosen at activation and not changeable:

| | Standard | Consistency |
|---|---|---|
| To qualify | 5 days of $150 or more | 3 days with a trade, best day at most 40% of net profit |
| Most per request, $50K | $2,000 | $3,000 |
| Most per request, $100K | $3,000 | $4,000 |
| Most per request, $150K | $5,000 | $6,000 |

  A request may not exceed half the balance, and after a payout the loss
  limit moves to $0 permanently.

What the software does on a funded account:

| | |
|---|---|
| Applies the scaling plan | Position limits are taken from the balance at the start of the session |
| On the Standard path | Once a day is $50 past the $150 mark, only what is above $150 is put at risk |
| On the Consistency path | Stops for the day before one day can be too large a share |
| Records a payout | Money that leaves while nothing is open is recorded as a payout, not a loss |

**It cannot request a payout.** Requests are made by you, on the firm's
site. The dashboard shows what a replay of the account's own daily record
would have paid under different choices. Those figures are hypothetical
(see [DISCLAIMER](../DISCLAIMER.md#backtests-and-other-hypothetical-results)).

### Live Funded Account

The firm decides when to offer one, and the alternative offered is to
close the Express Funded Account. The API does not work on Live accounts,
so the software cannot trade one.

### Temporary product limits

Firms set temporary limits on volatile products and change them without
notice. When last checked, Crude Oil and Gold were limited to 3, 6 or 9
contracts (30, 60 or 90 micros) by account size. Set what is in force now:

```bash
TOPSTEP_PRODUCT_LIMITS=MCL:30,MGC:30     # or "none" when they are lifted
```

### Exchange price limits

| Products | Limit | The software stands aside at |
|---|---|---|
| Stock index futures | 7% from the prior settlement | 4.5% |
| Crude, gold, Bitcoin | 10% within any 60 minutes | a 7.5% range in the last hour |

The prior settlement is estimated from stored prices; the API does not
report it.

## If you want a person in the loop

```bash
AUTONOMY=approve
```

The engine still tests and reviews, but stops at each trade and shows it on
the dashboard with the entry, stop, target, size, dollars at risk and the
written reason. You approve or reject. An unanswered offer expires after
three minutes, and an approved trade is rechecked before it is sent.

```bash
REQUIRE_DAILY_ARM=true    # live trading stays off each day until you arm it
```

## Before you send real orders

- [ ] You have read the [DISCLAIMER](../DISCLAIMER.md) and your firm's
      current terms
- [ ] `bun run doctor` passes every check
- [ ] It has run on simulated fills (`TRADING_MODE=paper`, the default) on
      real prices for at least two weeks, and you have watched it
- [ ] The strategies running are ones you chose and understand
- [ ] `TOPSTEP_ALLOWED_ACCOUNTS` lists the accounts it may trade, and no
      others
- [ ] The right account is selected on the dashboard, and the Account tab
      shows its kind, size and payout path correctly
- [ ] The Maximum Loss Limit level on the Account tab matches the firm's
      dashboard
- [ ] The temporary product limits match those in force
- [ ] "Auto OCO Brackets" is enabled in TopstepX for each account it trades
- [ ] `bun run order-test` has passed on a Practice account. See
      [OPERATIONS](OPERATIONS.md#the-order-test)
- [ ] No VPN is running, and none starts automatically
- [ ] You do not trade the same contracts by hand on the same account
- [ ] Only then: `TRADING_MODE=live`
