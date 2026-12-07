/*
 * Tick Vision dashboard.
 *
 * Reads the engine's JSON API on a timer and renders it. All text is set
 * with textContent: strategy names, headlines and model output are data,
 * never markup.
 */

import { HYPOTHETICAL_NOTICE } from "../hypothetical.js";
import {
  columnChart,
  dataTable,
  el,
  intervalChart,
  lineChart,
  reliabilityChart,
  stageBars,
} from "/classic/charts.js";

let TOKEN = document.querySelector('meta[name="control-token"]')?.content ?? "";
const CT = "America/Chicago";
const $ = (id) => document.getElementById(id);

const ui = {
  tab: "overview",
  symbol: null,
  filter: "all",
  tables: {},
  state: null,
  extra: {},
  priceChart: null,
  candles: null,
  priceLines: [],
  lastBarsKey: "",
};

// ------------------------------------------------------------------ formatting

const usd0 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const usd2 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2 });
const usd4 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 4 });
const num = new Intl.NumberFormat("en-US");

const has = (v) => v !== null && v !== undefined && Number.isFinite(v);
// Intl writes a negative amount with a hyphen; everything else here uses a minus sign.
const money = (v, f = usd0) => (has(v) ? f.format(v).replace(/^-/, "−") : "—");
// A value that rounds to zero is shown as zero: no sign, and no gain or loss color.
const sign = (v, text) => (!/[1-9]/.test(text) ? "" : v > 0 ? "+" : "−");
const signed = (v, f = usd2) => {
  if (!has(v)) return "—";
  const text = f.format(Math.abs(v));
  return sign(v, text) + text;
};
const pct = (v, d = 0) => (has(v) ? `${(v * 100).toFixed(d)}%` : "—");
const rMult = (v) => {
  if (!has(v)) return "—";
  const text = Math.abs(v).toFixed(2);
  return `${sign(v, text)}${text}R`;
};
const price = (v) => (has(v) ? num.format(Number(v.toFixed(2))) : "—");
// A classifier call costs a few thousandths of a cent, which must not print as $0.00.
const cost = (v) => {
  if (!has(v)) return "—";
  const a = Math.abs(v);
  if (a === 0) return "$0.00";
  if (a < 0.01) return `$${Number(a.toPrecision(2)).toFixed(Math.min(8, Math.max(4, 1 - Math.floor(Math.log10(a)))))}`;
  return a < 1 ? usd4.format(v) : usd2.format(v);
};
// What prints as 0.00 is colored as zero.
const tone = (v) => (!has(v) || Math.abs(v) < 0.005 ? "" : v > 0 ? "gain" : "loss");

const timeFmt = new Intl.DateTimeFormat("en-US", { timeZone: CT, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const dayFmt = new Intl.DateTimeFormat("en-US", { timeZone: CT, month: "short", day: "numeric" });
const fullFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: CT, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const clockFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: CT, weekday: "short", month: "short", day: "numeric",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
const hm = (t) => (has(t) ? timeFmt.format(t) : "—");
const stamp = (t) => (has(t) ? fullFmt.format(t) : "—");

function duration(ms) {
  if (!has(ms)) return "—";
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

const words = (s) => String(s ?? "").replaceAll("_", " ");

/** Offset that turns a UTC instant into Central wall-clock time. */
function ctOffset(t) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: CT, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(t));
  const g = (k) => Number(parts.find((p) => p.type === k)?.value ?? 0);
  return Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second")) - Math.floor(t / 1000) * 1000;
}

// ------------------------------------------------------------------ transport

async function get(path) {
  const res = await fetch(path, { cache: "no-store" });
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return res.json();
}

async function post(path, body) {
  const send = () =>
    fetch(path, {
      method: "POST",
      headers: {
        "X-Control-Token": TOKEN,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  let res = await send();
  if (res.status === 403) {
    // The token is minted when the engine starts; a page open across a
    // restart carries a stale one. Fetch the current token and try again.
    try {
      const fresh = await (await fetch("/api/token", { cache: "no-store" })).json();
      if (fresh?.token) TOKEN = fresh.token;
    } catch {
      // the engine may be restarting; the retry below reports it
    }
    res = await send();
    if (res.status === 403) return { ok: false, error: "The console is out of date with the engine. Reload the page." };
  }
  return res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
}

let toastTimer;
function toast(message) {
  const t = $("toast");
  t.textContent = message;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3500);
}

/** A button that must be clicked twice, so a slip cannot flatten the account. */
function confirmButton(label, className, action) {
  let armed;
  const b = el("button", { class: `btn ${className}`, type: "button", text: label });
  b.addEventListener("click", async () => {
    if (!armed) {
      b.textContent = "Click again to confirm";
      armed = setTimeout(() => {
        armed = null;
        b.textContent = label;
      }, 4000);
      return;
    }
    clearTimeout(armed);
    armed = null;
    b.disabled = true;
    b.textContent = "Working…";
    await action();
    b.disabled = false;
    b.textContent = label;
  });
  return b;
}

function table(columns, rows, emptyText) {
  if (rows.length === 0) return el("div", { class: "empty", text: emptyText });
  return el(
    "table",
    {},
    el("thead", {}, el("tr", {}, columns.map((c) => el("th", { class: c.num ? "num" : "", text: c.label })))),
    el(
      "tbody",
      {},
      rows.map((r) =>
        el(
          "tr",
          {},
          columns.map((c) => {
            const v = c.render(r);
            const cls = [c.num ? "num" : "", c.cls ?? "", c.tone ? tone(c.tone(r)) : ""].join(" ").trim();
            return el("td", { class: cls }, v instanceof Node ? v : String(v ?? ""));
          })
        )
      )
    )
  );
}

const pill = (text, cls = "") => el("span", { class: `pill ${cls}`.trim(), text });
const side = (s) => pill(s === "long" ? "Long" : "Short", `side-${s}`);

// ------------------------------------------------------------------ header

function chip(name, level, text, title) {
  return el(
    "span",
    { class: "chip", title: title ?? "" },
    el("span", { class: `dot dot-${level}` }),
    el("b", { text: name }),
    text
  );
}

function renderHeader(s) {
  const st = s.status;
  const mode = $("mode-badge");
  mode.textContent = st.mode === "live" ? "Live" : "Paper";
  mode.className = `badge ${st.mode === "live" ? "badge-live" : "badge-paper"}`;
  $("autonomy-badge").textContent =
    st.autonomy === "approve" ? "You approve each trade" : "Fully automatic";
  $("clock").textContent = `${clockFmt.format(st.now)} CT`;

  const chips = [
    chip("Broker", st.broker.connected ? "good" : "critical", st.broker.connected ? "connected" : "offline", st.broker.detail),
    st.simulated && !st.feed.connected
      ? chip("Market data", "off", "replay finished", st.feed.detail)
      : chip(
          "Market data",
          st.feed.connected ? "good" : "critical",
          st.feed.connected ? (st.feed.streaming ? "live quotes" : "1-minute bars") : "offline",
          st.feed.detail
        ),
    chip(
      "AI",
      st.ai.available ? "good" : st.ai.configured ? "warning" : "critical",
      st.ai.available ? "ready" : st.ai.configured ? "paused" : "no key",
      st.ai.reason ?? `Spent ${cost(st.ai.spentToday)} today`
    ),
    chip(
      "News",
      st.news.calendarFresh ? "good" : "warning",
      st.news.calendarFresh ? "calendar loaded" : "no calendar",
      st.news.calendarFresh ? "" : "Assuming a release at each usual release time"
    ),
  ];
  if (st.mode === "live") {
    chips.push(
      chip(
        "VPN",
        !st.vpn.checked ? "warning" : st.vpn.active ? "critical" : "good",
        !st.vpn.checked ? "not checked" : st.vpn.active ? "connected" : "none",
        st.vpn.detail
      )
    );
  }
  $("health").replaceChildren(...chips);

  const banners = [];
  const banner = (cls, title, text) =>
    banners.push(el("div", { class: `banner ${cls}` }, el("strong", { text: title }), el("span", { text })));

  if (st.simulated) {
    banner(
      "banner-sim",
      "Simulated market data",
      st.aiStub
        ? "Prices are synthetic and the AI's answers are placeholders. Nothing here is evidence that a strategy works."
        : "Prices are synthetic. Nothing here is evidence that a strategy works."
    );
  }
  const a = s.account;
  const desk = st.account;
  if (!desk.selected) {
    banner("banner-critical", "No account selected", `${desk.detail} Nothing will be traded until one is chosen.`);
  }
  if (desk.guard.enabled && desk.guard.error) {
    banner(
      "banner-warn",
      "Your other accounts cannot be read",
      `${desk.guard.error}. No new trades will be opened until they can, because an opposite position cannot be ruled out.`
    );
  }
  const prog = s.program;
  if (prog?.combine?.passed) {
    banner(
      "banner-info",
      "Trading Combine passed",
      "Activate the Express Funded Account in the Topstep dashboard. The Account tab lists the steps."
    );
  } else if (prog?.payout?.eligible) {
    banner(
      "banner-info",
      "A payout can be requested",
      prog.payout.recommended > 0
        ? `Up to ${money(prog.payout.available)}; ${money(prog.payout.recommended)} keeps your reserve. Your call. See the Account tab.`
        : `Up to ${money(prog.payout.available)}, though any payout now would go below your reserve. See the Account tab.`
    );
  }
  if (prog?.inactivity?.warn) {
    banner(
      "banner-warn",
      "Account idle",
      `No trade for ${prog.inactivity.days} days. Topstep may close an account after ${prog.inactivity.limit}.`
    );
  }
  if (a.halted) banner("banner-critical", "Trading is halted", a.haltReason ?? "");
  if (!st.broker.connected) banner("banner-critical", "Broker offline", st.broker.detail);
  if (!st.feed.connected && !st.simulated) banner("banner-critical", "No market data", st.feed.detail);
  if (!st.ai.available) {
    banner("banner-warn", "AI unavailable", `${st.ai.reason ?? ""}. No new trades will be opened until it returns.`);
  }
  if (st.mode === "live" && st.vpn.active) {
    banner("banner-critical", "VPN detected", "Topstep prohibits trading through a VPN. Live orders are blocked until it is disconnected.");
  }
  $("banners").replaceChildren(...banners);
}

// ------------------------------------------------------------------ account

const KINDS = { combine: "Trading Combine", xfa: "Express Funded", practice: "Practice" };
const PATHS = { standard: "Standard", consistency: "Consistency" };
const SOURCES = {
  dashboard: "set here",
  configuration: "from .env",
  "account name": "read from its name",
  assumed: "assumed",
};
const kindOf = (a) => `${KINDS[a.resolved.type] ?? a.resolved.type} $${num.format(a.resolved.size / 1000)}K`;

let pickerKey = "";
function renderAccountPicker() {
  const d = ui.extra.accounts;
  const select = $("account-select");
  if (!d) return;
  const key = JSON.stringify([d.selected, d.error, d.accounts.map((a) => [a.id, a.name, a.selectable, a.resolved.type])]);
  if (key === pickerKey) return;
  pickerKey = key;

  // Only the accounts the engine may trade are offered.
  const offered = d.accounts.filter((a) => a.allowed);
  const options = [];
  if (!d.selected) {
    options.push(
      el("option", {
        value: "",
        text: d.error ? "Accounts unavailable" : offered.length ? "Choose an account" : "No account allowed",
        selected: true,
        disabled: true,
      })
    );
  }
  for (const a of offered) {
    options.push(
      el("option", {
        value: a.id,
        selected: a.id === d.selected,
        disabled: !a.selectable,
        text: `${a.name} · ${kindOf(a)}${a.selectable ? "" : " (cannot be traded)"}`,
      })
    );
  }
  select.replaceChildren(...options);
  select.disabled = offered.length === 0;
  select.title =
    d.error ?? (offered.length ? "" : "Set TOPSTEP_ALLOWED_ACCOUNTS in .env to the accounts the engine may trade");
}

/** Ask before changing account. No browser dialog: they block the page. */
function askToSwitch(id) {
  const d = ui.extra.accounts;
  const a = d?.accounts.find((x) => x.id === id);
  const bar = $("account-confirm");
  if (!a) return;
  const from = d.accounts.find((x) => x.id === d.selected);
  const live = ui.state?.status.mode === "live";

  const cancel = () => {
    bar.hidden = true;
    bar.replaceChildren();
    pickerKey = "";
    renderAccountPicker();
  };
  const go = el("button", { class: "btn btn-primary", type: "button", text: `Trade ${a.name}` });
  go.addEventListener("click", async () => {
    go.disabled = true;
    go.textContent = "Changing…";
    const r = await post("/api/accounts/select", { id });
    toast(r.ok ? `Now trading ${a.name}` : `Not changed: ${r.error}`);
    bar.hidden = true;
    bar.replaceChildren();
    await loadAccounts(true);
    await refresh();
    loadTab();
  });

  bar.replaceChildren(
    el(
      "div",
      { class: "confirm-text" },
      el("strong", { text: `Change account to ${a.name}?` }),
      el("span", {
        text:
          `${kindOf(a)}. The engine will trade this account and no other` +
          (from ? `; ${from.name} will be left exactly as it is.` : ".") +
          (live ? " Trading stays paused on the new account until you resume it." : " No orders are sent in paper mode."),
      })
    ),
    el("div", { class: "confirm-actions" }, go, el("button", { class: "btn", type: "button", text: "Cancel", onclick: cancel }))
  );
  bar.hidden = false;
  go.focus();
}

$("account-select").addEventListener("change", (e) => {
  const id = e.target.value;
  if (id && id !== ui.extra.accounts?.selected) askToSwitch(id);
});

async function loadAccounts(force = false) {
  try {
    ui.extra.accounts = await get(`/api/accounts${force ? "?refresh=1" : ""}`);
    renderAccountPicker();
  } catch (e) {
    console.error(e);
  }
}

const WHO = { engine: "The engine", you: "You", topstep: "Topstep" };
const STAGE_WORD = { done: "Done", current: "Now", ahead: "Ahead", manual: "By hand" };

function renderAccount() {
  const s = ui.state;
  const d = ui.extra.accounts;
  if (!s || !d) return;
  const prog = s.program;
  const a = s.account;

  // ---- the program
  $("program-account").textContent = prog?.accountName ?? "";
  if (!prog) {
    $("program-stages").replaceChildren();
    $("program-objective").textContent = "No account is selected. Choose one at the top of the page.";
    $("program-next").replaceChildren();
  } else {
    $("program-stages").replaceChildren(
      ...prog.stages.map((g) =>
        el(
          "li",
          { class: `stage is-${g.state}`, "aria-current": g.state === "current" ? "step" : null },
          el("span", { class: "stage-word", text: STAGE_WORD[g.state] }),
          el("span", { class: "stage-name", text: g.label })
        )
      )
    );
    $("program-objective").textContent = prog.objective;
    $("program-next").replaceChildren(
      ...prog.next.map((n) =>
        el("div", { class: "next" }, pill(WHO[n.who], `who-${n.who}`), el("span", { text: n.what }))
      )
    );
  }

  // ---- progress
  const meters = [];
  $("progress-kind").textContent = prog ? `${KINDS[prog.stage] ?? prog.stage}${a.payoutPath ? `, ${PATHS[a.payoutPath]} path` : ""}` : "";
  const c = prog?.combine;
  const p = prog?.payout;
  if (c) {
    $("progress-title").textContent = "Progress to passing";
    meters.push(
      meter({
        label: "Profit against the target",
        value: `${money(Math.max(c.profit, 0))} of ${money(c.target)}`,
        fraction: c.profit / c.target,
        level: c.passed ? "good" : "",
        word: c.passed ? "Passed" : "",
        note: c.targetRaised
          ? `The target rose from ${money(c.baseTarget)} because the best day was above ${money(c.bestDayLimit)}.`
          : `${money(c.remaining)} to go.`,
      }),
      meter({
        label: "Best day against its limit",
        value: `${money(c.bestDay)} of ${money(c.bestDayLimit)}`,
        fraction: c.bestDay / c.bestDayLimit,
        level: c.bestDay > c.bestDayLimit ? "warning" : "",
        word: c.bestDay > c.bestDayLimit ? "Over" : "",
        note: "A day above this raises the target. The engine stops for the day before it gets there.",
      }),
      meter({
        label: "Days traded",
        value: `${c.daysTraded} of at least ${c.minDays}`,
        fraction: c.daysTraded / c.minDays,
        note: "A Combine cannot be passed in one day.",
      })
    );
  } else if (p) {
    $("progress-title").textContent = "Progress to the next payout";
    if (has(p.winningDaysRequired)) {
      meters.push(
        meter({
          label: `Winning days of ${money(p.winningDayUsd)} or more`,
          value: `${Math.min(p.winningDays, p.winningDaysRequired)} of ${p.winningDaysRequired}`,
          fraction: p.winningDays / p.winningDaysRequired,
          level: p.winningDays >= p.winningDaysRequired ? "good" : "",
          word: p.winningDays >= p.winningDaysRequired ? "Met" : "",
          note: a.winningDayLocked
            ? "Today already counts. The engine is risking only what is above the mark."
            : "A day counts once it locks at 4:00 PM Central.",
        })
      );
    }
    if (has(p.tradingDaysRequired)) {
      meters.push(
        meter({
          label: "Days with a trade",
          value: `${Math.min(p.tradingDays, p.tradingDaysRequired)} of ${p.tradingDaysRequired}`,
          fraction: p.tradingDays / p.tradingDaysRequired,
          level: p.tradingDays >= p.tradingDaysRequired ? "good" : "",
          word: p.tradingDays >= p.tradingDaysRequired ? "Met" : "",
        })
      );
    }
    if (has(p.consistencyLimit)) {
      const over = has(p.consistency) && p.consistency > p.consistencyLimit;
      meters.push(
        meter({
          label: "Best day as a share of net profit",
          value: has(p.consistency) ? `${pct(p.consistency)}, limit ${pct(p.consistencyLimit)}` : "No profit yet",
          fraction: has(p.consistency) ? p.consistency : 0,
          level: over ? "warning" : has(p.consistency) ? "good" : "",
          word: over ? "Over" : has(p.consistency) ? "Met" : "",
          note: `Best day ${money(p.bestDay)} of ${money(p.netProfit)} since the last payout.`,
        })
      );
    }
    meters.push(
      meter({
        label: "Balance against the point where the loss limit stops rising",
        value: `${money(a.balance)} of ${money(a.maxLossLimit)}`,
        fraction: a.balance / a.maxLossLimit,
        level: p.floorLocked ? "good" : "",
        word: p.floorLocked ? "Reached" : "",
        note: p.floorLocked
          ? "The loss limit is at $0 and stays there."
          : `The loss limit is at ${money(a.lossFloor)} and follows the balance up until it reaches $0.`,
      })
    );
  } else {
    $("progress-title").textContent = "Progress";
  }
  $("progress-meters").replaceChildren(
    ...(meters.length ? meters : [el("div", { class: "empty", text: "No objective applies to this account." })])
  );
  renderPayoutBox(p, a);

  // ---- limits
  const L = s.limits;
  $("limits-note").textContent =
    `Topstep allows ${L.venueMaxMini} contract${L.venueMaxMini === 1 ? "" : "s"} at this balance` +
    (L.scaling ? ", rising with it from the next session" : "") +
    `. The engine keeps to ${L.engineMaxMini}. Positions must be closed by 3:10 PM Central.`;
  $("limits-table").replaceChildren(
    table(
      [
        { label: "Product", render: (x) => `${x.symbol} · ${x.name}`, cls: "wrap" },
        { label: "Counts as", num: true, render: (x) => (x.weight === 1 ? "1 contract" : `1/${Math.round(1 / x.weight)} contract`) },
        { label: "Topstep allows", num: true, render: (x) => num.format(x.topstepMax) },
        { label: "Engine will hold", num: true, render: (x) => num.format(x.max) },
        {
          label: "Temporary limit",
          render: (x) => (x.restricted ? pill("In force", "is-warning") : "None"),
        },
        {
          label: "Exchange price limit",
          render: (x) =>
            !x.priceLimit ? "Not measured" : x.priceLimit.ok ? `Clear, ${pct(x.priceLimit.moved, 1)} of ${pct(x.priceLimit.allowed, 1)}` : pill("Too close", "is-critical"),
        },
      ],
      L.products,
      "No products configured."
    )
  );

  renderGrowth(prog);
  renderAdvice(prog);
  renderAccountsTable(d, s);
  renderSettings(d);

  $("payouts-table").replaceChildren(
    table(
      [
        { label: "Requested (CT)", render: (x) => stamp(x.t) },
        { label: "Amount", num: true, render: (x) => money(x.amount, usd2) },
        { label: "Your share", num: true, render: (x) => money(x.amount * (p?.split ?? 0.9), usd2) },
        { label: "Balance before", num: true, render: (x) => money(x.balanceBefore, usd2) },
        { label: "Balance after", num: true, render: (x) => money(x.balanceAfter, usd2) },
        { label: "How it was recorded", render: (x) => (x.source === "detected" ? "Found on the account" : "Entered here") },
      ],
      p?.payouts ?? [],
      p ? "No payout has been taken from this account." : "Payouts are taken from an Express Funded Account."
    )
  );
}

let payoutKey = "";
function renderPayoutBox(p, a) {
  const box = $("payout-box");
  box.hidden = !p;
  if (!p) {
    payoutKey = "";
    return;
  }
  const key = JSON.stringify([p.eligible, p.available, p.recommended, p.blockers, p.after, Math.round(a.balance)]);
  if (key === payoutKey) return; // keep the amount being typed
  payoutKey = key;

  const head = p.eligible
    ? `A payout of up to ${money(p.available)} can be requested.`
    : `Not yet: ${p.blockers.map((b) => b.replace(/^[A-Z](?=[a-z])/, (ch) => ch.toLowerCase())).join("; ")}.`;
  const facts = [
    fact("Most per request", `${money(p.cap)} or half the balance`),
    fact("Your share", pct(p.split)),
    fact("Smallest payout", money(125)),
    fact("Paid so far", money(p.totalPaid, usd2)),
  ];
  const parts = [el("p", { class: "payout-head", text: head }), el("div", { class: "position-facts" }, ...facts)];

  if (p.eligible) {
    parts.push(
      el("p", {
        class: "explain-line",
        text:
          p.recommended > 0
            ? `Keeps your reserve: ${money(p.recommended)}, which leaves ${money(p.after.balance)} to trade with and ${p.after.maxMini} contract${p.after.maxMini === 1 ? "" : "s"} of buying power. You would receive ${money(p.youReceive, usd2)} before transfer fees.`
            : `Taking one now would leave less than your reserve of ${money(p.reserve)} in the account. The choice is yours.`,
      }),
      el("p", {
        class: "explain-line",
        text: "After any payout the loss limit sits at $0 for the rest of the account's life, so what is left in the account is all the room there is.",
      })
    );
  }

  const input = el("input", {
    type: "number",
    id: "payout-amount",
    min: "125",
    step: "1",
    inputmode: "decimal",
    value: p.recommended > 0 ? String(p.recommended) : "",
    "aria-label": "Payout amount in dollars",
  });
  const record = confirmButton("Record a payout", "", async () => {
    const amount = Number(input.value);
    const r = await post("/api/accounts/payout", { amount });
    toast(r.ok ? `Payout of ${money(r.payout.amount, usd2)} recorded` : `Not recorded: ${r.error}`);
    payoutKey = "";
    await refresh();
  });
  parts.push(
    el(
      "div",
      { class: "payout-form" },
      el("label", { for: "payout-amount", text: "Amount requested from Topstep, in dollars" }),
      el("div", { class: "payout-row" }, input, record),
      el("p", {
        class: "meter-note",
        text: "Payouts are requested in the Topstep dashboard; the engine cannot request one. On a live account it finds the payout itself once the balance changes.",
      })
    )
  );
  box.replaceChildren(...parts);
}

const CHECK_WORDS = {
  size: "Position limit reached",
  position_count: "Too many positions open",
  one_per_instrument: "Already in that market",
  correlation: "Already in a related market",
  trade_count: "Daily trade limit reached",
  consistency: "Consistency cap for the day",
  winning_day: "Protecting a winning day",
  daily_loss: "Daily loss budget used",
  objective: "Profit target already reached",
};

function renderGrowth(prog) {
  const g = prog?.growth;
  const pill_ = $("growth-verdict");
  if (!g) {
    pill_.textContent = "";
    pill_.className = "pill";
    $("growth-note").textContent = "No account is selected.";
    $("growth-facts").replaceChildren();
    $("growth-table").replaceChildren();
    return;
  }
  const words = { "not yet": "Not yet known", no: "No", "would earn more": "Yes" };
  pill_.textContent = words[g.verdict];
  pill_.className = `pill ${g.verdict === "would earn more" ? "is-good" : g.verdict === "no" ? "" : "is-warning"}`;
  $("growth-note").textContent = g.note;
  const cuts = g.sizeCuts;
  $("growth-facts").replaceChildren(
    fact("Turned away, last 30 days", num.format(g.n)),
    fact("Worth together", g.n ? rMult(g.sumR) : "—", tone(g.n ? g.sumR : 0)),
    fact("Evidence (t)", g.n > 1 ? g.tStat.toFixed(1) : "—"),
    fact("Trades cut in size", cuts.trades ? `${cuts.cut} of ${cuts.trades}` : "—"),
    fact("Size wanted vs allowed", cuts.trades ? `${num.format(cuts.wanted)} vs ${num.format(cuts.allowed)}` : "—"),
    fact("Payout cap the limit", g.cap === null ? "No cap here" : g.payoutCapBinding ? "Yes" : "No")
  );
  $("growth-table").replaceChildren(
    ...(g.turnedAway.length
      ? [
          table(
            [
              { label: "Why it was turned away", render: (r) => CHECK_WORDS[r.check] ?? words(r.check) },
              { label: "Opportunities", num: true, render: (r) => num.format(r.n) },
              { label: "Worth together", num: true, render: (r) => rMult(r.sumR), tone: (r) => r.sumR },
            ],
            g.turnedAway,
            ""
          ),
        ]
      : [])
  );
}

function renderAdvice(prog) {
  const adv = prog?.advice;
  if (!adv) {
    $("advice-note").textContent = "No account is selected.";
    $("reserve-note").textContent = "";
    $("path-note").textContent = "";
    $("reserve-table").replaceChildren();
    $("path-table").replaceChildren();
    return;
  }
  const r = adv.reserve;
  $("advice-note").textContent =
    r.sample === 0
      ? "Nothing has been traded yet, so there is nothing to measure on. Until there is, the figures in use are assumptions and are marked as such."
      : `Each choice is tried on ${r.sample} day${r.sample === 1 ? "" : "s"} of results` +
        (adv.borrowed ? ", which include those of the accounts traded before this one" : "") +
        `, replayed ${num.format(1500)} times in a different order. It cannot see inside a day, and it assumes the future resembles the record.`;

  const use = { configuration: "set in .env", measured: "measured below", assumed: "assumed, until there is a record to measure" };
  $("reserve-note").textContent = `${r.note} In use: ${money(adv.reserveInUse)}, ${use[adv.reserveSource]}.`;
  $("reserve-table").replaceChildren(
    ...(r.outcomes.length === 0 ? [] : [table(
      [
        { label: "Left in the account", num: true, render: (x) => money(x.reserve) },
        { label: `Paid over ${r.horizonDays} trading days`, num: true, render: (x) => money(x.meanPaid) },
        { label: "Payouts", num: true, render: (x) => x.meanPayouts.toFixed(1) },
        { label: "Days to the first", num: true, render: (x) => (has(x.medianDaysToFirst) ? String(Math.round(x.medianDaysToFirst)) : "—") },
        { label: "Account lost", num: true, render: (x) => pct(x.closedRate) },
        { label: "", render: (x) => (x.reserve === r.best ? pill("Paid most", "is-good") : "") },
      ],
      r.outcomes,
      r.note
    )])
  );

  const path = adv.path;
  if (!path) {
    $("path-note").textContent =
      "The path was chosen when this account was activated and cannot be changed. It is compared while a Combine is being traded, before the choice is made.";
    $("path-table").replaceChildren();
    return;
  }
  $("path-note").textContent = path.note;
  $("path-table").replaceChildren(
    ...(path.outcomes.length === 0 ? [] : [table(
      [
        { label: "Path", render: (x) => PATHS[x.path] },
        { label: `Paid over ${path.horizonDays} trading days`, num: true, render: (x) => money(x.meanPaid) },
        { label: "Payouts", num: true, render: (x) => x.meanPayouts.toFixed(1) },
        { label: "Days to the first", num: true, render: (x) => (has(x.medianDaysToFirst) ? String(Math.round(x.medianDaysToFirst)) : "—") },
        { label: "Reached a payout", num: true, render: (x) => pct(x.paidRate) },
        { label: "Account lost", num: true, render: (x) => pct(x.closedRate) },
        { label: "", render: (x) => (x.path === path.better ? pill("Paid more", "is-good") : "") },
      ],
      path.outcomes,
      path.note
    )])
  );
}

function renderAccountsTable(d, s) {
  const guard = s.status.account.guard;
  const heldIn = (name) => guard.held.filter((h) => h.accountName === name);
  const allowed = d.accounts.filter((a) => a.allowed);
  $("accounts-intro").textContent =
    allowed.length === 0
      ? "The engine may trade no account on this login, so it trades nothing. Set TOPSTEP_ALLOWED_ACCOUNTS in .env to the ids below that it may trade, and restart it."
      : `The engine may trade ${allowed.length === 1 ? "one account" : `${allowed.length} accounts`} on this login, one at a time. It never trades or touches any other. The list is set in .env and cannot be changed from here.`;
  $("accounts-table").replaceChildren(
    d.error
      ? el("div", { class: "empty", text: `The accounts could not be listed: ${d.error}` })
      : table(
          [
            { label: "Account", render: (a) => a.name, cls: "wrap" },
            { label: "Id", render: (a) => a.id },
            { label: "Kind", render: (a) => kindOf(a) },
            { label: "Balance at Topstep", num: true, render: (a) => money(a.balance, usd2) },
            {
              label: "May be traded",
              render: (a) => (a.allowed ? pill("On the list", "is-good") : "No"),
            },
            {
              label: "Role",
              render: (a) =>
                a.selected
                  ? pill("In use", "is-good")
                  : !a.allowed
                    ? "Never traded or touched"
                    : a.selectable
                      ? "Not in use"
                      : a.why,
            },
            ...(guard.enabled
              ? [
                  {
                    label: "Holding now",
                    render: (a) =>
                      a.selected
                        ? "See Overview"
                        : a.resolved.type === "practice"
                          ? "Not watched"
                          : heldIn(a.name).map((h) => `${h.side} ${h.size} ${h.root}`).join(", ") || "Nothing",
                  },
                ]
              : []),
            {
              label: "",
              render: (a) =>
                a.selected || !a.selectable
                  ? ""
                  : el("button", { class: "btn btn-ghost", type: "button", text: "Trade this account", onclick: () => askToSwitch(a.id) }),
            },
          ],
          d.accounts,
          "No active account was found on this login."
        )
  );

  const notes = [];
  if (!guard.enabled) {
    // Nothing to say: the other accounts are not read.
  } else if (d.accounts.filter((a) => !a.selected && a.resolved.type !== "practice").length === 0) {
    notes.push(el("div", { class: "next" }, el("span", { class: "muted", text: "There is no other account to be opposite to." })));
  } else {
    notes.push(
      el(
        "div",
        { class: "next" },
        pill(guard.error ? "Cannot read" : "Watching", guard.error ? "is-critical" : "is-good"),
        el("span", {
          text: guard.error
            ? `${guard.error}. No new trades until it can.`
            : `The engine will not take the opposite side of a position in ${guard.scope === "family" ? "the same or a related market" : "the same market"} in another account, and closes its own if another account moves opposite to it.${guard.checkedAt ? ` Last looked ${hm(guard.checkedAt)} CT.` : ""}`,
        })
      )
    );
  }
  $("guard").replaceChildren(...notes);
}

let settingsKey = "";
function renderSettings(d) {
  const form = $("settings-form");
  const a = d.accounts.find((x) => x.selected);
  if (!a) {
    settingsKey = "";
    form.replaceChildren(el("div", { class: "empty", text: "No account is selected." }));
    return;
  }
  const acct = ui.state.account;
  const key = JSON.stringify([a.id, a.resolved, acct.lossFloor, acct.venueDailyLossLimit]);
  if (key === settingsKey) return; // keep what is being edited
  settingsKey = key;

  const choice = (id, label, value, options, source) => {
    const select = el("select", { id, name: id }, options.map(([v, text]) => el("option", { value: v, text, selected: String(v) === String(value) })));
    return el("div", { class: "field" }, el("label", { for: id, text: label }), select, source ? el("span", { class: "meter-note", text: source }) : null);
  };
  const xfa = a.resolved.type === "xfa";
  const fields = [
    choice("set-type", "Kind of account", a.resolved.type, [["combine", "Trading Combine"], ["xfa", "Express Funded"], ["practice", "Practice"]], SOURCES[a.resolved.sources.type]),
    choice("set-size", "Size", a.resolved.size, [[50000, "$50K"], [100000, "$100K"], [150000, "$150K"]], SOURCES[a.resolved.sources.size]),
    choice("set-dll", "Daily Loss Limit added at Topstep", has(acct.venueDailyLossLimit) ? "true" : "false", [["false", "No"], ["true", "Yes"]], "Optional at Topstep. Say yes only if it is on the account."),
  ];
  if (xfa) {
    fields.push(
      choice("set-path", "Payout path chosen at activation", a.resolved.payoutPath ?? "standard", [["standard", "Standard: 5 winning days"], ["consistency", "Consistency: 3 days at 40%"]], SOURCES[a.resolved.sources.payoutPath] ?? ""),
      choice("set-cap", "Payout cap doubled", "", [["", "Leave as it is"], ["false", "No"], ["true", "Yes"]], "Yes only for a Combine bought with a Daily Loss Limit from 2 June 2026.")
    );
  }
  const floor = el("input", { type: "number", id: "set-floor", name: "set-floor", step: "0.01", inputmode: "decimal", value: String(acct.lossFloor) });
  fields.push(
    el(
      "div",
      { class: "field" },
      el("label", { for: "set-floor", text: "Maximum Loss Limit level" }),
      floor,
      el("span", { class: "meter-note", text: "From your TopstepX dashboard. The API does not report it, so the engine works it out unless told." })
    )
  );

  const save = el("button", { class: "btn btn-primary", type: "submit", text: "Save" });
  form.replaceChildren(el("div", { class: "fields" }, ...fields), el("div", { class: "controls" }, save));
  form.onsubmit = async (e) => {
    e.preventDefault();
    const v = (id) => form.querySelector(`#${id}`)?.value;
    const settings = {
      type: v("set-type"),
      size: Number(v("set-size")),
      dailyLossLimit: v("set-dll") === "true",
      lossFloor: v("set-floor") === "" ? null : Number(v("set-floor")),
    };
    if (xfa || settings.type === "xfa") {
      if (v("set-path")) settings.payoutPath = v("set-path");
      if (v("set-cap")) settings.payoutCapDoubled = v("set-cap") === "true";
    }
    save.disabled = true;
    const r = await post("/api/accounts/settings", { id: a.id, settings });
    save.disabled = false;
    toast(r.ok ? "Saved" : `Not saved: ${r.error}`);
    settingsKey = "";
    await loadAccounts(true);
    await refresh();
    renderAccount();
  };
}

$("accounts-refresh").addEventListener("click", async () => {
  await loadAccounts(true);
  renderAccount();
});

// ------------------------------------------------------------------ overview

function tile(label, value, note, cls = "") {
  return el(
    "div",
    { class: "tile" },
    el("div", { class: "label", text: label }),
    el("div", { class: `tile-value ${cls}`.trim(), text: value }),
    note ? el("div", { class: "tile-note", text: note }) : null
  );
}

function meter({ label, value, note, fraction, level, word }) {
  const f = Math.max(0, Math.min(1, has(fraction) ? fraction : 0));
  return el(
    "div",
    { class: `meter ${level ? `is-${level}` : ""}`.trim() },
    el(
      "div",
      { class: "meter-head" },
      el("span", {}, label, word ? el("span", { class: "state-word", text: word }) : null),
      el("span", { class: "value", text: value })
    ),
    el(
      "div",
      {
        class: "meter-track",
        role: "meter",
        "aria-valuemin": 0,
        "aria-valuemax": 100,
        "aria-valuenow": Math.round(f * 100),
        "aria-label": label,
      },
      el("div", { class: "meter-fill", style: { width: `${f * 100}%` } })
    ),
    note ? el("div", { class: "meter-note", text: note }) : null
  );
}

function renderOverview(s) {
  const a = s.account;
  const p = s.performance;

  const hero = $("hero-value");
  hero.textContent = signed(a.dayPnl);
  hero.className = `hero-value ${tone(a.dayPnl)}`;
  $("hero-sub").textContent =
    `${signed(a.dayRealized)} closed, ${signed(a.unrealized)} open · ${p.today.trades} trade${p.today.trades === 1 ? "" : "s"} closed today`;

  $("kpis").replaceChildren(
    tile("Account balance", money(a.balance, usd2), `Equity ${money(a.equity, usd2)}`),
    tile("Total profit and loss", signed(a.totalProfit), `${p.all.trades} closed trade${p.all.trades === 1 ? "" : "s"}`, tone(a.totalProfit)),
    tile("Win rate", p.all.trades ? pct(p.all.winRate) : "—", p.all.trades ? `${p.all.wins} won, ${p.all.losses} lost` : "No closed trades yet"),
    tile("Average result", p.all.trades ? rMult(p.all.avgR) : "—", "per trade, in multiples of risk", tone(p.all.avgR)),
    tile("Profit factor", p.all.trades ? p.all.profitFactor.toFixed(2) : "—", "gross wins ÷ gross losses"),
    tile("Fees paid", money(p.all.fees, usd2), "commissions and exchange fees")
  );

  const kinds = { combine: "Trading Combine", xfa: "Express Funded Account", practice: "Practice account" };
  const named = s.status.account.selected?.name;
  $("account-kind").textContent = named
    ? `${named} · ${kinds[a.accountType] ?? a.accountType}, $${num.format(a.accountSize / 1000)}K`
    : "No account selected";

  const cushionF = a.cushion / a.maxLossLimit;
  const lossUsed = a.dailyLossBudget > 0 ? Math.max(-a.dayPnl, 0) / a.dailyLossBudget : 0;
  const meters = [
    meter({
      label: "Cushion above the Maximum Loss Limit",
      value: money(a.cushion),
      fraction: cushionF,
      level: cushionF <= 0.25 ? "critical" : cushionF <= 0.5 ? "warning" : "",
      word: cushionF <= 0.25 ? "Critical" : cushionF <= 0.5 ? "Low" : "",
      note: `Account fails at ${money(a.lossFloor)}. Equity is ${money(a.equity)}.`,
    }),
    meter({
      label: "Daily loss budget used",
      value: `${money(Math.max(-a.dayPnl, 0))} of ${money(a.dailyLossBudget)}`,
      fraction: lossUsed,
      level: lossUsed >= 1 ? "critical" : lossUsed >= 0.6 ? "warning" : "",
      word: lossUsed >= 1 ? "Reached" : lossUsed >= 0.6 ? "High" : "",
      note: "The engine stops for the day when this is used up.",
    }),
  ];
  if (has(a.profitTarget)) {
    const f = a.totalProfit / a.profitTarget;
    meters.push(
      meter({
        label: "Progress to the profit target",
        value: `${money(Math.max(a.totalProfit, 0))} of ${money(a.profitTarget)}`,
        fraction: f,
        level: f >= 1 ? "good" : "",
        word: f >= 1 ? "Reached" : "",
        note:
          a.profitTarget > 0 && a.bestDayProfit > 0
            ? `Best day so far ${money(a.bestDayProfit)}, which must stay under ${pct(a.consistencyPct)} of the target.`
            : `Best day must stay under ${pct(a.consistencyPct)} of the target.`,
      })
    );
  }
  const po = s.program?.payout;
  if (po && has(po.winningDaysRequired)) {
    meters.push(
      meter({
        label: "Winning days toward the next payout",
        value: `${Math.min(po.winningDays, po.winningDaysRequired)} of ${po.winningDaysRequired}`,
        fraction: po.winningDays / po.winningDaysRequired,
        level: po.eligible ? "good" : "",
        word: po.eligible ? "Payout available" : "",
        note: a.winningDayLocked
          ? `Today counts at ${money(a.dayRealized)}. Only what is above ${money(a.winningDayUsd)} is being risked.`
          : `A day counts at ${money(po.winningDayUsd)} or more.`,
      })
    );
  }
  if (has(a.dayProfitCap)) {
    const f = Math.max(a.dayRealized, 0) / a.dayProfitCap;
    meters.push(
      meter({
        label: "Today's profit against the consistency cap",
        value: `${money(Math.max(a.dayRealized, 0))} of ${money(a.dayProfitCap)}`,
        fraction: f,
        level: f >= 1 ? "warning" : "",
        word: f >= 1 ? "Reached" : "",
        note: "Past this, the engine stops opening trades so one day cannot dominate.",
      })
    );
  }
  meters.push(
    meter({
      label: "Trades today",
      value: a.maxTradesPerDay ? `${a.tradesToday} of ${a.maxTradesPerDay}` : `${a.tradesToday}, no cap`,
      fraction: a.maxTradesPerDay ? a.tradesToday / a.maxTradesPerDay : 0,
      level: a.maxTradesPerDay && a.tradesToday >= a.maxTradesPerDay ? "warning" : "",
      word: a.maxTradesPerDay && a.tradesToday >= a.maxTradesPerDay ? "Limit" : "",
      note: a.tradable
        ? `${duration(a.minutesToHardClose * 60000)} until positions must be flat.`
        : "The market is closed for this account.",
    })
  );
  $("meters").replaceChildren(...meters);

  renderControls(s);
  renderApprovals(s);
  renderPositions(s);
  renderWatchlist(s);
}

let controlsKey = "";
function renderControls(s) {
  const a = s.account;
  const live = s.status.mode === "live";
  const key = `${a.halted}|${a.armed}|${live}`;
  if (key === controlsKey) return; // keep buttons stable while one is armed
  controlsKey = key;

  const act = (path, done) => async () => {
    const r = await post(path);
    toast(r.ok ? done : `Failed: ${r.error ?? (r.failed ?? []).join(", ")}`);
    controlsKey = "";
    await refresh();
  };

  const buttons = [
    a.halted
      ? el("button", { class: "btn btn-primary", type: "button", text: "Resume trading", onclick: act("/api/control/resume", "Trading resumed") })
      : el("button", { class: "btn", type: "button", text: "Pause new trades", onclick: act("/api/control/halt", "New trades paused") }),
    confirmButton("Kill switch: close everything", "btn-danger", act("/api/control/kill", "All positions closed and trading halted")),
  ];
  if (live) {
    buttons.unshift(
      a.armed
        ? el("button", { class: "btn", type: "button", text: "Disarm live trading", onclick: act("/api/control/disarm", "Live trading disarmed") })
        : el("button", { class: "btn btn-primary", type: "button", text: "Arm live trading for today", onclick: act("/api/control/arm", "Live trading armed for today") })
    );
  }
  $("controls").replaceChildren(...buttons);
}

let approvalsKey = "";
function renderApprovals(s) {
  const list = s.approvals;
  $("approvals-card").hidden = list.length === 0;
  const key = list.map((a) => a.candidateId).join(",");
  if (key === approvalsKey) {
    for (const a of list) {
      const left = document.querySelector(`[data-expires="${a.candidateId}"]`);
      if (left) left.textContent = `${Math.max(0, Math.round((a.expiresAt - s.status.now) / 1000))}s left`;
    }
    return;
  }
  approvalsKey = key;

  $("approvals").replaceChildren(
    ...list.map((a) => {
      const decide = (verb, msg) => async () => {
        const r = await post(`/api/approvals/${a.candidateId}/${verb}`);
        toast(r.ok ? msg : `Not placed: ${r.error ?? "rejected"}`);
        approvalsKey = "";
        await refresh();
      };
      return el(
        "div",
        { class: "position" },
        el(
          "div",
          { class: "position-head" },
          el("span", { class: "position-title" }, side(a.side), ` ${a.qty} ${a.contract ?? a.symbol} `, el("span", { class: "muted", text: a.strategy })),
          el("span", { class: "muted", "data-expires": a.candidateId, text: "" })
        ),
        el(
          "div",
          { class: "position-facts" },
          fact("Entry near", price(a.entry)),
          fact("Stop", price(a.stop)),
          fact("Target", price(a.target)),
          fact("Reward to risk", `${a.targetR.toFixed(1)} to 1`),
          fact("At risk", money(a.riskUsd, usd2)),
          fact("Analyst confidence", pct(a.confidence))
        ),
        el("p", { class: "thesis", text: a.thesis }),
        el(
          "div",
          { class: "position-actions" },
          el("button", { class: "btn btn-primary", type: "button", text: "Approve and place", onclick: decide("approve", "Order placed") }),
          el("button", { class: "btn", type: "button", text: "Reject", onclick: decide("reject", "Rejected") })
        )
      );
    })
  );
}

const fact = (label, value, cls = "") =>
  el("span", { class: "fact" }, el("span", { class: "label", text: label }), el("span", { class: `v ${cls}`.trim(), text: value }));

function renderPositions(s) {
  if (s.positions.length === 0) {
    $("positions").replaceChildren(el("div", { class: "empty", text: "No open positions." }));
    return;
  }
  $("positions").replaceChildren(
    ...s.positions.map((p) => {
      const w = s.watchlist.find((x) => x.symbol === p.symbol);
      return el(
        "div",
        { class: "position" },
        el(
          "div",
          { class: "position-head" },
          el("span", { class: "position-title" }, side(p.side), ` ${p.qty} ${p.vehicle ?? p.symbol} `, el("span", { class: "muted", text: p.strategyName })),
          el("span", { class: `position-title ${tone(p.openR)}`, text: rMult(p.openR) })
        ),
        el(
          "div",
          { class: "position-facts" },
          fact("Entry", price(p.entryPrice)),
          fact("Now", price(w?.price)),
          fact("Stop", price(p.stopPrice)),
          fact("Target", price(p.targetPrice)),
          fact("Opened", `${hm(p.entryT)} CT`),
          fact("Held", duration(s.status.now - p.entryT))
        ),
        p.thesis ? el("p", { class: "thesis", text: p.thesis }) : null
      );
    })
  );
}

function renderWatchlist(s) {
  const b = s.status.briefing;
  $("briefing").textContent = b?.summary ?? "";
  $("briefing-when").textContent = b ? `Briefing written ${stamp(b.at)} CT` : "";

  $("watchlist").replaceChildren(
    ...s.watchlist.map((w) => {
      const c = w.context;
      const plan = b?.instruments?.find((i) => i.symbol === w.symbol);
      const tags = [];
      if (c) tags.push(pill(words(c.regime)));
      if (w.holding) tags.push(pill("In a position"));
      if (w.stale) tags.push(pill("Price is stale"));
      if (w.news.blackout) tags.push(pill(`News blackout: ${w.news.event ?? "release"}`));
      else if (w.news.sizeCap) tags.push(pill(`Size capped: ${w.news.event ?? "release"} in ${w.news.minutesUntil} min`));
      if (plan) tags.push(pill(`Condition: ${plan.condition ?? plan.bias}`));

      return el(
        "div",
        { class: "watch" },
        el(
          "div",
          { class: "watch-head" },
          el("span", {}, el("span", { class: "watch-symbol", text: w.symbol }), " ", el("span", { class: "watch-name", text: w.sizes && w.sizes.join() !== w.symbol ? `${w.name} · trades in ${w.sizes.join(" or ")}` : w.name })),
          el("span", { class: "watch-price", text: price(w.price) })
        ),
        el("div", { class: "watch-tags" }, tags),
        c
          ? el(
              "dl",
              {},
              el("dt", { text: "Short-term trend" }),
              el("dd", { text: c.trend_short }),
              el("dt", { text: "Medium-term trend" }),
              el("dd", { text: c.trend_medium }),
              el("dt", { text: "Higher-timeframe trend" }),
              el("dd", { text: c.trend_higher_timeframe }),
              el("dt", { text: "Trend strength (ADX)" }),
              el("dd", { text: String(c.trend_strength_adx) }),
              el("dt", { text: "Volatility percentile" }),
              el("dd", { text: pct(c.volatility_percentile) }),
              el("dt", { text: "Volume against average" }),
              el("dd", { text: `${Number(c.relative_volume).toFixed(1)}×` }),
              el("dt", { text: "Distance from VWAP" }),
              el("dd", { text: `${Number(c.price_vs_vwap_atr).toFixed(1)} ATR` }),
              el("dt", { text: "Prior day range" }),
              el("dd", { text: `${price(w.levels?.priorLow)} – ${price(w.levels?.priorHigh)}` })
            )
          : el("div", { class: "empty", text: "Waiting for enough price history." }),
        plan?.watching ? el("p", { class: "watch-note", text: plan.watching }) : null
      );
    })
  );
}

// ------------------------------------------------------------------ equity

function renderEquity() {
  const data = ui.extra.equity ?? [];
  const box = $("equity-chart");
  if (ui.tables.equity) {
    dataTable(box, {
      columns: [
        { key: "t", label: "Time (CT)" },
        { key: "equity", label: "Equity", num: true },
        { key: "floor", label: "Loss limit", num: true },
        { key: "day", label: "Day P&L", num: true },
      ],
      rows: data.slice(-200).reverse().map((p) => ({
        t: stamp(p.t),
        equity: money(p.equity, usd2),
        floor: money(p.lossFloor, usd2),
        day: signed(p.dayPnl),
      })),
      emptyText: "The equity record starts once the engine has been running for a minute.",
    });
    return;
  }
  // Over a few days a date alone repeats on the axis; show the time as well.
  const span = data.length ? data[data.length - 1].t - data[0].t : 0;
  const tick = span < 86_400_000 ? hm : span < 6 * 86_400_000 ? stamp : (t) => dayFmt.format(t);
  lineChart(box, {
    series: [
      { name: "Equity", color: "var(--series-1)", area: true, points: data.map((p) => ({ x: p.t, y: p.equity })) },
      { name: "Loss limit", color: "var(--critical)", points: data.map((p) => ({ x: p.t, y: p.lossFloor })) },
    ],
    formatX: (t, long) => (long ? `${stamp(t)} CT` : tick(t)),
    formatY: (v) => money(v),
    emptyText: "The equity record starts once the engine has been running for a minute.",
  });
}

// ------------------------------------------------------------------ price chart

const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function ensurePriceChart() {
  if (ui.priceChart || !window.LightweightCharts) return;
  const box = $("price-chart");
  ui.priceChart = window.LightweightCharts.createChart(box, {
    autoSize: true,
    layout: { background: { color: "transparent" }, fontFamily: cssVar("--font") || "system-ui" },
    rightPriceScale: { borderVisible: false },
    timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false },
    crosshair: { mode: 0 },
  });
  ui.candles = ui.priceChart.addCandlestickSeries({ borderVisible: false });
  themePriceChart();
}

function themePriceChart() {
  if (!ui.priceChart) return;
  ui.priceChart.applyOptions({
    layout: { textColor: cssVar("--text-muted"), background: { color: "transparent" } },
    grid: { vertLines: { color: cssVar("--grid") }, horzLines: { color: cssVar("--grid") } },
  });
  ui.candles.applyOptions({
    upColor: cssVar("--up"),
    downColor: cssVar("--down"),
    wickUpColor: cssVar("--up"),
    wickDownColor: cssVar("--down"),
  });
  ui.lastBarsKey = "";
}

function renderPrice() {
  const d = ui.extra.bars;
  if (!d) return;
  ensurePriceChart();
  if (!ui.candles) return;

  $("price-title").textContent = `${d.symbol} price and trades, 5-minute bars, Central Time`;
  $("price-legend").replaceChildren(
    el("span", { class: "legend-item" }, el("span", { class: "key-box", style: { background: "var(--up)" } }), "Up bar"),
    el("span", { class: "legend-item" }, el("span", { class: "key-box", style: { background: "var(--down)" } }), "Down bar"),
    el("span", { class: "legend-item", text: "▲ ▼ entries  ● exits" })
  );

  const shift = (t) => Math.floor((t + ctOffset(t)) / 1000);
  const last = d.bars[d.bars.length - 1];
  const key = `${d.symbol}|${d.bars.length}|${last?.t}|${last?.c}|${d.trades.length}|${d.trades.map((t) => t.status + t.stopPrice).join()}`;
  if (key === ui.lastBarsKey) return;
  const symbolChanged = !ui.lastBarsKey.startsWith(`${d.symbol}|`);
  ui.lastBarsKey = key;

  // Keep following the latest bar unless the reader has scrolled back in time.
  const following = symbolChanged || ui.priceChart.timeScale().scrollPosition() > -3;
  ui.candles.setData(
    d.bars.map((b) => ({ time: shift(b.t), open: b.o, high: b.h, low: b.l, close: b.c }))
  );

  const first = d.bars[0]?.t ?? 0;
  const markers = [];
  for (const t of d.trades) {
    if (t.entryT >= first) {
      markers.push({
        time: shift(Math.floor(t.entryT / 300000) * 300000),
        position: t.side === "long" ? "belowBar" : "aboveBar",
        shape: t.side === "long" ? "arrowUp" : "arrowDown",
        color: cssVar(t.side === "long" ? "--up" : "--down"),
        text: `${t.side === "long" ? "Long" : "Short"} ${t.qty}`,
      });
    }
    if (has(t.exitT) && t.exitT >= first) {
      markers.push({
        time: shift(Math.floor(t.exitT / 300000) * 300000),
        position: t.side === "long" ? "aboveBar" : "belowBar",
        shape: "circle",
        color: cssVar("--text-secondary"),
        text: signed(t.pnl, usd0),
      });
    }
  }
  markers.sort((a, b) => a.time - b.time);
  ui.candles.setMarkers(markers);

  for (const line of ui.priceLines) ui.candles.removePriceLine(line);
  ui.priceLines = [];
  const open = d.trades.find((t) => t.status === "open");
  if (open) {
    const add = (value, color, title) =>
      ui.priceLines.push(
        ui.candles.createPriceLine({ price: value, color, lineWidth: 1, lineStyle: 0, axisLabelVisible: true, title })
      );
    add(open.entryPrice, cssVar("--text-muted"), "Entry");
    add(open.stopPrice, cssVar("--critical"), "Stop");
    add(open.targetPrice, cssVar("--good"), "Target");
  }
  if (symbolChanged) ui.priceChart.timeScale().fitContent();
  else if (following) ui.priceChart.timeScale().scrollToRealTime();
}

function renderSymbolPicker(s) {
  const symbols = s.status.symbols;
  if (!ui.symbol || !symbols.includes(ui.symbol)) {
    ui.symbol = s.positions[0]?.symbol ?? symbols[0];
  }
  const picker = $("symbol-picker");
  if (picker.dataset.key === symbols.join() + ui.symbol) return;
  picker.dataset.key = symbols.join() + ui.symbol;
  picker.replaceChildren(
    ...symbols.map((sym) =>
      el("button", {
        type: "button",
        text: sym,
        "aria-pressed": String(sym === ui.symbol),
        onclick: () => {
          ui.symbol = sym;
          ui.extra.bars = null;
          renderSymbolPicker(ui.state);
          loadTab();
        },
      })
    )
  );
}

// ------------------------------------------------------------------ decisions

const STAGE_LABEL = {
  scout: "Scout",
  jev: "Classifier",
  llm: "Analyst",
  risk: "Risk engine",
  approval: "Approval",
  executed: "Traded",
};
const ACTION_LABEL = { traded: "Traded", skipped: "Skipped", shadow: "Shadow only", pending: "Waiting" };

function renderFunnel() {
  const f = ui.extra.funnel;
  const box = $("funnel-chart");
  if (!f) return;
  const found = f.stages[0].n;
  if (ui.tables.funnel) {
    dataTable(box, {
      columns: [
        { key: "stage", label: "Stage" },
        { key: "n", label: "Opportunities", num: true },
        { key: "share", label: "Share of those found", num: true },
      ],
      rows: f.stages.map((s) => ({ stage: s.label, n: num.format(s.n), share: found ? pct(s.n / found) : "—" })),
      emptyText: "No opportunities found yet today.",
    });
    return;
  }
  stageBars(box, {
    items: f.stages.map((s, i) => ({
      label: s.label,
      value: s.n,
      color: `var(--ramp-${i + 1})`,
      detail: found ? { name: "of those found", value: pct(s.n / found) } : null,
    })),
    formatValue: (v) => num.format(v),
    emptyText: "No opportunities found yet today.",
  });
}

function renderDecisions() {
  const rows = (ui.extra.candidates ?? []).filter((c) => ui.filter === "all" || c.action === ui.filter);
  $("decisions").replaceChildren(
    table(
      [
        { label: "Time (CT)", render: (c) => stamp(c.t) },
        { label: "Market", render: (c) => c.symbol },
        { label: "Side", render: (c) => side(c.side) },
        { label: "Strategy", render: (c) => c.strategyName, cls: "wrap" },
        { label: "Conditions", render: (c) => words(c.regime) },
        { label: "Classifier", num: true, render: (c) => (has(c.jevP) ? pct(c.pCal ?? c.jevP) : "—") },
        { label: "Expected", num: true, render: (c) => rMult(c.expectedR), tone: (c) => c.expectedR },
        { label: "Analyst", render: (c) => (c.llmDecision ? `${c.llmDecision === "take" ? "Take" : "Skip"} ${pct(c.llmConfidence)}` : "—") },
        { label: "Stopped at", render: (c) => pill(STAGE_LABEL[c.stage] ?? c.stage) },
        { label: "Result", render: (c) => pill(ACTION_LABEL[c.action] ?? c.action) },
        { label: "Why", render: (c) => c.reason ?? "", cls: "reason" },
        {
          label: "What happened",
          num: true,
          render: (c) => (c.outcome && c.outcome !== "expired" ? rMult(c.outcomeR) : c.outcome === "expired" ? "n/a" : "open"),
          tone: (c) => c.outcomeR,
        },
      ],
      rows,
      "No opportunities yet. The scouts check each market every five minutes."
    )
  );
}

// ------------------------------------------------------------------ trades

function renderTrades() {
  const daily = ui.extra.daily ?? [];
  const box = $("daily-chart");
  if (ui.tables.daily) {
    dataTable(box, {
      columns: [
        { key: "day", label: "Trading day" },
        { key: "pnl", label: "Profit and loss", num: true },
        { key: "trades", label: "Trades", num: true },
        { key: "wins", label: "Won", num: true },
        { key: "fees", label: "Fees", num: true },
      ],
      rows: [...daily].reverse().map((d) => ({
        day: d.trading_day,
        pnl: signed(d.pnl),
        trades: String(d.trades),
        wins: String(d.wins),
        fees: money(d.fees, usd2),
      })),
      emptyText: "No trading days on record yet.",
    });
  } else {
    columnChart(box, {
      items: daily
        .filter((d) => d.trades > 0)
        .map((d) => ({
          label: d.trading_day.slice(5).replace("-", "/"),
          title: d.trading_day,
          value: d.pnl,
          extra: [
            { name: "trades", value: String(d.trades) },
            { name: "won", value: String(d.wins) },
          ],
        })),
      formatValue: (v) => signed(v, usd0),
      diverging: true,
      seriesName: "profit and loss",
      emptyText: "No closed trades yet.",
    });
  }

  $("trades").replaceChildren(
    table(
      [
        { label: "Opened (CT)", render: (t) => stamp(t.entryT) },
        { label: "Market", render: (t) => t.symbol },
        { label: "Side", render: (t) => side(t.side) },
        { label: "Size", num: true, render: (t) => String(t.qty) },
        { label: "Strategy", render: (t) => t.strategyName, cls: "wrap" },
        { label: "Entry", num: true, render: (t) => price(t.entryPrice) },
        { label: "Exit", num: true, render: (t) => price(t.exitPrice) },
        { label: "Held", num: true, render: (t) => (has(t.exitT) ? duration(t.exitT - t.entryT) : "open") },
        { label: "Closed by", render: (t) => (t.exitReason ? pill(words(t.exitReason)) : pill("Open")) },
        { label: "Result", num: true, render: (t) => signed(t.pnl), tone: (t) => t.pnl },
        { label: "In risk", num: true, render: (t) => rMult(t.rMultiple), tone: (t) => t.rMultiple },
        { label: "Why it was taken", render: (t) => t.thesis ?? "", cls: "reason" },
        { label: "Review afterwards", render: (t) => t.reflection ?? "", cls: "reason" },
      ],
      ui.extra.trades ?? [],
      "No trades yet."
    )
  );
}

// ------------------------------------------------------------------ strategies

const STATUS_LABEL = {
  live: "Trading",
  shadow: "Shadow testing",
  candidate: "Candidate",
  retired: "Retired",
};
const ORIGIN_LABEL = { seed: "Built in", mutation: "Variation", llm: "Proposed by the LLM", user: "Your idea" };

function renderStrategies() {
  const order = { live: 0, shadow: 1, candidate: 2, retired: 3 };
  const rows = [...(ui.extra.strategies ?? [])].sort(
    (a, b) => order[a.status] - order[b.status] || b.belief.probPositive - a.belief.probPositive
  );
  $("strategies").replaceChildren(
    table(
      [
        {
          label: "Strategy",
          cls: "wrap",
          render: (s) => el("span", { title: s.description }, s.name),
        },
        { label: "Side", render: (s) => side(s.side) },
        { label: "Status", render: (s) => pill(STATUS_LABEL[s.status] ?? s.status) },
        { label: "Origin", render: (s) => ORIGIN_LABEL[s.origin] ?? s.origin },
        { label: "Estimated chance its average is above zero", num: true, render: (s) => (s.belief.n > 0 ? pct(s.belief.probPositive) : "—") },
        { label: "Live results", num: true, render: (s) => (s.forward.n ? String(s.forward.n) : "0") },
        { label: "Live average", num: true, render: (s) => rMult(s.forward.avgR), tone: (s) => s.forward.avgR },
        { label: "Live win rate", num: true, render: (s) => pct(s.forward.winRate) },
        { label: "Backtest trades", num: true, render: (s) => (s.backtest ? String(s.backtest.trades) : "—") },
        { label: "Backtest, seen data", num: true, render: (s) => rMult(s.backtest?.inSampleAvgR), tone: (s) => s.backtest?.inSampleAvgR },
        { label: "Backtest, unseen data", num: true, render: (s) => rMult(s.backtest?.outSampleAvgR), tone: (s) => s.backtest?.outSampleAvgR },
        { label: "Real trades", num: true, render: (s) => String(s.real.trades) },
        { label: "Real result", num: true, render: (s) => (s.real.trades ? signed(s.real.pnl) : "—"), tone: (s) => s.real.pnl },
        { label: "Note", render: (s) => s.notes ?? "", cls: "reason" },
      ],
      rows,
      "No strategies loaded."
    ),
    // CFTC Rule 4.41: next to any simulated or hypothetical results.
    el("p", { class: "hypothetical" }, HYPOTHETICAL_NOTICE)
  );
}

// ------------------------------------------------------------------ learning

function renderLearning() {
  const d = ui.extra.learning;
  if (!d) return;
  const c = d.calibration;

  const verdict = !c || c.n === 0
    ? "The classifier has not been graded yet. Every opportunity it scores is followed to its outcome, traded or not, and the results appear here."
    : c.n < d.minSamples
      ? `Graded on ${c.n} of the ${d.minSamples} outcomes needed before its probabilities are corrected. Until then it is used only as a screen.`
      : c.trusted
        ? `The classifier separates winners from losers (AUC ${c.auc.toFixed(2)}). Its probabilities are being corrected to match actual win rates.`
        : `The classifier is not separating winners from losers (AUC ${c.auc.toFixed(2)}; 0.50 is a coin flip). Its probabilities are not being relied on.`;

  $("calibration-summary").replaceChildren(
    el("p", { class: "verdict", text: verdict }),
    ...(c && c.n > 0
      ? [
          fact("Outcomes graded", num.format(c.n)),
          fact("Drawn from", ui.state?.status.calibration?.source === "history" ? "replayed history" : "live results"),
          fact("Separation (AUC)", c.auc.toFixed(2)),
          fact("Overall win rate", pct(c.baseRate)),
          fact("Average win", rMult(c.avgWinR)),
          fact("Average loss", rMult(c.avgLossR)),
        ]
      : [])
  );

  const box = $("calibration-chart");
  if (ui.tables.calibration) {
    dataTable(box, {
      columns: [
        { key: "range", label: "Probability given" },
        { key: "n", label: "Opportunities", num: true },
        { key: "won", label: "Actually won", num: true },
        { key: "avg", label: "Average result", num: true },
      ],
      rows: d.bins.map((b) => ({
        range: `${pct(b.lo)} to ${pct(b.hi)}`,
        n: String(b.n),
        won: pct(b.winRate),
        avg: rMult(b.avgR),
      })),
      emptyText: "No graded opportunities yet.",
    });
  } else {
    reliabilityChart(box, { bins: d.bins, emptyText: "No graded opportunities yet." });
  }

  $("lessons").replaceChildren(
    ...(d.lessons.length
      ? d.lessons.map((l) =>
          el(
            "div",
            { class: `lesson ${l.status === "retired" ? "retired" : ""}`.trim() },
            el("div", { class: "lesson-text", text: l.text }),
            el("div", {
              class: "lesson-meta",
              text:
                l.uses > 0
                  ? `Applied to ${l.uses} trade${l.uses === 1 ? "" : "s"}, averaging ${rMult(l.sumR / l.uses)}${l.status === "retired" ? ". Retired for losing." : ""}`
                  : "Not yet applied to a trade",
            })
          )
        )
      : [el("div", { class: "empty", text: "No lessons yet. After each closed trade the LLM reviews it and records anything worth keeping." })])
  );

  const last = d.lab.last;
  $("lab-summary").replaceChildren(
    fact("Experiments run", num.format(d.experimentCount)),
    fact("Last cycle", last ? `${stamp(last.at)} CT` : "not yet"),
    ...(last && !last.skipped
      ? [
          fact("Tested", String(last.tested)),
          fact("Admitted to shadow", String(last.passed.length)),
          fact("Promoted to trading", String(last.promoted.length)),
          fact("Demoted", String(last.demoted.length)),
          fact("Retired", String(last.retired.length)),
        ]
      : last?.skipped
        ? [fact("Status", last.skipped)]
        : [])
  );
  $("lab-run").disabled = d.lab.running;
  $("lab-run").textContent = d.lab.running ? "Research cycle running…" : "Run a research cycle now";

  $("experiments").replaceChildren(
    table(
      [
        { label: "Time (CT)", render: (e) => stamp(e.t) },
        { label: "Strategy", render: (e) => e.strategyName, cls: "wrap" },
        { label: "Origin", render: (e) => ORIGIN_LABEL[e.origin] ?? e.origin },
        { label: "Verdict", render: (e) => pill(e.verdict === "pass" ? "Passed" : e.verdict === "invalid" ? "Invalid" : "Failed") },
        { label: "Seen data", num: true, render: (e) => rMult(e.inSample?.avgR), tone: (e) => e.inSample?.avgR },
        { label: "Unseen data", num: true, render: (e) => rMult(e.outSample?.avgR), tone: (e) => e.outSample?.avgR },
        { label: "Trades", num: true, render: (e) => (e.inSample ? String((e.inSample.trades ?? 0) + (e.outSample?.trades ?? 0)) : "—") },
        { label: "Why", render: (e) => e.notes ?? "", cls: "reason" },
      ],
      d.experiments,
      "No experiments yet. The lab needs about a week of price history before it starts."
    )
  );
}

// ------------------------------------------------------------------ models

const MODEL_STATUS = { champion: "In use", challenger: "Being compared", benched: "Set aside" };
const shortModel = (m) => String(m).split("/").pop();
const odds = (x) => (!has(x) ? "—" : x >= 1000 ? "over 1,000 to 1" : x >= 1 ? `${x.toFixed(1)} to 1` : `1 to ${(1 / Math.max(x, 1e-6)).toFixed(1)}`);

function championCard(title, role, note) {
  const c = role.champion;
  const s = role.models.find((m) => m.model === c.model);
  const graded = s?.graded ?? 0;
  return el(
    "div",
    { class: "position" },
    el(
      "div",
      { class: "position-head" },
      el("span", { class: "position-title" }, title, " ", el("span", { class: "muted", text: c.model })),
      pill(c.measured ? "Measured" : `Not yet measured: ${graded} of ${role.minSamples} graded`)
    ),
    el("p", { class: "thesis", text: c.reason }),
    note ? el("p", { class: "muted", text: note }) : null
  );
}

/**
 * Whether the model is worth having, against the two rules that need no
 * model: take everything the classifier passes, or take nothing. Each claim
 * is made only at the odds a change of model would need.
 */
function earnsItsPlace(m, role) {
  if (m.graded < role.minSamples || !m.vsRules) return "That is too few to conclude anything.";
  const { takeAll, takeNone } = m.vsRules;
  const times = (x) => (x >= 1000 ? "over 1,000" : num.format(Math.round(x)));
  if (takeNone.evidenceWorse >= role.evidence) {
    return `After its own cost, following it did worse than taking no trades at all, at odds of ${times(takeNone.evidenceWorse)} to 1. The opportunities themselves are losing money, which no choice of model will fix.`;
  }
  if (takeAll.evidenceWorse >= role.evidence) {
    return `After its own cost, following it did worse than taking every trade the classifier passed, at odds of ${times(takeAll.evidenceWorse)} to 1. The LLM is taking away from the classifier.`;
  }
  const weakest = Math.min(takeAll.evidenceBetter, takeNone.evidenceBetter);
  if (weakest >= role.evidence) {
    return `After its own cost it beat both, at odds of at least ${times(weakest)} to 1. The LLM is adding to what the classifier does alone.`;
  }
  return `Neither difference is more than chance would produce (odds of ${role.evidence} to 1 are required), so the LLM has not been shown to add anything to the classifier.`;
}

function renderModels() {
  const d = ui.extra.models;
  if (!d) return;
  const entry = d.entry;
  const champ = entry.models.find((m) => m.model === entry.champion.model);

  $("models-champions").replaceChildren(
    ...(d.comparing
      ? []
      : [el("div", { class: "empty", text: "Comparison is switched off (MODEL_ARENA=false). The configured models are used as they are." })]),
    championCard("Trade decisions:", entry, "Session briefings follow this model."),
    championCard("Reviews of open positions:", d.review, "Reviews of closed trades follow this model.")
  );

  // Does an LLM earn its place at all?
  let verdict;
  if (!champ || champ.graded === 0) {
    verdict = "No decision has been graded yet. Each opportunity the classifier passes is put to every model, and the answers are graded once its outcome is known.";
  } else {
    const lead = `Over ${champ.graded} graded decisions, following ${shortModel(champ.model)} was worth ${rMult(champ.value)} a decision. Taking every trade the classifier passed would have been worth ${rMult(champ.baseline)}, and taking none, nothing.`;
    verdict = lead + " " + earnsItsPlace(champ, entry);
  }
  $("models-verdict").textContent = verdict;

  const box = $("models-chart");
  const rows = [...entry.models].sort((a, b) => b.netValue - a.netValue);
  if (ui.tables.models) {
    dataTable(box, {
      columns: [
        { key: "model", label: "Model" },
        { key: "status", label: "Status" },
        { key: "graded", label: "Graded", num: true },
        { key: "value", label: "Worth per decision", num: true },
        { key: "range", label: "Likely range", num: true },
      ],
      rows: rows.map((m) => ({
        model: m.model,
        status: MODEL_STATUS[m.status],
        graded: String(m.graded),
        value: m.graded ? rMult(m.value) : "—",
        range: m.graded > 1 ? `${rMult(m.interval[0])} to ${rMult(m.interval[1])}` : "—",
      })),
      emptyText: "No models configured.",
    });
  } else {
    const graded = rows.filter((m) => m.graded > 0);
    intervalChart(box, {
      items: graded.map((m) => ({
        label: shortModel(m.model),
        note: `${MODEL_STATUS[m.status].toLowerCase()}, ${m.graded} graded`,
        value: m.value,
        lo: m.interval[0],
        hi: m.interval[1],
        emphasized: m.status === "champion",
        rows: [
          { name: "said take", value: pct(m.actRate) },
          { name: "cost a decision", value: cost(m.avgCostUsd) },
        ],
      })),
      refs: graded.length
        ? [
            { value: 0, label: "take nothing" },
            { value: entry.baseline, label: "take everything" },
          ]
        : [],
      formatValue: (v) => rMult(v),
      axisLabel: "Worth of following the model, in R per decision. Lines show the likely range.",
      emptyText: "No decision has been graded yet.",
    });
  }

  const p = d.replay.progress;
  const c = d.replay.classifier;
  $("models-replay").replaceChildren(
    fact("History replayed", p.cases ? `${num.format(p.scored)} of ${num.format(p.cases)} scored` : "none stored yet"),
    fact("Put to every model", `${p.decided} of ${p.target}`),
    ...(c.n >= 20
      ? [
          fact("Classifier on history (AUC)", c.auc.toFixed(2)),
          fact("Passed by the classifier", pct(c.passRate)),
          fact("Average of what it passed", rMult(c.avgRPassed), tone(c.avgRPassed)),
          fact("Average of everything", rMult(c.avgR), tone(c.avgR)),
        ]
      : [])
  );

  const columns = (role) => [
    { label: "Model", render: (m) => m.model, cls: "wrap" },
    { label: "Status", render: (m) => pill(MODEL_STATUS[m.status]) },
    { label: "Graded", num: true, render: (m) => String(m.graded) },
    { label: "Live", num: true, render: (m) => String(m.live) },
    { label: "From history", num: true, render: (m) => String(m.history) },
    { label: "Awaiting outcome", num: true, render: (m) => String(m.pending) },
    { label: role === "entry" ? "Said take" : "Said exit", num: true, render: (m) => (m.graded ? pct(m.actRate) : "—") },
    {
      label: role === "entry" ? "Average of what it took" : "Average of its exits",
      num: true,
      render: (m) => rMult(m.avgActR),
      tone: (m) => m.avgActR,
    },
    { label: "Worth per decision", num: true, render: (m) => (m.graded ? rMult(m.value) : "—"), tone: (m) => m.value },
    {
      label: "Against the model in use",
      num: true,
      render: (m) => (m.vsChampion && m.vsChampion.n ? rMult(m.vsChampion.diff) : "—"),
      tone: (m) => m.vsChampion?.diff,
    },
    { label: "Shared cases", num: true, render: (m) => (m.vsChampion ? String(m.vsChampion.n) : "—") },
    { label: "Answered differently", num: true, render: (m) => (m.vsChampion?.n ? pct(m.vsChampion.disagreement) : "—") },
    { label: "Odds it is better", num: true, render: (m) => (m.vsChampion?.n >= 2 ? odds(m.vsChampion.evidenceBetter) : "—") },
    { label: "Cost a decision", num: true, render: (m) => (m.avgCostUsd ? cost(m.avgCostUsd) : "—") },
    { label: "Speed", num: true, render: (m) => (m.avgLatencyMs ? `${(m.avgLatencyMs / 1000).toFixed(1)} s` : "—") },
  ];
  const byValue = (list) => [...list].sort((a, b) => (b.graded ? b.netValue : -9) - (a.graded ? a.netValue : -9));
  $("models-entry").replaceChildren(table(columns("entry"), byValue(entry.models), "No models configured."));
  $("models-review-table").replaceChildren(
    table(columns("review"), byValue(d.review.models), "No models configured.")
  );

  $("models-ideation").replaceChildren(
    table(
      [
        { label: "Model", render: (m) => m.model, cls: "wrap" },
        { label: "Times asked", num: true, render: (m) => String(m.calls) },
        { label: "Strategies proposed", num: true, render: (m) => String(m.proposals) },
        { label: "Not valid", num: true, render: (m) => String(m.invalid) },
        { label: "Passed testing", num: true, render: (m) => String(m.admitted) },
        { label: "Share that passed", num: true, render: (m) => (m.proposals ? pct(m.admitRate, 1) : "—") },
        { label: "Cost each time", num: true, render: (m) => (m.avgCostUsd ? cost(m.avgCostUsd) : "—") },
      ],
      d.ideation,
      "No models configured."
    )
  );

  const JOB = { entry: "Trade decisions", review: "Position reviews" };
  $("models-changes").replaceChildren(
    table(
      [
        { label: "Time (CT)", render: (c) => stamp(c.t) },
        { label: "Job", render: (c) => JOB[c.role] ?? c.role },
        { label: "From", render: (c) => c.from ?? "—" },
        { label: "To", render: (c) => c.to },
        { label: "Why", render: (c) => c.reason, cls: "reason" },
      ],
      d.changes,
      "No change yet. The model in use changes only when the evidence calls for it."
    )
  );
}

// ------------------------------------------------------------------ costs

function renderCosts() {
  const d = ui.extra.costs;
  if (!d) return;
  const sum = (rows, pred) => rows.filter(pred).reduce((a, r) => a + r.cost, 0);
  const calls = (rows, pred) => rows.filter(pred).reduce((a, r) => a + r.calls, 0);
  const jev = (r) => r.kind === "jev";
  const llm = (r) => r.kind === "llm";
  const month = sum(d.month, () => true);
  const note = d.simulated ? "estimated from simulated calls" : "";

  $("cost-kpis").replaceChildren(
    tile("Spent today", cost(d.ai.spentToday), `Daily limit ${money(d.ai.dailyBudgetUsd, usd2)}`),
    tile("Spent this month", cost(d.ai.spentMonth), `Monthly limit ${money(d.ai.monthlyBudgetUsd, usd2)}`),
    tile("Projected per month", cost(d.projectedMonthly), note || "at the last 7 days' rate"),
    tile("Classifier, 30 days", cost(sum(d.month, jev)), `${num.format(calls(d.month, jev))} calls`),
    tile("LLM, 30 days", cost(sum(d.month, llm)), `${num.format(calls(d.month, llm))} calls`),
    tile(
      "Classifier share of calls",
      calls(d.month, () => true) ? pct(calls(d.month, jev) / calls(d.month, () => true)) : "—",
      month > 0 ? `for ${pct(sum(d.month, jev) / month, 1)} of the cost` : ""
    )
  );

  const box = $("cost-chart");
  if (ui.tables.costs) {
    dataTable(box, {
      columns: [
        { key: "day", label: "Day" },
        { key: "cost", label: "Spent", num: true },
        { key: "calls", label: "Calls", num: true },
      ],
      rows: [...d.daily].reverse().map((x) => ({ day: x.day, cost: cost(x.cost), calls: num.format(x.calls) })),
      emptyText: "No AI calls yet.",
    });
  } else {
    columnChart(box, {
      items: d.daily.map((x) => ({
        label: x.day.slice(5).replace("-", "/"),
        title: x.day,
        value: x.cost,
        extra: [{ name: "calls", value: num.format(x.calls) }],
      })),
      formatValue: (v) => cost(v),
      seriesName: "spent",
      emptyText: "No AI calls yet.",
    });
  }

  const PURPOSE = {
    gate: "Scoring opportunities",
    news: "Scoring headlines",
    review: "Checking open positions",
    entry: "Deciding whether to trade",
    "entry-compare": "Comparing models on trade decisions",
    "entry-replay": "Comparing models on replayed history",
    "review-compare": "Comparing models on position reviews",
    reflection: "Reviewing closed trades",
    briefing: "Session briefing",
    ideation: "Inventing strategies",
  };
  $("cost-table").replaceChildren(
    table(
      [
        { label: "Used for", render: (r) => PURPOSE[r.purpose] ?? r.purpose },
        { label: "Model", render: (r) => r.model },
        { label: "Calls", num: true, render: (r) => num.format(r.calls) },
        { label: "Failed", num: true, render: (r) => num.format(r.failures) },
        { label: "Tokens in", num: true, render: (r) => num.format(r.inputTokens) },
        { label: "Tokens out", num: true, render: (r) => num.format(r.outputTokens) },
        { label: "Average per call", num: true, render: (r) => (r.calls ? cost(r.cost / r.calls) : "—") },
        { label: "Typical speed", num: true, render: (r) => (r.avgLatencyMs ? `${num.format(r.avgLatencyMs)} ms` : "—") },
        { label: "Total", num: true, render: (r) => cost(r.cost) },
      ],
      d.month,
      "No AI calls yet."
    )
  );
}

// ------------------------------------------------------------------ news and log

function renderNews() {
  const d = ui.extra.news;
  if (!d) return;
  const now = ui.state?.status.now ?? Date.now();
  $("calendar").replaceChildren(
    table(
      [
        { label: "When (CT)", render: (e) => stamp(e.t) },
        { label: "Release", render: (e) => e.title, cls: "wrap" },
        { label: "Impact", render: (e) => pill(e.impact) },
        { label: "Forecast", num: true, render: (e) => e.forecast ?? "—" },
        { label: "Previous", num: true, render: (e) => e.previous ?? "—" },
        {
          label: "In",
          num: true,
          render: (e) => (e.t >= now ? duration(e.t - now) : "released"),
        },
      ],
      d.calendar,
      "No calendar loaded. The engine is assuming a release at each usual release time."
    )
  );
  $("headlines").replaceChildren(
    table(
      [
        { label: "Time (CT)", render: (h) => stamp(h.t) },
        { label: "Headline", render: (h) => h.title, cls: "reason" },
        { label: "Source", render: (h) => h.source },
        { label: "Market-moving", num: true, render: (h) => (h.classified ? pct(h.relevance) : "—") },
        { label: "Impact, 0 to 3", num: true, render: (h) => (h.classified ? Number(h.impact).toFixed(1) : "—") },
        { label: "Effect on stocks", render: (h) => (h.classified ? pill(h.direction) : "") },
      ],
      d.headlines,
      "No headlines scored yet."
    )
  );
}

function renderLog() {
  const LEVEL = { info: "Info", warn: "Warning", error: "Error" };
  $("events").replaceChildren(
    table(
      [
        { label: "Time (CT)", render: (e) => stamp(e.t) },
        { label: "Level", render: (e) => pill(LEVEL[e.level] ?? e.level) },
        { label: "Part", render: (e) => e.scope },
        { label: "What happened", render: (e) => e.msg, cls: "reason" },
      ],
      ui.extra.events ?? [],
      "Nothing logged yet."
    )
  );
}

// ------------------------------------------------------------------ loading

const LOADERS = {
  account: async () => {
    await loadAccounts();
    renderAccount();
  },
  overview: async () => {
    const [equity, bars] = await Promise.all([
      get("/api/equity?days=30"),
      ui.symbol ? get(`/api/bars?symbol=${encodeURIComponent(ui.symbol)}&tf=5m&limit=400`) : null,
    ]);
    ui.extra.equity = equity;
    ui.extra.bars = bars;
    renderEquity();
    renderPrice();
  },
  decisions: async () => {
    const [candidates, funnel] = await Promise.all([get("/api/candidates?limit=200"), get("/api/funnel")]);
    ui.extra.candidates = candidates;
    ui.extra.funnel = funnel;
    renderFunnel();
    renderDecisions();
  },
  trades: async () => {
    const [trades, daily] = await Promise.all([get("/api/trades?limit=200"), get("/api/daily?limit=60")]);
    ui.extra.trades = trades;
    ui.extra.daily = daily;
    renderTrades();
  },
  strategies: async () => {
    ui.extra.strategies = await get("/api/strategies");
    renderStrategies();
  },
  learning: async () => {
    ui.extra.learning = await get("/api/learning");
    renderLearning();
  },
  models: async () => {
    ui.extra.models = await get("/api/models");
    renderModels();
  },
  costs: async () => {
    ui.extra.costs = await get("/api/costs");
    renderCosts();
  },
  news: async () => {
    ui.extra.news = await get("/api/news");
    renderNews();
  },
  log: async () => {
    ui.extra.events = await get("/api/events?limit=200");
    renderLog();
  },
};

async function loadTab() {
  try {
    await LOADERS[ui.tab]?.();
  } catch (e) {
    console.error(e);
  }
}

let offline = false;
let engineStartedAt = 0;
async function refresh() {
  try {
    const s = await get("/api/state");
    ui.state = s;
    // The engine has restarted since this page loaded: its code and token
    // may be out of date, so the page loads itself afresh.
    const startedAt = s.status?.startedAt;
    if (engineStartedAt && startedAt && startedAt !== engineStartedAt) {
      location.reload();
      return;
    }
    if (startedAt) engineStartedAt = startedAt;
    if (offline) {
      offline = false;
      toast("Reconnected to the engine");
    }
    renderHeader(s);
    renderSymbolPicker(s);
    if (ui.tab === "overview") renderOverview(s);
    if (ui.tab === "account") renderAccount();
  } catch (e) {
    if (!offline) {
      offline = true;
      $("banners").replaceChildren(
        el(
          "div",
          { class: "banner banner-critical" },
          el("strong", { text: "Engine not responding" }),
          el("span", { text: "The dashboard cannot reach the engine. Positions keep their stops at the broker." })
        )
      );
    }
  }
}

// ------------------------------------------------------------------ wiring

function selectTab(name) {
  ui.tab = name;
  for (const t of document.querySelectorAll(".tab")) {
    t.setAttribute("aria-selected", String(t.dataset.tab === name));
  }
  for (const p of document.querySelectorAll(".panel")) p.hidden = p.id !== `tab-${name}`;
  try {
    localStorage.setItem("tab", name);
  } catch {
    // storage may be unavailable; the tab still works
  }
  if (ui.state && name === "overview") renderOverview(ui.state);
  loadTab();
}

for (const t of document.querySelectorAll(".tab")) {
  t.addEventListener("click", () => selectTab(t.dataset.tab));
}

const RERENDER = {
  equity: renderEquity,
  funnel: renderFunnel,
  daily: renderTrades,
  calibration: renderLearning,
  costs: renderCosts,
  models: renderModels,
};
for (const b of document.querySelectorAll(".table-toggle")) {
  b.setAttribute("aria-pressed", "false");
  b.addEventListener("click", () => {
    const key = b.dataset.for;
    ui.tables[key] = !ui.tables[key];
    b.setAttribute("aria-pressed", String(ui.tables[key]));
    b.textContent = ui.tables[key] ? "Chart" : "Table";
    RERENDER[key]?.();
  });
}

for (const b of document.querySelectorAll("#decision-filter button")) {
  b.addEventListener("click", () => {
    ui.filter = b.dataset.filter;
    for (const x of document.querySelectorAll("#decision-filter button")) {
      x.setAttribute("aria-pressed", String(x === b));
    }
    renderDecisions();
  });
}

$("lab-run").addEventListener("click", async () => {
  const r = await post("/api/lab/run");
  toast(r.ok ? "Research cycle started" : "Could not start a research cycle");
  setTimeout(loadTab, 1500);
});

$("models-review").addEventListener("click", async () => {
  const r = await post("/api/models/review");
  toast(
    !r.ok
      ? "Could not re-examine the evidence"
      : r.changes.length
        ? `Changed to ${r.changes.map((c) => c.to).join(", ")}`
        : "No change: the evidence does not call for one"
  );
  await loadTab();
});

$("theme-toggle").addEventListener("click", () => {
  const root = document.documentElement;
  const dark =
    root.dataset.theme === "dark" ||
    (!root.dataset.theme && window.matchMedia("(prefers-color-scheme: dark)").matches);
  root.dataset.theme = dark ? "light" : "dark";
  try {
    localStorage.setItem("theme", root.dataset.theme);
  } catch {
    // ignore
  }
  themePriceChart();
  renderPrice();
});

try {
  const saved = localStorage.getItem("theme");
  if (saved === "light" || saved === "dark") document.documentElement.dataset.theme = saved;
  const tab = localStorage.getItem("tab");
  if (tab && LOADERS[tab]) ui.tab = tab;
} catch {
  // ignore
}

let resizeTimer;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    renderEquity();
    if (ui.tab !== "overview") loadTab();
  }, 150);
});

selectTab(ui.tab);
await loadAccounts();
await refresh();
await loadTab();
setInterval(refresh, 2000);
setInterval(loadTab, 6000);
setInterval(loadAccounts, 30000);
