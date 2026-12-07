/*
 * Tick Vision console: the frame around the views.
 *
 * Reads the engine's JSON API on timers and draws the header, the two rails
 * and the footer. The views in the middle (profile, edge, price…) are
 * built the first time they are opened and refresh only while shown. The
 * console changes nothing about trading: asking a question reads a
 * snapshot, an idea added on the Edge view joins the lab's forward test, and
 * the controls are at /classic.
 */

import { HYPOTHETICAL_NOTICE } from "./hypothetical.js";
import {
  $, compact, cost, countdown, duration, el, get, has, hm, meter, money, num, pct, px, rMult,
  sessionPhase, sideTag, signed, stat, svg, tag, tone,
} from "/lib.js";
import { askConsole } from "/ask.js";
import { edgeView } from "/edge.js";
import { profileView } from "/profile.js";
import { VIEWS } from "/views.js";

const STORE = "market-ai-console";
const saved = (() => {
  try {
    return JSON.parse(localStorage.getItem(STORE) ?? "{}");
  } catch {
    return {};
  }
})();
function remember(patch) {
  Object.assign(saved, patch);
  try {
    localStorage.setItem(STORE, JSON.stringify(saved));
  } catch {
    // Private windows may refuse; the console works without it.
  }
}

const ui = {
  state: null,
  stateAt: 0,
  linkMs: null,
  linkError: null,
  symbol: saved.symbol ?? null,
  tab: saved.tab ?? "profile",
  /** The account the account panels show; null is the engine's own */
  acct: saved.acct ?? null,
  events: [],
  calendar: [],
  views: new Map(),
  timer: null,
};

const asker = askConsole({ prefs: saved, remember });
$("ask-slot").replaceWith(asker.orb);
$("voice-slot").replaceWith(asker.screen);

const symbolListeners = new Set();
const ctx = {
  state: () => ui.state,
  symbol: () => ui.symbol,
  onSymbol: (fn) => symbolListeners.add(fn),
  setSymbol(sym) {
    if (!sym || sym === ui.symbol) return;
    ui.symbol = sym;
    remember({ symbol: sym });
    renderMarkets();
    for (const fn of symbolListeners) fn(sym);
  },
  prefs: saved,
  remember,
};

const TABS = [
  { key: "profile", label: "Profile", make: profileView },
  { key: "realmoney", label: "Real money", make: VIEWS.realMoney, hypothetical: true },
  { key: "edge", label: "Edge", make: edgeView, hypothetical: true },
  { key: "price", label: "Price", make: VIEWS.price },
  { key: "decisions", label: "Decisions", make: VIEWS.decisions },
  { key: "trades", label: "Trades", make: VIEWS.trades },
  { key: "strategies", label: "Strategies", make: VIEWS.strategies, hypothetical: true },
  { key: "models", label: "Models", make: VIEWS.models, hypothetical: true },
  { key: "lab", label: "Lab", make: VIEWS.lab, hypothetical: true },
  { key: "costs", label: "AI cost", make: VIEWS.costs },
  { key: "news", label: "News", make: VIEWS.news },
];

// ------------------------------------------------------------------ header

function chip(name, level, value, title = "", hot = false) {
  return el(
    "span",
    { class: `chip${hot ? " chip-hot" : ""}`, title },
    level ? el("i", { class: `dot dot-${level}` }) : null,
    name,
    el("b", { text: value })
  );
}

/** How many promoted strategies may send real orders, and why the closest may not. */
function clearedChip(prod) {
  const cleared = prod.filter((p) => p.cleared);
  const title = cleared.length
    ? `Cleared for real orders: ${cleared.map((p) => p.name).join(", ")}`
    : prod.length
      ? `None cleared for real orders.\n${prod.map((p) => `${p.name}: ${p.reason}`).join("\n")}`
      : "None cleared for real orders. No strategy has been promoted from shadow testing.";
  return chip("Real $", cleared.length ? "good" : "", String(cleared.length), title);
}

function renderChips() {
  const s = ui.state;
  if (!s) return;
  const st = s.status;
  const feed = st.simulated && !st.feed.connected
    ? chip("Feed", "", "replay done", st.feed.detail)
    : chip(
        "Feed",
        st.feed.connected ? (st.feed.streaming ? "good" : "warn") : "bad",
        st.feed.connected ? (st.simulated ? "sim" : st.feed.streaming ? "live" : "bars") : "down",
        st.feed.detail
      );
  const aiWord = st.ai.available ? "ready" : !st.ai.configured ? "no key" : /budget/i.test(st.ai.reason ?? "") ? "budget" : "paused";
  const chips = [
    feed,
    chip("Broker", st.broker.connected ? "good" : "bad", st.broker.connected ? st.broker.name : "offline", st.broker.detail),
    chip("AI", st.ai.available ? "good" : st.ai.configured ? "warn" : "bad", aiWord, st.ai.reason ?? `Spent ${cost(st.ai.spentToday)} today`),
    chip("News", st.news.calendarFresh ? "good" : "warn", st.news.calendarFresh ? "ok" : "stale", st.news.lastError ?? ""),
    chip("Mode", "", st.mode, st.mode === "live" ? "Orders go to Topstep" : "Simulated fills, no orders sent", st.mode === "live"),
    chip("Exec", "", st.autonomy === "approve" ? "approve" : "auto", st.autonomy === "approve" ? "Each trade waits for your approval" : "Trades without asking"),
    clearedChip(st.production ?? []),
  ];
  if (st.mode === "live") {
    if (s.account.armRequired) {
      chips.push(chip("Armed", s.account.armed ? "warn" : "", s.account.armed ? "yes" : "no", "Live orders are only sent when armed"));
    }
    chips.push(chip("VPN", !st.vpn.checked ? "warn" : st.vpn.active ? "bad" : "good", !st.vpn.checked ? "unchecked" : st.vpn.active ? "on" : "off", st.vpn.detail));
  }
  $("chips").replaceChildren(...chips);
}

function renderAlert() {
  const s = ui.state;
  const bad = [];
  const warn = [];
  if (ui.linkError) {
    bad.push(["Link lost", `No answer from the engine for ${duration(Date.now() - ui.stateAt)}. Showing the last reading.`]);
  }
  if (s) {
    const st = s.status;
    if (s.account.halted) bad.push(["Trading halted", s.account.haltReason ?? ""]);
    if (!st.broker.connected) bad.push(["Broker offline", st.broker.detail]);
    if (!st.feed.connected && !st.simulated) bad.push(["No market data", st.feed.detail]);
    if (!st.account.selected) bad.push(["No account selected", "Nothing is traded until one is chosen in Controls."]);
    if (st.mode === "live" && st.vpn.active) bad.push(["VPN detected", "Topstep prohibits it. Live orders are blocked."]);
    if (s.approvals.length) warn.push(["Approval waiting", `${s.approvals.length} trade${s.approvals.length === 1 ? "" : "s"} to approve in Controls.`]);
    if (st.simulated) warn.push(["Simulated data", "Prices are synthetic. Nothing here is evidence."]);
    if (st.account.guard?.enabled && st.account.guard.error) warn.push(["Other accounts unreadable", st.account.guard.error]);
    if (s.program?.inactivity?.warn) warn.push(["Account idle", `No trade for ${s.program.inactivity.days} days.`]);
  }
  const box = $("alert");
  const items = [...bad, ...warn];
  box.hidden = items.length === 0;
  box.className = `alert${bad.length ? "" : " alert-warn"}`;
  box.replaceChildren(...items.map(([t, d]) => el("span", {}, el("b", { text: t.toUpperCase() }), d)));
}

const clockFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

function tickClock() {
  const now = Date.now();
  const p = sessionPhase(now);
  $("clock").textContent = clockFmt.format(now);
  $("phase-label").textContent = p.label;
  $("phase-next").textContent = `${p.next} T−${countdown(p.at - now)}`;
  renderReleases();
  if (ui.linkError || (ui.stateAt && now - ui.stateAt > 15_000)) renderAlert();
}

// ------------------------------------------------------------------ left rail

/** Today's P&L on a 240° dial from the daily loss stop to the profit cap. */
const KINDS = { combine: "COMBINE", xfa: "EXPRESS", practice: "PRACTICE" };

/**
 * The state as the account panels show it: the engine's own account, or
 * another chosen in the switcher. An account traded beside it brings its own
 * numbers; one not traded has only the balance Topstep reports.
 */
function shown() {
  const s = ui.state;
  const list = s.accounts ?? [];
  const pick = list.find((a) => a.id === ui.acct && !a.main);
  if (!pick) return { ...s, chosen: list.find((a) => a.main) ?? null };
  if (!pick.view) return { ...s, chosen: pick, untraded: true };
  return {
    ...s,
    chosen: pick,
    account: pick.view.account,
    positions: pick.view.positions,
    performance: pick.view.performance,
    status: { ...s.status, account: { ...s.status.account, selected: { id: pick.id, name: pick.name } } },
  };
}

function accountSwitch(s) {
  const list = s.accounts ?? [];
  if (list.length < 2) return null;
  return el(
    "div",
    { class: "seg acct-seg", role: "group", "aria-label": "Account shown" },
    list.map((a) =>
      el("button", {
        type: "button",
        text: KINDS[a.kind] ?? a.kind,
        title: `${a.name}: ${money(a.balance, 2)}. ${a.detail}`,
        "aria-pressed": String(a.id === (s.chosen?.id ?? null)),
        onclick: () => {
          ui.acct = a.main ? null : a.id;
          remember({ acct: ui.acct });
          renderCore();
          renderGuards();
          renderProgram();
          renderPositions();
        },
      })
    )
  );
}

function renderCore() {
  const s = shown();
  const sw = accountSwitch(s);
  if (s.untraded) {
    const c = s.chosen;
    $("core-account").textContent = c.name;
    $("core-account").title = c.name;
    $("core").replaceChildren(
      ...(sw ? [sw] : []),
      el("div", { class: "acct-idle" },
        el("div", { class: "acct-idle-label", text: "BALANCE" }),
        el("div", { class: "acct-idle-value", text: money(c.balance, 2) }),
        el("p", { class: "acct-idle-note", text: c.detail }))
    );
    return;
  }
  const a = s.account;
  const named = s.status.account.selected?.name;
  const kinds = KINDS;
  $("core-account").textContent = named ?? "NO ACCOUNT";
  $("core-account").title = named ? `${named} · ${kinds[a.accountType] ?? a.accountType} $${num.format(a.accountSize / 1000)}K` : "";

  const lossEnd = Math.max(a.dailyLossBudget || 0, 1);
  const capEnd = has(a.dayProfitCap) && a.dayProfitCap > 0 ? a.dayProfitCap : lossEnd * 2;
  const W = 220;
  const cx = 110;
  const cy = 104;
  const R = 80;
  const start = 150;
  const sweep = 240;
  const frac = (v) => Math.max(0, Math.min(1, (v + lossEnd) / (lossEnd + capEnd)));
  const ang = (f) => ((start + f * sweep) * Math.PI) / 180;
  const pt = (f, r) => [cx + r * Math.cos(ang(f)), cy + r * Math.sin(ang(f))];
  const arc = (f0, f1, r) => {
    const [x0, y0] = pt(f0, r);
    const [x1, y1] = pt(f1, r);
    const large = Math.abs(f1 - f0) * sweep > 180 ? 1 : 0;
    return `M${x0.toFixed(2)},${y0.toFixed(2)} A${r},${r} 0 ${large} ${f1 > f0 ? 1 : 0} ${x1.toFixed(2)},${y1.toFixed(2)}`;
  };

  const root = svg("svg", { class: "ring", viewBox: `0 0 ${W} 186`, role: "img", "aria-label": `Profit and loss today ${signed(a.dayPnl)}` });
  for (let i = 0; i <= 48; i++) {
    const f = i / 48;
    const major = i % 8 === 0;
    const [x0, y0] = pt(f, R + 9);
    const [x1, y1] = pt(f, R + (major ? 15 : 12));
    root.appendChild(svg("line", { x1: x0, y1: y0, x2: x1, y2: y1, class: `tick${major ? " tick-major" : ""}` }));
  }
  root.appendChild(svg("path", { d: arc(0, 1, R), class: "track" }));
  const z = frac(0);
  const v = frac(a.dayPnl);
  if (Math.abs(v - z) > 0.001) {
    const color = a.dayPnl >= 0 ? "var(--good)" : "var(--bad)";
    root.appendChild(svg("path", { d: arc(Math.min(z, v), Math.max(z, v), R), class: "arc", stroke: color, style: `filter: drop-shadow(0 0 5px ${color})` }));
  }
  const [zx0, zy0] = pt(z, R - 6);
  const [zx1, zy1] = pt(z, R + 6);
  root.appendChild(svg("line", { x1: zx0, y1: zy0, x2: zx1, y2: zy1, class: "zero" }));
  root.appendChild(svg("circle", { cx, cy, r: 66, class: "orbit spin" }));
  root.appendChild(svg("circle", { cx, cy, r: 58, class: "inner" }));
  root.appendChild(svg("text", { x: cx, y: cy - 20, class: "cap", text: "DAY P&L" }));
  root.appendChild(svg("text", { x: cx, y: cy + 10, class: `hero ${tone(a.dayPnl)}`, text: signed(a.dayPnl, 0) }));
  root.appendChild(svg("text", { x: cx, y: cy + 28, class: "sub", text: `${signed(a.dayRealized, 0)} CLOSED` }));
  root.appendChild(svg("text", { x: cx, y: cy + 41, class: "sub", text: `${signed(a.unrealized, 0)} OPEN` }));
  const [lx, ly] = pt(0, R);
  const [rx, ry] = pt(1, R);
  root.appendChild(svg("text", { x: lx - 4, y: ly + 20, class: "end", text: `−${money(lossEnd)} STOP` }));
  root.appendChild(svg("text", { x: rx + 4, y: ry + 20, class: "end", "text-anchor": "end", text: has(a.dayProfitCap) ? `+${money(capEnd)} CAP` : "NO CAP" }));
  $("core").replaceChildren(...(sw ? [sw] : []), root);
}

function renderGuards() {
  const view = shown();
  if (view.untraded) {
    $("guards").replaceChildren(el("div", { class: "empty", text: "The engine does not trade this account, so it holds no limits for it." }));
    return;
  }
  const a = view.account;
  // Payout progress is the engine's own account's.
  const po = view.chosen?.main === false ? null : ui.state.program?.payout;
  const cushionF = a.maxLossLimit > 0 ? a.cushion / a.maxLossLimit : 1;
  const used = a.dailyLossBudget > 0 ? Math.max(-a.dayPnl, 0) / a.dailyLossBudget : 0;
  const rows = [
    meter("Loss-limit cushion", `${money(a.cushion)} / ${money(a.maxLossLimit)}`, cushionF,
      cushionF <= 0.25 ? "bad" : cushionF <= 0.5 ? "warn" : "",
      `The account fails at ${money(a.lossFloor)}. Equity is ${money(a.equity, 2)}.`),
    meter("Daily loss used", `${money(Math.max(-a.dayPnl, 0))} / ${money(a.dailyLossBudget)}`, used,
      used >= 1 ? "bad" : used >= 0.6 ? "warn" : "",
      "The engine stops for the day when this is used up."),
  ];
  if (has(a.profitTarget) && a.profitTarget > 0) {
    const f = a.totalProfit / a.profitTarget;
    rows.push(meter("Profit target", `${money(Math.max(a.totalProfit, 0))} / ${money(a.profitTarget)}`, f, f >= 1 ? "good" : "",
      `Best day so far ${money(a.bestDayProfit)}; it must stay under ${pct(a.consistencyPct)} of the target.`));
  } else if (po && has(po.winningDaysRequired)) {
    rows.push(meter("Winning days to payout", `${Math.min(po.winningDays, po.winningDaysRequired)} / ${po.winningDaysRequired}`,
      po.winningDays / po.winningDaysRequired, po.eligible ? "good" : "", `A day counts at ${money(po.winningDayUsd)} or more.`));
  }
  const capped = has(a.maxTradesPerDay) && a.maxTradesPerDay > 0;
  rows.push(meter("Trades today", capped ? `${a.tradesToday} / ${a.maxTradesPerDay}` : `${a.tradesToday} · no cap`, capped ? a.tradesToday / a.maxTradesPerDay : 0,
    capped && a.tradesToday >= a.maxTradesPerDay ? "warn" : "",
    a.tradable ? `${duration(a.minutesToHardClose * 60_000)} until positions must be flat.` : "The market is closed for this account."));
  $("guards").replaceChildren(...rows);
}

function renderProgram() {
  const view = shown();
  const prog = ui.state.program;
  const a = view.account;
  if (!prog) return;
  if (view.chosen && !view.chosen.main) {
    $("program-stage").textContent = `${KINDS[view.chosen.kind] ?? ""}`;
    $("program").replaceChildren(el("p", { class: "objective", text: view.chosen.detail }));
    return;
  }
  const short = { combine: "Combine", xfa: "Express", payouts: "Payouts", live: "Live" };
  const nodes = prog.stages.map((st) =>
    el(
      "div",
      { class: `stage-node${st.state === "current" ? " current" : st.state === "done" ? " done" : ""}`, title: `${st.label}: ${st.state}` },
      el("i"),
      short[st.key] ?? st.label
    )
  );
  $("program-stage").textContent = `${(a.accountType ?? "").toUpperCase()} · $${num.format(a.accountSize / 1000)}K`;
  $("program").replaceChildren(el("div", { class: "stages" }, nodes), el("p", { class: "objective", text: prog.objective ?? "" }));
}

function renderPositions() {
  const s = shown();
  if (s.untraded) {
    $("positions-count").textContent = "—";
    $("positions").replaceChildren(el("div", { class: "empty", text: "Not traded by the engine" }));
    return;
  }
  $("positions-count").textContent = s.positions.length ? `${s.positions.length} OPEN` : "FLAT";
  const perf = s.performance.all;
  const list = s.positions.length
    ? s.positions.map((p) => {
        const w = s.watchlist.find((x) => x.symbol === p.symbol);
        return el(
          "div",
          { class: "pos" },
          el("div", { class: "pos-head" }, sideTag(p.side), el("span", { class: "pos-sym", text: `${p.qty} ${p.vehicle ?? p.symbol}`, title: p.vehicle && p.vehicle !== p.symbol ? `${p.symbol}, held in ${p.vehicle}` : p.symbol }),
            el("span", { class: `pos-r ${tone(p.openR)}`, text: rMult(p.openR) })),
          el("div", { class: "pos-facts" },
            stat("Entry", px(p.entryPrice)), stat("Now", px(w?.price)), stat("Held", duration(s.status.now - p.entryT)),
            stat("Stop", px(p.stopPrice), "loss"), stat("Target", px(p.targetPrice), "gain"), stat("Bars", String(p.barsHeld ?? "—"))),
          el("div", { class: "pos-strat", text: p.strategyName ?? "", title: p.thesis ?? "" })
        );
      })
    : [el("div", { class: "empty", text: "No open positions" })];
  $("positions").replaceChildren(
    ...list,
    el("div", { class: "perf-line", title: "All closed trades on this account" },
      stat("Trades", String(perf.trades)),
      stat("Win", perf.trades ? pct(perf.winRate) : "—"),
      stat("Avg", perf.trades ? rMult(perf.avgR) : "—", tone(perf.avgR)),
      stat("P&L", perf.trades ? signed(perf.pnl, 0) : "—", tone(perf.pnl)))
  );
}

// ------------------------------------------------------------------ right rail

function renderMarkets() {
  const s = ui.state;
  if (!s) return;
  if (!ui.symbol || !s.status.symbols.includes(ui.symbol)) {
    ui.symbol = s.positions[0]?.symbol ?? s.status.symbols[0];
  }
  $("markets").replaceChildren(
    ...s.watchlist.map((w) => {
      const L = w.levels ?? {};
      const lo = L.dayLow;
      const hi = L.dayHigh;
      const at = (v) => (has(v) && has(lo) && hi > lo ? `${(Math.max(0, Math.min(1, (v - lo) / (hi - lo))) * 100).toFixed(1)}%` : null);
      const nowAt = at(w.price);
      const vwapAt = at(L.vwap);
      const c = w.context;
      const vs = c && has(c.price_vs_vwap_atr) ? `${c.price_vs_vwap_atr >= 0 ? "+" : "−"}${Math.abs(c.price_vs_vwap_atr).toFixed(1)} ATR VWAP` : "";
      return el(
        "div",
        {
          class: `mkt${w.symbol === ui.symbol ? " active" : ""}${w.stale ? " stale" : ""}`,
          role: "button",
          tabindex: "0",
          title: `${w.name}${w.sizes ? ` · trades in ${w.sizes.join(" or ")}` : ""}\nDay ${px(lo)} – ${px(hi)} · VWAP ${px(L.vwap)}\nPrior day ${px(L.priorLow)} – ${px(L.priorHigh)}`,
          onclick: () => ctx.setSymbol(w.symbol),
          onkeydown: (e) => (e.key === "Enter" || e.key === " ") && ctx.setSymbol(w.symbol),
        },
        el("span", { class: "mkt-sym", text: w.symbol }),
        el("div", { class: "rng", "aria-hidden": "true" },
          vwapAt ? el("i", { class: "rng-vwap", style: { left: vwapAt } }) : null,
          nowAt ? el("i", { class: "rng-now", style: { left: nowAt } }) : null),
        el("span", { class: "mkt-price", text: px(w.price) }),
        el("div", { class: "mkt-meta" },
          el("span", { text: w.stale ? "STALE" : w.holding ? "IN POSITION" : c ? String(c.regime).replaceAll("_", " ") : "WARMING UP" }),
          el("span", { text: vs }))
      );
    })
  );
}

function renderReleases() {
  const now = Date.now();
  const next = ui.calendar.filter((e) => e.t > now - 60_000).slice(0, 4);
  $("releases").replaceChildren(
    ...(next.length
      ? next.map((e) =>
          el("div", { class: "rel", title: `${e.title}\n${hm(e.t)} CT · forecast ${e.forecast ?? "—"} · previous ${e.previous ?? "—"}` },
            tag(e.impact === "High" ? "HIGH" : "MED", e.impact === "High" ? "tag-bad" : "tag-warn"),
            el("span", { class: "rel-title", text: e.title }),
            el("span", { class: "rel-time", text: e.t <= now ? "NOW" : e.t - now < 86_400_000 ? `T−${countdown(e.t - now)}` : hm(e.t) }))
        )
      : [el("div", { class: "empty", text: "Nothing scheduled" })])
  );
}

function renderActivity() {
  $("activity").replaceChildren(
    ...(ui.events.length
      ? ui.events.map((e) =>
          el("div", { class: `log-line log-${e.level}` },
            el("time", { text: hm(e.t) }), el("span", { class: "log-scope", text: e.scope }), e.msg)
        )
      : [el("div", { class: "empty", text: "Quiet" })])
  );
}

// ------------------------------------------------------------------ footer

function renderBus() {
  const s = ui.state;
  if (!s) return;
  const st = s.status;
  const lastBar = Math.max(...Object.values(st.feed.lastBarAt ?? {}).filter(has), 0);
  const lab = st.lab?.last;
  const cells = [
    ["Uptime", duration(st.now - st.startedAt)],
    ["Last bar", lastBar ? `${duration(st.now - lastBar - 60_000)} ago` : "—"],
    ["AI today", `${cost(st.ai.spentToday)} / ${money(st.ai.dailyBudgetUsd)}`],
    ["Month", `${cost(st.ai.spentMonth)} / ${money(st.ai.monthlyBudgetUsd)}`],
    ["Lab", lab ? `${hm(lab.at)} · ${lab.tested} tested · ${lab.passed?.length ?? 0} passed` : st.lab?.running ? "running" : "—"],
    ["Replay", `${st.replay?.decided ?? 0} / ${st.replay?.target ?? 0}`],
    ["Calibration", `${st.calibration?.n ?? 0} graded${st.calibration?.trusted ? " · trusted" : ""}`],
    ["Shadow", String(st.shadowTracking ?? 0)],
    ["Link", ui.linkError ? "lost" : has(ui.linkMs) ? `${Math.round(ui.linkMs)} ms` : "—"],
  ];
  $("bus").replaceChildren(...cells.map(([k, v]) => el("span", {}, k, el("b", { text: v }))));
}

// ------------------------------------------------------------------ loading

async function loadState() {
  const t0 = performance.now();
  try {
    ui.state = await get("/api/state");
    ui.linkMs = performance.now() - t0;
    ui.linkError = null;
    ui.stateAt = Date.now();
    // The engine has restarted since this page loaded: the page's code and
    // its control token may be out of date, so it loads itself afresh.
    const startedAt = ui.state.status?.startedAt;
    if (ui.engineStartedAt && startedAt && startedAt !== ui.engineStartedAt) {
      location.reload();
      return;
    }
    if (startedAt) ui.engineStartedAt = startedAt;
  } catch (e) {
    ui.linkError = String(e.message ?? e);
    renderAlert();
    renderBus();
    return;
  }
  asker.update(ui.state.ask);
  renderChips();
  renderAlert();
  renderCore();
  renderGuards();
  renderProgram();
  renderPositions();
  renderMarkets();
  renderBus();
}

async function loadEvents() {
  try {
    ui.events = await get("/api/events?limit=60");
    renderActivity();
  } catch {
    // The link state shows in the header; keep the last lines.
  }
}

async function loadCalendar() {
  try {
    const n = await get("/api/news");
    ui.calendar = [...(n.calendar ?? [])].sort((a, b) => a.t - b.t);
    renderReleases();
  } catch {
    // Kept from the last read.
  }
}

// ------------------------------------------------------------------ views

function renderTabs() {
  $("tabs").replaceChildren(
    ...TABS.map((t, i) =>
      el("button", {
        class: "tab",
        role: "tab",
        type: "button",
        "aria-selected": String(t.key === ui.tab),
        "aria-controls": `view-${t.key}`,
        onclick: () => selectTab(t.key),
      }, i < 10 ? el("kbd", { text: String((i + 1) % 10) }) : null, t.label)
    )
  );
}

function selectTab(key) {
  if (!TABS.some((t) => t.key === key)) key = "profile";
  ui.tab = key;
  remember({ tab: key });
  renderTabs();
  for (const t of TABS) {
    let box = document.getElementById(`view-${t.key}`);
    if (t.key !== key) {
      if (box) box.hidden = true;
      continue;
    }
    if (!box) {
      box = el("div", { class: "view", id: `view-${t.key}`, role: "tabpanel" });
      $("views").appendChild(box);
    }
    box.hidden = false;
    if (!ui.views.has(t.key)) {
      const v = t.make(ctx);
      ui.views.set(t.key, v);
      box.appendChild(v.el);
      // CFTC Rule 4.41: next to any simulated or hypothetical results.
      if (t.hypothetical) box.appendChild(el("p", { class: "hypothetical" }, HYPOTHETICAL_NOTICE));
    }
  }
  const view = ui.views.get(key);
  view.show?.();
  clearInterval(ui.timer);
  // The first load always runs; the timer pauses while the tab is hidden.
  view.refresh?.();
  ui.timer = setInterval(() => !document.hidden && view.refresh?.(), view.every ?? 30_000);
}

document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  // The voice screen covers the console and keeps its own keys.
  if (asker.isOpen) {
    asker.handleKey(e);
    return;
  }
  if (["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement?.tagName)) return;
  if (e.key === "v" || e.key === "V") {
    e.preventDefault();
    asker.listen();
    return;
  }
  if (e.key === "/") {
    e.preventDefault();
    asker.open({ typing: true });
    return;
  }
  const n = e.key === "0" ? 10 : Number(e.key);
  if (n >= 1 && n <= Math.min(TABS.length, 10)) selectTab(TABS[n - 1].key);
});

let resizeTimer;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => ui.views.get(ui.tab)?.resize?.(), 120);
});

document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  loadState();
  loadEvents();
  ui.views.get(ui.tab)?.refresh?.();
});

// ------------------------------------------------------------------ start

const every = (ms, fn) => setInterval(() => !document.hidden && fn(), ms);

await loadState();
selectTab(ui.tab);
loadEvents();
loadCalendar();
tickClock();
setInterval(tickClock, 1000);
every(3000, loadState);
every(10_000, loadEvents);
every(300_000, loadCalendar);
