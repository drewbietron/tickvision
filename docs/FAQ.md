# FAQ

### Is this financial advice?

No. It is software that tests and runs the rules you give it. It does not
tell you what to trade, sends no signals, and knows nothing about you. The
AI review checks setups your own strategies found against those
strategies' rules; the console describes what the engine sees and is told
never to suggest trades. See the [DISCLAIMER](../DISCLAIMER.md).

### Does it come with strategies?

Not turned on. The code includes some example strategies so you can see
the strategy format and try the software; they load only if you set
`EXAMPLE_STRATEGIES=true`, and they are not recommendations. You bring your
own ideas: describe one in plain words on the dashboard's Edge view, check
the rules it is written as, and test it.

### Will it pass my prop firm evaluation?

Nobody can promise that, and this software does not. Most people who
attempt an evaluation do not pass. A strategy that passes the backtest and
forward tests here has passed statistical tests on hypothetical results;
that is not proof it will make money, and many such strategies do not.

### Does a good backtest mean a strategy works?

No. Backtests are hypothetical and designed with hindsight. The software
holds data back, raises its bar with every experiment, tests on scrambled
prices and forward-tests on live prices to reduce the chance of fooling
itself, but it cannot remove it.

### Can I run it on a VPS or in the cloud?

No. Firms such as Topstep prohibit trading from a VPS, VPN or remote
server, and the stated penalty includes forfeiting profits. It is built to
run on your own computer, and refuses to send live orders while it detects a
VPN.

### Can my friends and I run the same strategy?

Check your firm's terms first. Topstep's Terms of Use prohibit trading in
concert with others, including performing the same strategy as other
traders. Choose and run your own strategies on your own accounts.

### Where do my keys and data go?

Nowhere but your computer. Keys are kept in `.env`, data and logs in
`data/` and `logs/`, all ignored by git. The software talks only to the
services you configure: your broker's API, OpenRouter for AI calls, public
news feeds, and Databento if you buy history. The authors run no server
and receive nothing.

### Does it send real orders?

Only if you set `TRADING_MODE=live`. The default is simulated fills on real
prices. Even in live mode it trades only the accounts you list, and never
a Live Funded account.

### What does it cost?

The software is free. You pay your broker or firm, OpenRouter for AI calls
(you set the limit), and Databento if you buy history. See
[COSTS](COSTS.md).

### Is it affiliated with Topstep or ProjectX?

No. It is an independent open-source project that can connect to accounts
through the ProjectX Gateway API. It is not affiliated with, endorsed by or
sponsored by Topstep, ProjectX, Databento, OpenRouter or any model provider.

### What if it loses money or breaks a rule?

That risk is yours. The software is provided as is, without warranty
([LICENSE](../LICENSE)). Run it on simulated fills first, watch it, and
read [COMPLIANCE](COMPLIANCE.md) before sending real orders.
