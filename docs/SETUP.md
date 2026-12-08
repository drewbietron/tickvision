# Setting it up

This takes about fifteen minutes. If you use Claude Code, open it in this
folder and say **"set this up for me"**: it follows these same steps and
tells you when it needs you. You can also do it yourself, below.

Read the [DISCLAIMER](../DISCLAIMER.md) first. This is software, not
advice, and it can lose money.

## Try it first, for free

You can look around with made-up prices before you sign up for anything:

```bash
bun install
bun run demo      # then open http://127.0.0.1:4317
```

No keys, no cost, nothing sent anywhere.

## What you need for real prices

- **Your own computer to trade from**: a Mac, Linux, or Windows through
  WSL. Firms such as Topstep forbid trading from a cloud server, VPS or VPN
  and take back profits made that way, so this runs on your own computer and
  nowhere else. Starting it at login is Mac-only for now; elsewhere run
  `bun run start` in a terminal you leave open.
- **A broker account with API access.** Today that means an account that
  uses the ProjectX Gateway API, such as Topstep through TopstepX, with the
  **ProjectX API add-on** turned on. In TopstepX open Settings, then the API
  tab. If clicking **Add API Key** says "User lacks subscription", the
  add-on is not on yet: subscribe on the ProjectX dashboard (a paid
  subscription; check the current price), then click **Link** on that same
  API tab so it is tied to your TopstepX login.
- **An OpenRouter account** with some credit, at openrouter.ai. It pays for
  the AI review; you set the spending limit.
- **Your own strategy ideas.** It ships with no strategies turned on. You
  describe or write your own on the dashboard's Edge view. Bundled examples
  exist to show the format; they are off unless you turn them on.

## Install

Open the Terminal app and paste this. It installs Bun (which runs the
engine) if you don't have it, downloads Tick Vision into `~/tickvision`
and installs its packages. It asks for no keys and starts nothing
([the script](../site/install.sh)):

```bash
curl -fsSL https://tickvision.com/install.sh | bash
```

If it says Bun was just installed, close Terminal and open it again. Then:

```bash
cd ~/tickvision && bun run setup
```

<details><summary>Or do it by hand</summary>

```bash
curl -fsSL https://bun.sh/install | bash      # then reopen Terminal
git clone https://github.com/drewbietron/tickvision ~/tickvision
cd ~/tickvision && bun install && bun run setup
```

</details>

`bun run setup` goes through five steps and explains each. Nothing is
chosen for you.

1. **Topstep.** It asks for your TopstepX username, then for an API key.
   In TopstepX: Settings → API → **Add API Key** → the eye icon → the copy
   icon. Paste it into Terminal; it is not shown as you paste. It logs in
   once to check the key, and saves it only if that works.

   It then lists the accounts on your login, with their ids, and asks which
   ones it may touch. **Type only the ids of accounts you want it to trade,
   and leave out any you trade by hand.** It never touches an account you
   leave out.
2. **OpenRouter.** Make a key at openrouter.ai/settings/keys, give it a
   monthly limit, and paste it in.
3. **Your choices.**
   - **Markets.** It prints the markets available and asks which to watch.
     There is no default.
   - **Example strategies** (y/N). Bundled examples that show the strategy
     format. Off unless you say yes. They are not recommendations.
   - **AI strategy ideas** (y/N). Whether the research lab may ask your AI
     model for new ideas to test. Off unless you say yes.
   - **Real orders.** Press Enter to keep simulated fills on real prices
     (nothing is sent to your broker). Type `live` only when you want real
     orders, after reading [COMPLIANCE](COMPLIANCE.md#before-you-send-real-orders).
4. **Checks.** It runs `bun run doctor`, which tests every connection and
   the firm rules it applies.
5. **Start.** It starts the engine in the background and at every login.

When it finishes, open **http://127.0.0.1:4317** in your browser. That is
the dashboard.

## When the broker stops connecting

If the dashboard says "Feed disconnected" and "Broker disconnected", or
`bun run doctor` says "invalid credentials", the API key has stopped
working. That usually means the API subscription lapsed or the key was
deleted.

1. In TopstepX: Settings → API. Make sure the add-on is active, then
   **Add API Key** → eye icon → copy icon.
2. In Terminal, in the tickvision folder: `bun run connect --clipboard`

That's all. It reads the key from what you just copied, checks it, saves
it, clears it from the clipboard, and restarts the engine.

## Changing which accounts it trades

```bash
bun run connect --keep-key
```

This shows the accounts and asks again which ones it may trade. To set them
without the question, use `bun run connect --keep-key --allow ID,ID`.

## Switching between simulated and real orders

In `.env`, `TRADING_MODE=paper` (the default) keeps every fill simulated;
`TRADING_MODE=live` sends real orders to the accounts you allowed. Restart
the engine after changing it:

```bash
bash scripts/service.sh restart
```

## Other things you may want

| | |
|---|---|
| `bun run doctor` | Checks everything and says what is wrong |
| `bun run openrouter --clipboard` | Puts in a new OpenRouter key you just copied |
| `bun run service:status` | Whether the engine is running |
| `bun run service:logs` | What it is doing, live |
| `bun run service:uninstall` | Stops it and stops it starting at login |
| `bun run demo` | Runs on made-up prices with no AI and no cost, to look around |

Before sending real orders to any account, read
[COMPLIANCE](COMPLIANCE.md) and your firm's current terms. Nothing in this
repository is evidence that any strategy makes money.
