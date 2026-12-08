/*
 * The console's views besides the profile. Each is built once, the first
 * time it is opened, and refreshes on a timer only while it is shown.
 */

import {
  columnChart, cost, ctOffset, duration, el, get, has, hm, lineChart, money, num, panel, pct, px, rMult,
  shortModel, sideTag, signed, stamp, stat, svg, table, tag, ticks, tone, words, showTip, hideTip,
} from "/lib.js";

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function seg(options, current, pick) {
  return el(
    "div",
    { class: "seg", role: "group" },
    options.map(([value, text]) =>
      el("button", { type: "button", text, "aria-pressed": String(value === current), onclick: () => pick(value) })
    )
  );
}

/** A panel whose body fills the space left, for tables and charts. */
function fillPanel(code, title, body, aside) {
  const p = panel(code, title, body);
  p.classList.add("fill");
  if (aside) p.querySelector(".panel-head").appendChild(aside);
  return p;
}

const tile = (label, value, note, cls = "") =>
  el("section", { class: "panel" }, stat(label, value, cls), note ? el("div", { class: "tile-note", text: note }) : null);

// ================================================================== price

function price(ctx) {
  const st = { tf: ctx.prefs.priceTf ?? "5m", key: "", lines: [] };
  const box = el("div", { class: "price-box" });
  const legend = el("div", { class: "legend" });
  const tfSeg = el("span");
  const title = el("span", { class: "panel-aside" });
  const p = panel("09", "Price", el("div", { class: "toolbar", style: { marginBottom: "8px" } }, el("span", { class: "ctl" }, el("span", { class: "ctl-label", text: "BARS" }), tfSeg), legend), box);
  p.classList.add("fill");
  p.querySelector(".panel-head").appendChild(title);

  let chart = null;
  let candles = null;
  let volume = null;

  function ensure() {
    if (chart || !window.LightweightCharts) return;
    const LC = window.LightweightCharts;
    const mono = css("--mono");
    chart = LC.createChart(box, {
      autoSize: true,
      layout: { background: { type: "solid", color: "transparent" }, textColor: css("--ink-3"), fontFamily: mono, fontSize: 10 },
      grid: { vertLines: { color: "rgba(239, 234, 223, 0.045)" }, horzLines: { color: "rgba(239, 234, 223, 0.045)" } },
      rightPriceScale: { borderColor: "rgba(239, 234, 223, 0.22)" },
      timeScale: { borderColor: "rgba(239, 234, 223, 0.22)", timeVisible: true, secondsVisible: false },
      crosshair: {
        mode: 0,
        vertLine: { color: "rgba(239, 234, 223, 0.3)", labelBackgroundColor: "#1a1d21" },
        horzLine: { color: "rgba(239, 234, 223, 0.3)", labelBackgroundColor: "#1a1d21" },
      },
    });
    volume = chart.addHistogramSeries({ priceFormat: { type: "volume" }, priceScaleId: "", color: "rgba(143, 168, 42, 0.35)", lastValueVisible: false, priceLineVisible: false });
    volume.priceScale().applyOptions({ scaleMargins: { top: 0.84, bottom: 0 } });
    candles = chart.addCandlestickSeries({
      upColor: css("--good"), downColor: css("--bad"), wickUpColor: css("--good"), wickDownColor: css("--bad"), borderVisible: false,
      priceLineColor: css("--cyan"),
    });
  }

  function renderTf() {
    tfSeg.replaceChildren(seg([["1m", "1M"], ["5m", "5M"]], st.tf, (v) => {
      st.tf = v;
      ctx.remember({ priceTf: v });
      st.key = "";
      renderTf();
      refresh();
    }));
  }

  async function refresh() {
    const sym = ctx.symbol();
    if (!sym) return;
    ensure();
    if (!candles) return;
    const [d, prof] = await Promise.all([
      get(`/api/bars?symbol=${sym}&tf=${st.tf}&limit=${st.tf === "1m" ? 900 : 1500}`),
      get(`/api/profile?symbol=${sym}&session=rth&days=2&rows=80`).catch(() => null),
    ]);
    title.textContent = `${sym} · ${st.tf.toUpperCase()} · CT`;
    const shift = (t) => Math.floor((t + ctOffset(t)) / 1000);
    const last = d.bars.at(-1);
    const key = `${sym}|${st.tf}|${d.bars.length}|${last?.t}|${last?.c}|${d.trades.length}`;
    const changedSymbol = !st.key.startsWith(`${sym}|${st.tf}|`);
    if (key !== st.key) {
      const following = changedSymbol || chart.timeScale().scrollPosition() > -3;
      st.key = key;
      candles.setData(d.bars.map((b) => ({ time: shift(b.t), open: b.o, high: b.h, low: b.l, close: b.c })));
      volume.setData(d.bars.map((b) => ({ time: shift(b.t), value: b.v, color: b.c >= b.o ? "rgba(212, 255, 58, 0.22)" : "rgba(255, 106, 61, 0.22)" })));
      const first = d.bars[0]?.t ?? 0;
      const bucket = st.tf === "1m" ? 60_000 : 300_000;
      const markers = [];
      for (const t of d.trades) {
        if (t.entryT >= first) {
          markers.push({ time: shift(Math.floor(t.entryT / bucket) * bucket), position: t.side === "long" ? "belowBar" : "aboveBar", shape: t.side === "long" ? "arrowUp" : "arrowDown", color: css(t.side === "long" ? "--good" : "--bad"), text: `${t.side === "long" ? "L" : "S"} ${t.qty}` });
        }
        if (has(t.exitT) && t.exitT >= first) {
          markers.push({ time: shift(Math.floor(t.exitT / bucket) * bucket), position: t.side === "long" ? "aboveBar" : "belowBar", shape: "circle", color: css("--ink-2"), text: signed(t.pnl, 0) });
        }
      }
      markers.sort((a, b) => a.time - b.time);
      candles.setMarkers(markers);
      if (changedSymbol) chart.timeScale().fitContent();
      else if (following) chart.timeScale().scrollToRealTime();
    }

    for (const line of st.lines) candles.removePriceLine(line);
    st.lines = [];
    const add = (value, color, t) => st.lines.push(candles.createPriceLine({ price: value, color, lineWidth: 1, lineStyle: 0, axisLabelVisible: true, title: t }));
    const prior = prof?.sessions?.filter((s) => s.complete).at(-1);
    const keys = [];
    if (prior) {
      add(prior.value.poc, css("--gold"), "pPOC");
      add(prior.value.vah, "rgba(212, 255, 58, 0.7)", "pVAH");
      add(prior.value.val, "rgba(212, 255, 58, 0.7)", "pVAL");
      keys.push(["--gold", `Prior RTH POC ${px(prior.value.poc)}`], ["--cyan", `Prior value ${px(prior.value.val)}–${px(prior.value.vah)}`]);
    }
    const open = d.trades.find((t) => t.status === "open");
    if (open) {
      add(open.entryPrice, css("--ink-2"), "Entry");
      add(open.stopPrice, css("--bad"), "Stop");
      add(open.targetPrice, css("--good"), "Target");
    }
    legend.replaceChildren(
      el("span", {}, el("i", { class: "key", style: { background: "var(--good)" } }), "Up"),
      el("span", {}, el("i", { class: "key", style: { background: "var(--bad)" } }), "Down"),
      ...keys.map(([c, t]) => el("span", {}, el("i", { class: "swatch-line", style: { background: `var(${c})` } }), t)),
      el("span", { text: "▲▼ entries · ● exits" })
    );
  }

  ctx.onSymbol(() => {
    st.key = "";
    refresh();
  });
  renderTf();
  return { el: p, every: 15_000, refresh };
}

// ================================================================== decisions

const STAGE_LABEL = { scout: "Scout", jev: "Classifier", llm: "Analyst", risk: "Risk", approval: "Approval", executed: "Traded" };
const ACTION_LABEL = { traded: "Traded", skipped: "Skipped", shadow: "Shadow", pending: "Waiting" };
const ACTION_TAG = { traded: "tag-good", skipped: "", shadow: "tag-cyan", pending: "tag-warn" };

function decisions(ctx) {
  const st = { filter: "all", rows: [], funnel: null };
  const funnelBox = el("div");
  const filterBox = el("span");
  const tableBox = el("div", { class: "table-box" });
  const left = panel("10", "Today's funnel", funnelBox,
    el("p", { class: "prose", style: { marginTop: "auto", paddingTop: "12px", fontSize: "11px" } },
      "Scouts check every strategy on each five-minute bar. The classifier scores what they find, the analyst reviews what passes, and the risk engine has the last word and sets the size."));
  const right = fillPanel("11", "Every opportunity, and why", tableBox, el("span", { style: { marginLeft: "auto" } }, filterBox));
  const root = el("div", { class: "split" }, left, right);

  function renderFunnel() {
    const f = st.funnel;
    if (!f) return;
    const top = Math.max(1, f.stages[0].n);
    const ramp = ["#ecffb0", "#e0ff7a", "#d4ff3a", "#a8cc2e", "#7f9a22"];
    funnelBox.replaceChildren(
      el("div", { class: "tile-note", style: { marginBottom: "10px" }, text: `Trading day ${f.day}` }),
      ...f.stages.map((s, i) =>
        el("div", { class: "funnel-row" },
          el("span", { class: "funnel-label", text: s.label }),
          el("span", { class: "funnel-n", text: num.format(s.n) }),
          el("div", { class: "funnel-track" }, el("div", { class: "funnel-fill", style: { width: `${(s.n / top) * 100}%`, background: ramp[i] ?? ramp.at(-1) } })))
      )
    );
  }

  function renderTable() {
    filterBox.replaceChildren(seg([["all", "ALL"], ["traded", "TRADED"], ["skipped", "SKIPPED"], ["shadow", "SHADOW"]], st.filter, (v) => {
      st.filter = v;
      renderTable();
    }));
    const rows = st.rows.filter((c) => st.filter === "all" || c.action === st.filter);
    tableBox.replaceChildren(
      table(
        [
          { label: "Time", render: (c) => stamp(c.t) },
          { label: "Mkt", render: (c) => c.symbol },
          { label: "Side", render: (c) => sideTag(c.side) },
          { label: "Strategy", render: (c) => c.strategyName, cls: "wrap" },
          { label: "Regime", render: (c) => words(c.regime) },
          { label: "Classifier", num: true, render: (c) => (has(c.jevP) ? pct(c.pCal ?? c.jevP) : "—") },
          { label: "Exp", num: true, render: (c) => rMult(c.expectedR), tone: (c) => c.expectedR },
          { label: "Analyst", render: (c) => (c.llmDecision ? `${c.llmDecision === "take" ? "Take" : "Skip"} ${pct(c.llmConfidence)}` : "—") },
          { label: "Stopped at", render: (c) => tag(STAGE_LABEL[c.stage] ?? c.stage) },
          { label: "Result", render: (c) => tag(ACTION_LABEL[c.action] ?? c.action, ACTION_TAG[c.action] ?? "") },
          { label: "Why", render: (c) => c.reason ?? "", cls: "reason" },
          { label: "Outcome", num: true, render: (c) => (c.outcome && c.outcome !== "expired" ? rMult(c.outcomeR) : c.outcome === "expired" ? "n/a" : "open"), tone: (c) => c.outcomeR },
        ],
        rows,
        "No opportunities yet"
      )
    );
  }

  return {
    el: root,
    every: 20_000,
    async refresh() {
      [st.funnel, st.rows] = await Promise.all([get("/api/funnel"), get("/api/candidates?limit=300")]);
      renderFunnel();
      renderTable();
    },
  };
}

// ================================================================== trades

function trades() {
  const equityBox = el("div", { class: "chart-box" });
  const dailyBox = el("div", { class: "chart-box" });
  const eqLegend = el("div", { class: "legend", style: { marginBottom: "6px" } },
    el("span", {}, el("i", { class: "swatch-line", style: { background: "var(--cyan)" } }), "Equity"),
    el("span", {}, el("i", { class: "swatch-line", style: { background: "var(--bad)" } }), "Loss limit"));
  const tableBox = el("div", { class: "table-box" });
  const top = el("div", { class: "cols-2", style: { height: "38%", minHeight: "180px" } },
    panel("12", "Equity against the loss limit", eqLegend, equityBox),
    panel("13", "Profit and loss by day", dailyBox));
  const root = el("div", { style: { display: "contents" } }, top, fillPanel("14", "Trades", tableBox));
  let data = null;

  function render() {
    if (!data) return;
    const { equity, daily, list } = data;
    lineChart(equityBox, {
      series: [
        { name: "Equity", color: css("--cyan"), glow: true, points: equity.map((e) => ({ t: e.t, v: e.equity })) },
        { name: "Loss limit", color: css("--bad"), width: 1.5, points: equity.map((e) => ({ t: e.t, v: e.lossFloor })) },
      ],
      format: (v) => money(v),
      emptyText: "No equity readings yet",
    });
    columnChart(dailyBox, {
      items: daily.filter((d) => d.trades > 0).map((d) => ({
        label: d.trading_day.slice(5).replace("-", "/"),
        title: d.trading_day,
        value: d.pnl,
        extra: [{ name: "trades", value: String(d.trades) }, { name: "won", value: String(d.wins) }, { name: "fees", value: money(d.fees, 2) }],
      })),
      format: (v) => signed(v, 0),
      diverging: true,
      emptyText: "No closed trades yet",
    });
    tableBox.replaceChildren(
      table(
        [
          { label: "Opened", render: (t) => stamp(t.entryT) },
          { label: "Mkt", render: (t) => t.symbol },
          { label: "Side", render: (t) => sideTag(t.side) },
          { label: "Qty", num: true, render: (t) => String(t.qty) },
          { label: "Strategy", render: (t) => t.strategyName, cls: "wrap" },
          { label: "Entry", num: true, render: (t) => px(t.entryPrice) },
          { label: "Exit", num: true, render: (t) => px(t.exitPrice) },
          { label: "Held", num: true, render: (t) => (has(t.exitT) ? duration(t.exitT - t.entryT) : "open") },
          { label: "Closed by", render: (t) => tag(t.exitReason ? words(t.exitReason) : "open", t.exitReason ? "" : "tag-cyan") },
          { label: "P&L", num: true, render: (t) => signed(t.pnl), tone: (t) => t.pnl },
          { label: "R", num: true, render: (t) => rMult(t.rMultiple), tone: (t) => t.rMultiple },
          { label: "Why", render: (t) => t.thesis ?? "", cls: "reason" },
          { label: "Review", render: (t) => t.reflection ?? "", cls: "reason" },
        ],
        list,
        "No trades yet"
      )
    );
  }

  return {
    el: root,
    every: 30_000,
    async refresh() {
      const [equity, daily, list] = await Promise.all([get("/api/equity?days=30"), get("/api/daily?limit=60"), get("/api/trades?limit=300")]);
      data = { equity, daily, list };
      render();
    },
    resize: render,
  };
}

// ================================================================== strategies

// ============================================================== real money

/**
 * When the engine would start trading real money, and what each strategy
 * would be worth there at the engine's own sizing. See opportunity.ts.
 */
function realMoney() {
  const tiles = el("div", { class: "tiles" });
  const lead = el("div", { class: "prose" });
  const tableBox = el("div", { class: "table-box" });
  const note = el("div", { class: "tile-note" });
  const root = el("div", { style: { display: "contents" } },
    tiles,
    panel("18", "When real money starts", lead),
    fillPanel("19", "Every strategy against the bar", el("div", { class: "scroll" }, tableBox, note)));

  const mark = (c) =>
    el("span", { title: `${c.label}: has ${c.have}, needs ${c.need}` },
      tag(c.met ? "✓" : "✗", c.met ? "tag-good" : "tag-bad"), " ", c.key === "history" ? "" : c.have);
  const check = (key) => (s) => {
    const c = s.checks.find((x) => x.key === key);
    return c ? mark(c) : "—";
  };
  const dollars = (e, k) => (e ? signed(e[k], 0) : "—");

  return {
    el: root,
    every: 60_000,
    async refresh() {
      const d = await get("/api/real-money");
      const list = d.strategies;
      const cleared = list.filter((s) => s.cleared);
      const near = list.filter((s) => s.etaDays !== null && !s.cleared).sort((a, b) => a.etaDays - b.etaDays)[0];
      const passHistory = list.filter((s) => s.checks.find((c) => c.key === "history")?.met).length;
      const best = list.filter((s) => s.byHistory).sort((a, b) => b.byHistory.perMonth - a.byHistory.perMonth)[0];
      tiles.replaceChildren(
        tile("Trading real money", String(cleared.length), cleared.length ? "strategies cleared" : "none cleared yet", cleared.length ? "gain" : ""),
        tile("Nearest", near ? `${near.etaDays}d` : "—", near ? `${near.name}, trading days if results hold` : "no strategy has a date yet"),
        tile("Pass on history", `${passHistory} / ${list.length}`, "the first part of the bar"),
        tile("Risk a trade", money(d.account.riskUsd), d.account.assumed ? "assumed: no Combine on the list" : `on ${d.account.name}`),
        tile("Best by history", best ? signed(best.byHistory.perMonth, 0) : "—", best ? `a month: ${best.name}` : "", best && best.byHistory.perMonth > 0 ? "gain" : "loss")
      );
      lead.replaceChildren(
        el("p", {}, el("b", { text: d.headline.title }), " ", d.headline.detail),
        el("p", { text: `A strategy trades real money once it passes all of these: its full history passes the lab's test; live results on ${d.criteria.minDays} trading days and ${d.criteria.minOutcomes} setups, each day counted once; an average of ${rMult(d.criteria.minAvgR)} a day or better; and a t-statistic of ${d.criteria.minTStat} or more, so it is not luck. Until then every setup trades on the Practice account.` })
      );
      tableBox.replaceChildren(
        table(
          [
            { label: "Strategy", cls: "wrap", render: (s) => el("span", { title: s.reason }, s.name) },
            { label: "Side", render: (s) => sideTag(s.side) },
            { label: "Status", render: (s) => tag(s.cleared ? "Cleared" : s.status === "live" ? "Promoted" : "Shadow", s.cleared ? "tag-good" : s.status === "live" ? "tag-warn" : "tag-cyan") },
            { label: "History", render: check("history"), title: "Passes the lab's test on the full history" },
            { label: "Days", render: check("days"), title: `Trading days with a live result; needs ${d.criteria.minDays}` },
            { label: "Results", render: check("outcomes"), title: `Live results; needs ${d.criteria.minOutcomes}` },
            { label: "Avg a day", render: check("avg"), title: `Average of each day's results; needs ${rMult(d.criteria.minAvgR)}` },
            { label: "Not luck", render: check("luck"), title: `t-statistic of the daily averages; needs ${d.criteria.minTStat}` },
            { label: "When", render: (s) => el("span", { title: s.etaNote, text: s.cleared ? "now" : s.etaDays !== null ? `~${s.etaDays}d` : "—" }) },
            { label: "Trades/day", num: true, render: (s) => (s.byHistory ? s.byHistory.tradesPerDay.toFixed(1) : "—"), title: "How often it fired on its history, at most the engine's daily cap" },
            { label: "$ / trade", num: true, render: (s) => dollars(s.byHistory, "perTrade"), tone: (s) => s.byHistory?.perTrade, title: "By its history: average result of a trade on unseen years, at the risk a trade" },
            { label: "$ / month", num: true, render: (s) => dollars(s.byHistory, "perMonth"), tone: (s) => s.byHistory?.perMonth, title: "By its history, over 21 trading days" },
            { label: "Live $ / month", num: true, render: (s) => dollars(s.byLive, "perMonth"), tone: (s) => s.byLive?.perMonth, title: "By its live results so far; a few days say little" },
            { label: "What it needs", cls: "reason", render: (s) => s.etaNote },
          ],
          list,
          "No strategies in play"
        )
      );
      note.textContent = `Dollars are averages at ${money(d.account.riskUsd)} risked a trade on ${d.account.name}, before any check the AI adds. By history means the years held out of its test; by live means its results since it joined. Neither is a promise.`;
    },
  };
}

const STATUS_TAG = { live: ["Promoted", "tag-good"], shadow: ["Shadow", "tag-cyan"], candidate: ["Candidate", ""], retired: ["Retired", "tag-bad"] };
export const ORIGIN = { seed: "Built in", mutation: "Variation", llm: "LLM", user: "Yours" };

function strategies() {
  const tiles = el("div", { class: "tiles" });
  const tableBox = el("div", { class: "table-box" });
  const recordBox = el("div", { class: "scroll proj" });
  const recordAside = el("span", { class: "panel-aside", text: "choose a strategy" });
  // A one-column grid, so the panel is held to the view's width and the
  // table scrolls inside it rather than running under the rail.
  const top = el("div", { class: "one-col", style: { height: "44%", minHeight: "240px" } },
    panel("15", "Strategies", tableBox, el("span", { class: "panel-aside", text: "real money only after proving itself on live data" })));
  const root = el("div", { style: { display: "contents" } }, tiles, top,
    fillPanel("16", "Record over the whole history", recordBox, recordAside));
  recordBox.appendChild(el("div", { class: "empty", text: "Press Record on a strategy to see how often it fired across the years, what one contract would have made, and the last setups." }));

  let showing = null;
  async function showRecord(s) {
    showing = s.id;
    recordAside.textContent = `${s.name} · working`;
    recordBox.replaceChildren(el("div", { class: "empty", text: `Streaming ${s.name} through the history…` }));
    let p;
    try {
      // Strategies in play answer at once; others are streamed and the page asks again every two seconds.
      const t0 = Date.now();
      for (;;) {
        p = await get(`/api/projection?strategy=${encodeURIComponent(s.id)}`);
        if (!p.working) break;
        if (showing !== s.id) return;
        recordBox.replaceChildren(el("div", { class: "empty", text: `Streaming ${s.name} through the history… ${Math.round((Date.now() - t0) / 1000)} s` }));
        await new Promise((r) => setTimeout(r, 2000));
        if (Date.now() - t0 > 10 * 60_000) throw new Error("took longer than ten minutes");
      }
      if (showing !== s.id) return;
    } catch (e) {
      recordBox.replaceChildren(el("div", { class: "empty", text: `Could not make the record: ${e.message ?? e}` }));
      recordAside.textContent = s.name;
      return;
    }
    recordAside.textContent = `${p.name} · ${p.window.years.toFixed(1)} years · ${p.markets.join(", ")}`;
    renderRecord(p);
  }

  function renderRecord(p) {
    const f = p.frequency;
    const r = p.returns;
    const own = r.perContract[0];
    const mini = r.perContract[1];
    const head = el("div", { class: "proj-head" },
      el("h3", { text: `${p.name}: ${num.format(f.trades)} trades on ${num.format(f.days)} of ${num.format(p.window.tradingDays)} trading days` }),
      el("p", { class: "prose", text: `${f.perWeek.toFixed(1)} a week on average, ${f.perMonth.toFixed(1)} a month; the longest stretch without one was ${f.longestGapDays} days.${f.lastTradeAt ? ` Last fired ${stamp(f.lastTradeAt)}.` : ""} ${p.description}` }),
      p.rare ? tag(p.rare, "tag-warn") : null);

    const money2 = (v) => signed(v, 0);
    const summary = el("div", { class: "tiles", style: { gridTemplateColumns: "repeat(5, 1fr)" } },
      tile("Avg R", rMult(r.avgR), `${pct(r.winRate)} won`, r.avgR > 0 ? "gain" : "loss"),
      tile("Total R", rMult(r.totalR), `profit factor ${r.profitFactor.toFixed(2)}`, r.totalR > 0 ? "gain" : "loss"),
      tile("Max drawdown", rMult(-r.maxDrawdownR), "in R, peak to trough"),
      own ? tile(`One ${own.symbol}`, money2(own.total), `${money2(own.perTradingDay)} a trading day · worst day ${money2(own.worstDay)} · drawdown ${money2(-own.maxDrawdown)}`, own.total > 0 ? "gain" : "loss") : el("div"),
      mini ? tile(`One ${mini.symbol}`, money2(mini.total), `${money2(mini.perTradingDay)} a trading day · worst day ${money2(mini.worstDay)} · drawdown ${money2(-mini.maxDrawdown)}${mini.note ? ` · ${mini.note}` : ""}`, mini.total > 0 ? "gain" : "loss") : el("div", { class: "panel tile-note", text: "No permitted mini for this market" }));

    const chartBox = el("div", { class: "chart-box", style: { height: "180px" } });
    const years = el("div", { class: "table-box", style: { maxHeight: "220px" } },
      table(
        [
          { label: "Year", render: (y) => String(y.year) },
          { label: "Trades", num: true, render: (y) => String(y.trades) },
          { label: "Days", num: true, render: (y) => String(y.days) },
          { label: "Total R", num: true, render: (y) => rMult(y.totalR), tone: (y) => y.totalR },
          { label: own ? `One ${own.symbol}` : "$", num: true, render: (y) => money2(y.usd), tone: (y) => y.usd },
        ],
        p.byYear,
        "No trades"
      ));
    const dayTable = (rows, empty) =>
      table(
        [
          { label: "Day", render: (d) => d.day },
          { label: "Trades", num: true, render: (d) => String(d.trades) },
          { label: "R", num: true, render: (d) => rMult(d.r), tone: (d) => d.r },
          { label: "$", num: true, render: (d) => money2(d.usd), tone: (d) => d.usd },
        ],
        rows,
        empty
      );
    const days = el("div", { class: "cols-3" },
      panel("16a", "Best days", el("div", { class: "table-box" }, dayTable(p.days.best, "None"))),
      panel("16b", "Worst days", el("div", { class: "table-box" }, dayTable(p.days.worst, "None"))),
      panel("16c", "Most recent days", el("div", { class: "table-box" }, dayTable(p.days.recent, "None"))));

    const setups = el("div", { class: "proj-setups" },
      ...p.setups.map((x) => {
        const box = el("div", { class: "chart-box", style: { height: "110px" } });
        const card = el("section", { class: "panel" },
          el("div", { class: "proj-setup-head" },
            sideTag(x.side), el("b", { text: `${x.symbol} ${stamp(x.entryT)}` }),
            el("span", { text: `${px(x.entry)} → ${px(x.exit)} · ${x.reason.replaceAll("_", " ")}` }),
            el("b", { class: tone(x.r), text: `${rMult(x.r)} · ${money2(x.usd)}` })),
          box);
        queueMicrotask(() => {
          if (x.bars.length < 2) return;
          const line = (name, v, color) => ({ name, color, width: 1, points: [{ t: x.bars[0].t, v }, { t: x.bars[x.bars.length - 1].t, v }] });
          lineChart(box, {
            series: [
              { name: "close", color: css("--cyan"), width: 1.5, points: x.bars.map((b) => ({ t: b.t, v: b.c })) },
              line("entry", x.entry, css("--ink-3")), line("stop", x.stop, css("--bad")), line("target", x.target, css("--good")),
            ],
            format: (v) => px(v),
            emptyText: "",
            height: 110,
          });
        });
        return card;
      }));

    recordBox.replaceChildren(head, summary, panel("16d", own ? `Running total, one ${own.symbol}` : "Running total", chartBox), years, days,
      el("h3", { class: "proj-h3", text: "The last setups" }), setups);
    queueMicrotask(() =>
      lineChart(chartBox, {
        series: [{ name: own ? `one ${own.symbol}` : "$", color: css("--cyan"), glow: true, points: p.equity.map((e) => ({ t: e.t, v: e.usd })) }],
        format: (v) => signed(v, 0),
        emptyText: "No trades",
        height: 180,
      }));
  }

  const belief = (s) =>
    s.belief.n > 0
      ? el("span", { class: "bar-cell", title: `Posterior mean ${rMult(s.belief.mean)} ± ${s.belief.sd.toFixed(2)} over ${s.belief.n.toFixed(1)} effective trades` },
          el("i", {}, el("b", { style: { width: `${(s.belief.probPositive * 100).toFixed(0)}%`, background: s.belief.probPositive >= 0.5 ? "var(--cyan)" : "var(--ink-3)" } })),
          pct(s.belief.probPositive))
      : "—";

  return {
    el: root,
    every: 60_000,
    async refresh() {
      const list = await get("/api/strategies");
      const order = { live: 0, shadow: 1, candidate: 2, retired: 3 };
      const rows = [...list].sort((a, b) => order[a.status] - order[b.status] || b.belief.probPositive - a.belief.probPositive);
      const count = (k) => list.filter((s) => s.status === k).length;
      const cleared = list.filter((s) => s.realOrders?.cleared).length;
      tiles.replaceChildren(
        tile("Real orders", String(cleared), "cleared for real money", cleared ? "gain" : ""),
        tile("Promoted", String(count("live")), "past forward testing"),
        tile("Shadow", String(count("shadow")), "tracked, not traded"),
        tile("Candidates", String(count("candidate")), "waiting on evidence"),
        tile("Retired", String(count("retired")), "failed or superseded")
      );
      tableBox.replaceChildren(
        table(
          [
            { label: "Strategy", cls: "wrap", render: (s) => el("span", { title: s.description }, s.name) },
            { label: "Record", render: (s) => { const b = el("button", { class: "btn btn-small", text: "Record" }); b.addEventListener("click", () => showRecord(s)); return b; } },
            { label: "Side", render: (s) => sideTag(s.side) },
            { label: "Status", render: (s) => tag(...(STATUS_TAG[s.status] ?? [s.status, ""])) },
            {
              label: "Real orders",
              title: "Cleared to trade real money: passes on the full history and on live results counted by day",
              render: (s) =>
                s.realOrders
                  ? el("span", { title: s.realOrders.reason }, tag(s.realOrders.cleared ? "Cleared" : "Not yet", s.realOrders.cleared ? "tag-good" : "tag-warn"))
                  : "—",
            },
            { label: "Origin", render: (s) => ORIGIN[s.origin] ?? s.origin },
            { label: "P(profitable)", render: belief, title: "The bandit's belief that the strategy makes money" },
            { label: "Fwd n", num: true, render: (s) => String(s.forward.n) },
            { label: "Fwd avg", num: true, render: (s) => rMult(s.forward.avgR), tone: (s) => s.forward.avgR },
            { label: "Fwd win", num: true, render: (s) => pct(s.forward.winRate) },
            { label: "BT trades", num: true, render: (s) => (s.backtest ? String(s.backtest.trades) : "—") },
            { label: "BT seen", num: true, render: (s) => rMult(s.backtest?.inSampleAvgR), tone: (s) => s.backtest?.inSampleAvgR },
            { label: "BT unseen", num: true, render: (s) => rMult(s.backtest?.outSampleAvgR), tone: (s) => s.backtest?.outSampleAvgR },
            { label: "PF", num: true, render: (s) => (s.backtest ? s.backtest.profitFactor.toFixed(2) : "—") },
            { label: "Real", num: true, render: (s) => (s.real.trades ? signed(s.real.pnl, 0) : "—"), tone: (s) => s.real.pnl },
            { label: "Note", render: (s) => s.notes ?? "", cls: "reason" },
          ],
          rows,
          "No strategies loaded"
        )
      );
    },
  };
}

// ================================================================== models

function models() {
  const champs = el("div", { class: "cols-2" });
  const body = el("div", { class: "table-box" });
  const root = el("div", { style: { display: "contents" } }, champs, fillPanel("17", "Models, graded on the same outcomes", body));

  const champCard = (code, title, role) => {
    const c = role.champion;
    return panel(code, title,
      el("div", { class: "champ" },
        stat("Model", shortModel(c.model)),
        el("div", { style: { justifySelf: "end" } }, tag(c.measured ? "Measured" : "Configured", c.measured ? "tag-good" : "tag-warn")),
        el("p", { class: "prose", style: { gridColumn: "1 / -1", marginTop: "6px", fontSize: "11.5px" }, text: c.reason })),
      el("div", { class: "tile-note", text: `In use since ${stamp(c.since)} · needs ${role.minSamples} graded to judge` }));
  };

  const interval = (m) =>
    m.graded
      ? `${rMult(m.netValue)} [${m.interval[0].toFixed(2)}, ${m.interval[1].toFixed(2)}]`
      : "—";

  const modelTable = (role, withRules) =>
    table(
      [
        { label: "Model", render: (m) => shortModel(m.model) },
        { label: "Status", render: (m) => tag(m.status, m.status === "champion" ? "tag-cyan" : "") },
        { label: "Graded", num: true, render: (m) => `${m.graded}${m.pending ? ` +${m.pending}` : ""}`, title: "Graded decisions, and those still waiting on an outcome" },
        { label: "Acts", num: true, render: (m) => (m.graded ? pct(m.actRate) : "—") },
        { label: "Avg R acting", num: true, render: (m) => rMult(m.avgActR), tone: (m) => m.avgActR },
        { label: "Net value / decision", num: true, render: interval, tone: (m) => (m.graded ? m.netValue : null) },
        { label: "P(better)", num: true, render: (m) => (m.vsChampion ? pct(m.vsChampion.pBetter) : "—"), title: "Chance it beats the model in use" },
        ...(withRules ? [{ label: "vs take-all", num: true, render: (m) => (m.vsRules?.takeAll?.n ? rMult(m.vsRules.takeAll.diff) : "—"), tone: (m) => m.vsRules?.takeAll?.diff }] : []),
        { label: "Cost", num: true, render: (m) => cost(m.avgCostUsd) },
        { label: "Latency", num: true, render: (m) => (m.avgLatencyMs ? `${(m.avgLatencyMs / 1000).toFixed(1)}s` : "—") },
      ],
      role.models,
      "No models"
    );

  return {
    el: root,
    every: 60_000,
    async refresh() {
      const d = await get("/api/models");
      champs.replaceChildren(champCard("16", "Trade decisions", d.entry), champCard("16", "Reviews of open positions", d.review));
      const r = d.replay.progress;
      body.replaceChildren(
        el("h3", { class: "ctl-label", style: { margin: "4px 8px 6px" }, text: "TRADE DECISIONS" }),
        modelTable(d.entry, true),
        el("h3", { class: "ctl-label", style: { margin: "16px 8px 6px" }, text: "POSITION REVIEWS" }),
        modelTable(d.review, false),
        el("h3", { class: "ctl-label", style: { margin: "16px 8px 6px" }, text: "INVENTING STRATEGIES" }),
        table(
          [
            { label: "Model", render: (m) => shortModel(m.model) },
            { label: "Calls", num: true, render: (m) => String(m.calls) },
            { label: "Proposals", num: true, render: (m) => String(m.proposals) },
            { label: "Admitted", num: true, render: (m) => `${m.admitted} (${pct(m.admitRate)})` },
            { label: "Invalid", num: true, render: (m) => String(m.invalid) },
            { label: "Cost", num: true, render: (m) => cost(m.avgCostUsd) },
          ],
          d.ideation,
          "None yet"
        ),
        el("p", { class: "tile-note", style: { margin: "14px 8px" }, text: `History replay: ${r.decided} of ${r.target} decided · ${r.scored} scored of ${r.cases} cases${r.done ? " · done" : ""}` })
      );
    },
  };
}

// ================================================================== lab

function lab(ctx) {
  const summary = el("div", { class: "tiles", style: { gridTemplateColumns: "repeat(3, 1fr)", marginBottom: "8px" } });
  const relBox = el("div", { class: "chart-box" });
  const lessons = el("div", { class: "scroll" });
  const exp = el("div", { class: "table-box" });
  const top = el("div", { class: "cols-2", style: { height: "42%", minHeight: "220px" } },
    panel("18", "Classifier: predicted against actual", summary, relBox),
    panel("19", "Lessons from its own trades", lessons));
  const count = el("span", { class: "panel-aside" });
  const root = el("div", { style: { display: "contents" } }, top, fillPanel("20", "Research lab experiments", exp, count));
  let data = null;

  function reliability() {
    relBox.replaceChildren();
    const bins = data.bins ?? [];
    if (!bins.length) {
      relBox.appendChild(el("div", { class: "empty", text: `Grading starts after outcomes arrive · ${data.minSamples} needed to calibrate` }));
      return;
    }
    const W = Math.max(relBox.clientWidth, 200);
    const H = Math.max(relBox.clientHeight, 120);
    const m = { l: 34, r: 12, t: 8, b: 20 };
    const x = (v) => m.l + v * (W - m.l - m.r);
    const y = (v) => m.t + (1 - v) * (H - m.t - m.b);
    const root = svg("svg", { width: W, height: H, class: "chart-svg" });
    for (const v of ticks(0, 1, 4)) {
      root.append(
        svg("line", { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v), class: "grid" }),
        svg("text", { x: m.l - 6, y: y(v) + 3, class: "axis", "text-anchor": "end", text: pct(v) }),
        svg("text", { x: x(v), y: H - 5, class: "axis", "text-anchor": "middle", text: pct(v) })
      );
    }
    root.appendChild(svg("line", { x1: x(0), y1: y(0), x2: x(1), y2: y(1), stroke: "rgba(239, 234, 223, 0.3)", "stroke-width": 1 }));
    const maxN = Math.max(...bins.map((b) => b.n));
    for (const b of bins) {
      const dot = svg("circle", { cx: x(b.meanP), cy: y(b.winRate), r: 3 + 6 * Math.sqrt(b.n / maxN), fill: "rgba(212, 255, 58, 0.55)", stroke: css("--cyan") });
      dot.addEventListener("mousemove", (e) => showTip(e.clientX, e.clientY, `${pct(b.lo)}–${pct(b.hi)}`, [
        { name: "Predicted", value: pct(b.meanP, 1) }, { name: "Won", value: pct(b.winRate, 1) }, { name: "Avg R", value: rMult(b.avgR) }, { name: "Cases", value: String(b.n) },
      ]));
      dot.addEventListener("mouseleave", hideTip);
      root.appendChild(dot);
    }
    relBox.appendChild(root);
  }

  function render() {
    if (!data) return;
    const c = data.calibration;
    summary.replaceChildren(
      stat("Graded", `${c?.n ?? 0} / ${data.minSamples}`),
      stat("AUC", c && c.n ? c.auc.toFixed(2) : "—", "", "0.50 is a coin flip"),
      stat("Trusted", c?.trusted ? "Yes" : "No", c?.trusted ? "gain" : "")
    );
    reliability();
    lessons.replaceChildren(
      ...(data.lessons.length
        ? data.lessons.map((l) =>
            el("div", { class: "lesson" },
              tag(l.status === "active" ? `${l.uses} uses` : "retired", l.status === "active" ? "tag-cyan" : ""),
              l.text,
              l.uses ? el("span", { class: "muted", text: ` · ${pct(l.wins / l.uses)} won · ${rMult(l.sumR / l.uses)} avg` }) : null))
        : [el("div", { class: "empty", text: "No lessons yet" })])
    );
    const lab = data.lab ?? {};
    const h = lab.history ?? [];
    const years = h.length ? ((Math.max(...h.map((x) => x.to)) - Math.min(...h.map((x) => x.from))) / (365.25 * 86_400_000)).toFixed(1) : null;
    const p = lab.progress;
    const where = p
      ? ` · ${p.phase === "cycle" ? "CYCLE" : p.phase === "idea" ? "YOUR IDEA" : "LLM IDEAS"} UNDER WAY ${Math.round(p.fraction * 100)}%${p.markets.current ? `: ${p.markets.current}, MARKET ${Math.min(p.markets.done + 1, p.markets.total)} OF ${p.markets.total}, MONTH ${p.months.done} OF ${p.months.total}` : ""}`
      : lab.last
        ? ` · LAST CYCLE: ${lab.last.tested} TESTED, ${(lab.last.passed ?? []).length} ADMITTED`
        : "";
    count.textContent = `${num.format(data.experimentCount)} RUN${years ? ` · ${years} YEARS OF HISTORY` : ""}${where}`;
    const sample = (s) => (s ? `${s.trades} · ${rMult(s.avgR)}` : "—");
    exp.replaceChildren(
      table(
        [
          { label: "Time", render: (e) => stamp(e.t) },
          { label: "Strategy", render: (e) => e.strategyName, cls: "wrap" },
          { label: "Origin", render: (e) => ORIGIN[e.origin] ?? e.origin },
          { label: "Markets", render: (e) => e.symbol },
          { label: "Seen n · avg", num: true, render: (e) => sample(e.inSample), tone: (e) => e.inSample?.avgR },
          { label: "t", num: true, render: (e) => (has(e.inSample?.tStat) ? e.inSample.tStat.toFixed(1) : "—") },
          { label: "Unseen n · avg", num: true, render: (e) => sample(e.outSample), tone: (e) => e.outSample?.avgR },
          { label: "Verdict", render: (e) => tag(e.verdict, e.verdict === "pass" ? "tag-good" : e.verdict === "fail" ? "" : "tag-cyan") },
          { label: "Notes", render: (e) => e.notes ?? "", cls: "reason" },
        ],
        data.experiments,
        "No experiments yet"
      )
    );
  }

  return {
    el: root,
    every: 60_000,
    async refresh() {
      data = await get("/api/learning");
      render();
    },
    resize: render,
  };
}

// ================================================================== costs

function costs() {
  const tiles = el("div", { class: "tiles" });
  const chartBox = el("div", { class: "chart-box" });
  const tableBox = el("div", { class: "table-box" });
  const root = el("div", { style: { display: "contents" } }, tiles,
    el("div", { class: "cols-2 fill" }, panel("21", "AI spend by day", chartBox), fillPanel("22", "Where it went, last 30 days", tableBox)));
  let d = null;

  function render() {
    if (!d) return;
    const ai = d.ai;
    tiles.replaceChildren(
      tile("Models today", cost(ai.spentToday), `of ${money(ai.dailyBudgetUsd)} daily budget`, ai.spentToday >= ai.dailyBudgetUsd ? "warn-text" : ""),
      tile("This month", cost(ai.spentMonth), `of ${money(ai.monthlyBudgetUsd)} monthly budget`),
      tile("Projected month", cost(d.projectedMonthly), "at the last 7 days' rate", d.projectedMonthly > ai.monthlyBudgetUsd ? "warn-text" : ""),
      tile("Status", ai.available ? "Online" : "Paused", ai.reason ?? "", ai.available ? "gain" : "warn-text"),
      d.classifier
        ? tile("Classifier today", cost(d.classifier.spentToday), `own budget, $${d.classifier.dailyBudgetUsd} a day`, d.classifier.available ? "" : "warn-text")
        : null
    );
    columnChart(chartBox, {
      items: d.daily.map((x) => ({ label: x.day.slice(5).replace("-", "/"), title: x.day, value: x.cost, extra: [{ name: "calls", value: num.format(x.calls) }] })),
      format: (v) => cost(v),
      emptyText: d.simulated ? "Simulated AI costs nothing" : "No AI calls yet",
    });
    tableBox.replaceChildren(
      table(
        [
          { label: "Kind", render: (r) => r.kind },
          { label: "Model", render: (r) => shortModel(r.model) },
          { label: "Purpose", render: (r) => words(r.purpose) },
          { label: "Calls", num: true, render: (r) => num.format(r.calls) },
          { label: "Failed", num: true, render: (r) => String(r.failures) },
          { label: "Tokens in / out", num: true, render: (r) => `${num.format(r.inputTokens)} / ${num.format(r.outputTokens)}` },
          { label: "Cost", num: true, render: (r) => cost(r.cost) },
          { label: "Latency", num: true, render: (r) => (r.avgLatencyMs ? `${(r.avgLatencyMs / 1000).toFixed(1)}s` : "—") },
        ],
        [...d.month].sort((a, b) => b.cost - a.cost),
        "No AI calls yet"
      )
    );
  }

  return {
    el: root,
    every: 60_000,
    async refresh() {
      d = await get("/api/costs");
      render();
    },
    resize: render,
  };
}

// ================================================================== news

function news() {
  const cal = el("div", { class: "table-box" });
  const heads = el("div", { class: "table-box" });
  const root = el("div", { class: "cols-2 fill" }, fillPanel("23", "Scheduled releases", cal), fillPanel("24", "Headlines, scored", heads));
  return {
    el: root,
    every: 120_000,
    async refresh() {
      const n = await get("/api/news");
      const now = Date.now();
      cal.replaceChildren(
        table(
          [
            { label: "When", render: (e) => stamp(e.t) },
            { label: "In", num: true, render: (e) => (e.t > now ? duration(e.t - now) : "past") },
            { label: "Impact", render: (e) => tag(e.impact, e.impact === "High" ? "tag-bad" : "tag-warn") },
            { label: "Release", render: (e) => e.title, cls: "wrap" },
            { label: "Forecast", num: true, render: (e) => e.forecast ?? "—" },
            { label: "Previous", num: true, render: (e) => e.previous ?? "—" },
          ],
          [...n.calendar].sort((a, b) => a.t - b.t),
          "Nothing scheduled"
        )
      );
      heads.replaceChildren(
        table(
          [
            { label: "Time", render: (h) => hm(h.t) },
            { label: "Source", render: (h) => h.source },
            { label: "Headline", render: (h) => h.title, cls: "wrap" },
            { label: "Moving", num: true, render: (h) => (h.classified && has(h.relevance) ? pct(h.relevance) : "—"), title: "Chance the classifier gives that it moves the market" },
            { label: "Impact 0–3", num: true, render: (h) => (h.classified && has(h.impact) ? Number(h.impact).toFixed(1) : "—") },
            { label: "Dir", render: (h) => (h.direction ? tag(h.direction, h.direction === "bullish" ? "tag-good" : h.direction === "bearish" ? "tag-bad" : "") : "—") },
          ],
          n.headlines,
          "No headlines in the last 12 hours"
        )
      );
    },
  };
}

export const VIEWS = { realMoney, price, decisions, trades, strategies, models, lab, costs, news };
