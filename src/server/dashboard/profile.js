/*
 * Market profile view: TPO letters by price for one session, a run of
 * sessions side by side, or a composite of them.
 *
 * Two canvases: the base layer holds the profiles and is redrawn when the
 * data, the options or the size change; the overlay holds the crosshair and
 * is redrawn on every mouse move, so hovering never repaints the letters.
 * The numbers behind every mark are in the readout and in the table view.
 */

import { dayLabel, el, get, has, hideTip, hm, num, price as fmtPrice, showTip, table, tag, tickDecimals } from "/lib.js";

const TPO_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** Rows aimed for per pixel of height when the row size is automatic */
const ROW_PX = 8;
const NICE_ROW_TICKS = [1, 2, 4, 5, 10, 20, 25, 40, 50, 100, 200, 250, 400, 500, 1000, 2000, 2500, 5000, 10000];
const SESSIONS = [
  ["rth", "RTH", "Regular hours, 08:30–15:00 CT"],
  ["eth", "ETH", "The whole Globex day, 17:00–16:00 CT"],
  ["on", "ON", "Overnight, 17:00–08:30 CT"],
  ["custom", "CUSTOM", "Any window of the day"],
];
const RANGES = [1, 3, 5, 10, 20];
const PERIODS = [15, 30, 60];
const LAYERS = [
  ["va", "Value", "--cyan", "The 70% value area by letters"],
  ["poc", "POC", "--gold", "Point of control: the row with the most letters"],
  ["vpoc", "VPOC", "--magenta", "Volume point of control"],
  ["vol", "Volume", "--cyan-deep", "Volume at each price"],
  ["ib", "IB", "--ib", "Initial balance: the first hour's range"],
  ["npoc", "Naked", "--gold", "Points of control no later trade has reached"],
];

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function rgba(hex, a) {
  const h = hex.replace("#", "");
  const n = parseInt(h.length === 3 ? h.replace(/./g, "$&$&") : h, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

function mix(a, b, t) {
  const pa = parseInt(a.slice(1), 16);
  const pb = parseInt(b.slice(1), 16);
  const ch = (s) => Math.round(((pa >> s) & 255) * (1 - t) + ((pb >> s) & 255) * t);
  return `rgb(${ch(16)}, ${ch(8)}, ${ch(0)})`;
}

const minutesLabel = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

export function profileView(ctx) {
  const saved = ctx.prefs.profile ?? {};
  const st = {
    session: saved.session ?? "rth",
    start: saved.start ?? "08:30",
    end: saved.end ?? "15:00",
    days: saved.days ?? 5,
    from: "",
    to: "",
    period: saved.period ?? 30,
    mode: saved.mode ?? "split",
    color: saved.color ?? "value",
    layers: { va: true, poc: true, vpoc: true, vol: true, ib: true, npoc: true, ...(saved.layers ?? {}) },
    rowTicks: null,
    table: false,
    data: null,
    error: null,
    seq: 0,
    targetRows: 0,
    pinned: null,
    hover: null,
    geo: null,
  };
  const save = () =>
    ctx.remember({
      profile: { session: st.session, start: st.start, end: st.end, days: st.days, period: st.period, mode: st.mode, color: st.color, layers: st.layers },
    });

  const C = {
    cyan: css("--cyan") || "#3fd8ff",
    deep: css("--cyan-deep") || "#1d8fb3",
    gold: css("--gold") || "#ffd84a",
    magenta: css("--magenta") || "#ff6bd6",
    ib: css("--ib") || "#cfe3ec",
    ink: css("--ink") || "#e2f5ff",
    ink2: css("--ink-2") || "#93b5c6",
    ink3: css("--ink-3") || "#5d7f90",
    ink4: css("--ink-4") || "#37525f",
    good: css("--good") || "#38e8a0",
    bad: css("--bad") || "#ff5470",
    out: "#6b8fa1",
    early: "#1a5a78",
    late: "#c4f4ff",
    mono: css("--mono") || "monospace",
  };

  // ---------------------------------------------------------------- DOM

  const toolbar = el("div", { class: "toolbar" });
  const base = el("canvas", { "aria-hidden": "true" });
  const overlay = el("canvas", { "aria-label": "Market profile chart. The readout and table view hold the same numbers." });
  const status = el("div", { class: "pf-status" });
  const tableBox = el("div", { class: "table-box", hidden: true });
  const stage = el("section", { class: "panel pf-stage" }, base, overlay, tableBox, status);
  const readout = el("div", { class: "pf-read-body" });
  const readPanel = el(
    "section",
    { class: "panel pf-read" },
    el("header", { class: "panel-head" }, el("span", { class: "panel-code", text: "08" }), el("h2", { text: "Readout" }), el("span", { class: "panel-aside", text: "click a day to hold" })),
    readout
  );
  const root = el("div", { class: "pf", style: { display: "contents" } }, toolbar, el("div", { class: "pf-main" }, stage, readPanel));

  // ---------------------------------------------------------------- toolbar

  function seg(options, current, pick, label) {
    return el(
      "div",
      { class: "seg", role: "group", "aria-label": label },
      options.map(([value, text, title]) =>
        el("button", { type: "button", text, title: title ?? "", "aria-pressed": String(value === current), onclick: () => pick(value) })
      )
    );
  }
  const ctl = (label, ...children) => el("div", { class: "ctl" }, el("span", { class: "ctl-label", text: label }), ...children);

  function renderToolbar() {
    const s = ctx.state();
    const symbols = s?.status.symbols ?? [];
    const d = st.data;
    const avail = d?.available ?? {};
    const shownFrom = st.from || d?.sessions?.[0]?.key || "";
    const shownTo = st.to || d?.sessions?.at(-1)?.key || "";
    const dateInput = (value, onChange, label) =>
      el("input", { type: "date", value, min: avail.first ?? "", max: avail.last ?? "", "aria-label": label, onchange: (e) => onChange(e.target.value) });
    const timeInput = (value, onChange, label) =>
      el("input", { type: "time", value, step: 300, "aria-label": label, onchange: (e) => onChange(e.target.value) });

    const idx = NICE_ROW_TICKS.indexOf(d?.rowTicks ?? -1);
    const stepRow = (dir) => {
      const cur = idx >= 0 ? idx : NICE_ROW_TICKS.findIndex((n) => n >= (d?.rowTicks ?? 1));
      const next = NICE_ROW_TICKS[Math.max(0, Math.min(NICE_ROW_TICKS.length - 1, cur + dir))];
      st.rowTicks = next;
      load();
    };

    toolbar.replaceChildren(
      ctl("SYMBOL", seg(symbols.map((x) => [x, x]), ctx.symbol(), (v) => ctx.setSymbol(v), "Symbol")),
      ctl(
        "SESSION",
        seg(SESSIONS, st.session, (v) => {
          st.session = v;
          save();
          load();
        }, "Session"),
        st.session === "custom"
          ? el("span", { class: "ctl" },
              timeInput(st.start, (v) => { st.start = v; save(); load(); }, "Custom session start"),
              el("span", { class: "ctl-label", text: "→" }),
              timeInput(st.end, (v) => { st.end = v; save(); load(); }, "Custom session end"))
          : null
      ),
      ctl(
        "RANGE",
        seg(RANGES.map((n) => [n, `${n}D`, `The last ${n} session${n > 1 ? "s" : ""}`]), st.from ? null : st.days, (v) => {
          st.days = v;
          st.from = "";
          st.to = "";
          st.pinned = null;
          save();
          load();
        }, "Sessions"),
        dateInput(shownFrom, (v) => { st.from = v; st.to = st.to || shownTo; st.pinned = null; load(); }, "First day"),
        el("span", { class: "ctl-label", text: "→" }),
        dateInput(shownTo, (v) => { st.to = v; st.from = st.from || shownFrom; st.pinned = null; load(); }, "Last day")
      ),
      ctl("PERIOD", seg(PERIODS.map((p) => [p, `${p}m`, `${p}-minute letters`]), st.period, (v) => { st.period = v; save(); load(); }, "Period")),
      ctl("VIEW", seg([["split", "SPLIT", "Each session on its own"], ["composite", "COMPOSITE", "All sessions merged into one"]], st.mode, (v) => {
        st.mode = v;
        st.pinned = null;
        save();
        load();
      }, "View")),
      ctl(
        "ROW",
        el("div", { class: "seg" },
          el("button", { type: "button", text: "−", title: "Finer rows", onclick: () => stepRow(-1) }),
          el("button", { type: "button", text: "+", title: "Coarser rows", onclick: () => stepRow(1) }),
          el("button", { type: "button", text: "AUTO", title: "Fit the rows to the height", "aria-pressed": String(st.rowTicks === null), onclick: () => { st.rowTicks = null; load(); } })),
        d ? el("span", { class: "readout-inline", text: `${fmtPrice(d.rowSize, tickDecimals(d.tickSize))} · ${d.rowTicks}t` }) : null
      ),
      ctl("COLOR", seg([["value", "VALUE", "Letters in the value area are bright"], ["time", "TIME", "Letters brighten through the session"]], st.color, (v) => {
        st.color = v;
        save();
        draw();
        renderToolbar();
      }, "Letter color")),
      ctl(
        "LAYERS",
        el("div", { class: "seg", role: "group", "aria-label": "Layers" },
          LAYERS.map(([key, label, color, title]) =>
            el("button", {
              type: "button",
              title,
              "aria-pressed": String(st.layers[key]),
              onclick: () => {
                st.layers[key] = !st.layers[key];
                save();
                draw();
                renderToolbar();
              },
            }, el("i", { class: "key", style: { background: `var(${color})`, opacity: st.layers[key] ? 1 : 0.35 } }), label.toUpperCase())
          ))
      ),
      el("button", {
        type: "button",
        class: "btn",
        text: st.table ? "CHART" : "TABLE",
        title: "Every row of the day in the readout, as a table",
        onclick: () => {
          st.table = !st.table;
          renderTable();
          renderToolbar();
        },
      })
    );
  }

  // ---------------------------------------------------------------- data

  function plotHeight() {
    return Math.max(stage.clientHeight - 64, 120);
  }

  async function load() {
    const sym = ctx.symbol();
    if (!sym) return;
    const target = Math.max(20, Math.min(400, Math.floor(plotHeight() / ROW_PX)));
    st.targetRows = target;
    const q = new URLSearchParams({ symbol: sym, session: st.session, period: String(st.period), mode: st.mode, rows: String(target) });
    if (st.session === "custom") {
      q.set("start", st.start);
      q.set("end", st.end);
    }
    if (st.from) {
      q.set("from", st.from);
      if (st.to) q.set("to", st.to);
    } else {
      q.set("days", String(st.days));
    }
    if (st.rowTicks) q.set("rowTicks", String(st.rowTicks));
    const seq = ++st.seq;
    stage.classList.add("loading");
    try {
      const d = await get(`/api/profile?${q}`);
      if (seq !== st.seq) return;
      st.data = d;
      st.error = null;
    } catch (e) {
      if (seq !== st.seq) return;
      st.error = String(e.message ?? e);
    } finally {
      if (seq === st.seq) stage.classList.remove("loading");
    }
    renderToolbar();
    draw();
    renderReadout();
    renderTable();
  }

  // ---------------------------------------------------------------- drawing

  function profilesShown() {
    const d = st.data;
    if (!d) return [];
    return st.mode === "composite" ? (d.composite ? [d.composite] : []) : d.sessions;
  }

  function sizeCanvas(cv) {
    const dpr = window.devicePixelRatio || 1;
    const W = stage.clientWidth;
    const H = stage.clientHeight;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
      cv.width = Math.round(W * dpr);
      cv.height = Math.round(H * dpr);
    }
    const g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    return { g, W, H };
  }

  function layout(W, H) {
    const d = st.data;
    const profiles = profilesShown();
    if (!profiles.length) return null;
    const rs = d.rowSize;
    const axisW = 70;
    const headH = 40;
    const footH = 24;
    const left = 12;
    const plotR = W - axisW;
    let maxP = -Infinity;
    let minP = Infinity;
    for (const p of profiles) {
      if (!p.rows.length) continue;
      maxP = Math.max(maxP, p.rows[0].price);
      minP = Math.min(minP, p.rows[p.rows.length - 1].price);
    }
    if (d.last && st.mode === "split") {
      // Keep the last price on the scale when it has left every profile shown.
      const lastRow = Math.floor(Math.round(d.last.price / d.tickSize) / d.rowTicks) * rs;
      if (lastRow <= maxP + rs * 8 && lastRow >= minP - rs * 8) {
        maxP = Math.max(maxP, lastRow);
        minP = Math.min(minP, lastRow);
      }
    }
    const N = Math.round((maxP - minP) / rs) + 1;
    const plotH = H - headH - footH;
    const rowH = Math.min(plotH / N, 22);
    const yTop = headH + (plotH - N * rowH) / 2;
    const yRow = (p) => yTop + Math.round((maxP - p) / rs) * rowH;
    const yMid = (p) => yTop + ((maxP - p) / rs) * rowH + rowH / 2;
    const rowAt = (y) => {
      const i = Math.floor((y - yTop) / rowH);
      return i >= 0 && i < N ? Number((maxP - i * rs).toFixed(8)) : null;
    };

    const cols = [];
    if (st.mode === "composite") {
      const p = profiles[0];
      const width = plotR - left - 26;
      cols.push({ p, x0: left, lead: 26, lx: left + 26, tpoW: width * (st.layers.vol ? 0.56 : 0.96), vx: left + 26 + width * 0.6, volW: width * 0.38, x1: plotR, cellW: 0, letters: false });
    } else {
      const lead = 14;
      const gap = profiles.length > 12 ? 8 : 16;
      const units = profiles.map((p) => {
        const maxTpo = Math.max(1, ...p.rows.map((r) => r.tpo));
        return { maxTpo, vol: st.layers.vol ? Math.max(3, Math.ceil(maxTpo * 0.5)) : 0 };
      });
      const sum = units.reduce((a, u) => a + u.maxTpo + u.vol, 0);
      const plotW = plotR - left - 10;
      const avail = plotW - profiles.length * (lead + 4) - (profiles.length - 1) * gap;
      // Letters sit tight, as on a printed profile: a cell is a glyph wide.
      const glyph = Math.max(7, Math.min(13, rowH * 0.92));
      const cellW = Math.max(0.5, Math.min(glyph * 0.62 + 3, avail / sum));
      const letters = cellW >= 6 && rowH >= 7.5;
      const widths = units.map((u) => ({ tpoW: u.maxTpo * cellW, volW: u.vol * cellW }));
      const used = () => widths.reduce((a, w) => a + lead + w.tpoW + 4 + w.volW, 0) + (profiles.length - 1) * gap;
      // Room to spare goes to the volume histograms, then the group is centred.
      if (st.layers.vol) {
        const extra = Math.max(0, plotW - used()) / profiles.length;
        for (const w of widths) w.volW += Math.min(extra, Math.max(0, 150 - w.volW));
      }
      let x = left + Math.max(0, (plotW - used()) / 2);
      profiles.forEach((p, i) => {
        const { tpoW, volW } = widths[i];
        const lx = x + lead;
        const vx = lx + tpoW + 4;
        cols.push({ p, x0: x, lead, lx, tpoW, vx, volW, x1: vx + volW, cellW, letters });
        x = vx + volW + gap;
      });
    }
    return { rs, axisW, headH, footH, plotR, maxP, minP, N, rowH, yTop, yRow, yMid, rowAt, cols, W, H, decimals: tickDecimals(d.rowSize % 1 === 0 ? 1 : d.tickSize) };
  }

  function draw() {
    const { g, W, H } = sizeCanvas(base);
    sizeCanvas(overlay);
    const d = st.data;
    status.className = `pf-status${st.error ? " err" : ""}`;
    if (st.error) {
      status.textContent = `SIGNAL LOST · ${st.error}`;
      if (!d) return;
    }
    const geo = d ? layout(W, H) : null;
    st.geo = geo;
    if (!geo) {
      status.textContent = d ? "NO SESSIONS IN THIS RANGE AND WINDOW" : "ACQUIRING…";
      return;
    }
    const sessionName = SESSIONS.find(([k]) => k === d.session)?.[1] ?? d.session;
    const win = `${minutesLabel(d.window.startMin)}–${minutesLabel(d.window.endMin)}`;
    if (!st.error) {
      status.textContent = `${d.symbol} · ${sessionName} ${win} CT · ${d.periodMin}M LETTERS · ROW ${fmtPrice(d.rowSize, tickDecimals(d.tickSize))} · ${
        st.mode === "composite" ? `COMPOSITE OF ${d.sessions.length}` : `${d.sessions.length} SESSION${d.sessions.length === 1 ? "" : "S"}`
      }`;
    }

    const { yRow, yMid, rowH, plotR, headH, footH } = geo;
    const plotBottom = H - footH;

    // Price grid and axis
    const every = [1, 2, 4, 5, 10, 20, 25, 50, 100, 200, 500].find((k) => k * rowH >= 16) ?? 1000;
    g.font = `10px ${C.mono}`;
    g.textBaseline = "middle";
    g.textAlign = "left";
    g.fillStyle = "rgba(3, 9, 15, 0.6)";
    g.fillRect(plotR, headH - 6, geo.axisW, plotBottom - headH + 12);
    g.fillStyle = rgba(C.cyan, 0.25);
    g.fillRect(plotR, headH - 6, 1, plotBottom - headH + 12);
    for (let i = 0; i < geo.N; i++) {
      const p = Number((geo.maxP - i * geo.rs).toFixed(8));
      const k = Math.round(p / geo.rs);
      if (k % every !== 0) continue;
      const y = yMid(p);
      g.fillStyle = "rgba(90, 200, 255, 0.045)";
      g.fillRect(12, Math.round(y), plotR - 12, 1);
      g.fillStyle = C.ink3;
      g.fillText(fmtPrice(p, geo.decimals), plotR + 8, y);
    }

    for (const col of geo.cols) drawColumn(g, geo, col);

    // Naked points of control run on to the axis.
    if (st.layers.npoc && st.mode === "split") {
      for (const col of geo.cols) {
        const p = col.p;
        if (!p.naked || !p.complete) continue;
        const y = Math.round(yMid(p.value.poc)) + 0.5;
        g.strokeStyle = rgba(C.gold, 0.5);
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(col.x1 + 2, y);
        g.lineTo(plotR - 2, y);
        g.stroke();
        g.fillStyle = rgba(C.gold, 0.9);
        g.font = `8.5px ${C.mono}`;
        g.textAlign = "right";
        g.fillText("nPOC", plotR - 4, y - 6);
        g.textAlign = "left";
        g.fillRect(plotR - 3, y - 2, 3, 4);
      }
    }

    // Last price
    if (d.last && d.last.price <= geo.maxP + geo.rs && d.last.price >= geo.minP - geo.rs) {
      const y = Math.round(yMid(Math.floor(Math.round(d.last.price / d.tickSize) / d.rowTicks) * d.rowSize)) + 0.5;
      g.strokeStyle = rgba(C.cyan, 0.4);
      g.setLineDash([]);
      g.beginPath();
      g.moveTo(12, y);
      g.lineTo(plotR, y);
      g.stroke();
      axisTag(g, geo, y, fmtPrice(d.last.price, tickDecimals(d.tickSize)), C.cyan, "#021018");
    }

    drawOverlay();
  }

  function axisTag(g, geo, y, text, fill, ink) {
    g.font = `600 10px ${C.mono}`;
    const w = geo.axisW - 6;
    g.fillStyle = fill;
    g.beginPath();
    g.moveTo(geo.plotR, y);
    g.lineTo(geo.plotR + 6, y - 8);
    g.lineTo(geo.plotR + w, y - 8);
    g.lineTo(geo.plotR + w, y + 8);
    g.lineTo(geo.plotR + 6, y + 8);
    g.closePath();
    g.fill();
    g.fillStyle = ink;
    g.textAlign = "left";
    g.textBaseline = "middle";
    g.fillText(text, geo.plotR + 9, y + 0.5);
  }

  function drawColumn(g, geo, col) {
    const p = col.p;
    const { yRow, yMid, rowH, rs } = geo;
    const L = st.layers;
    const inValue = (price) => price <= p.value.vah + 1e-9 && price >= p.value.val - 1e-9;
    const focused = focusKey() === p.key;

    // Header
    g.textBaseline = "alphabetic";
    g.textAlign = "left";
    const colW = col.x1 - col.x0;
    const composite = st.mode === "composite";
    const label = composite
      ? `COMPOSITE · ${p.days.length} SESSIONS · ${dayLabel(p.days[0])} → ${dayLabel(p.days.at(-1))}`
      : colW >= 70 ? dayLabel(p.key) : colW >= 34 ? dayLabel(p.key, false) : p.key.slice(8);
    g.font = `${focused ? "600 " : ""}10px ${C.mono}`;
    g.fillStyle = focused ? C.cyan : C.ink2;
    g.fillText(label, col.x0 + 2, 16);
    const sub = !p.complete ? "● LIVE" : p.dayType ? p.dayType.toUpperCase() : "";
    if (sub && (colW >= 64 || composite)) {
      g.font = `8.5px ${C.mono}`;
      g.fillStyle = !p.complete ? C.cyan : C.ink3;
      g.fillText(sub, col.x0 + 2, 29);
    }
    if (focused) {
      g.fillStyle = C.cyan;
      g.fillRect(col.x0 + 2, 33, Math.min(colW - 4, 60), 1.5);
    }

    // Value area band
    if (L.va) {
      const top = yRow(p.value.vah);
      const h = yRow(p.value.val) + rowH - top;
      g.fillStyle = rgba(C.cyan, 0.065);
      g.fillRect(col.lx - 3, top, col.x1 - col.lx + 6, h);
      g.fillStyle = rgba(C.cyan, 0.55);
      g.fillRect(col.lx - 3, top, 1.5, h);
    }

    // Initial balance, and how far the day extended past it
    if (L.ib && p.ib) {
      const x = col.x0 + 3;
      g.fillStyle = rgba(C.ib, 0.22);
      g.fillRect(x + 0.5, yMid(p.high) - rowH / 2, 1, yMid(p.low) - yMid(p.high) + rowH);
      const top = yMid(p.ib.high) - rowH / 2;
      g.fillStyle = rgba(C.ib, 0.85);
      g.fillRect(x, top, 2, yMid(p.ib.low) + rowH / 2 - top);
    }

    // Point of control line under the letters
    if (L.poc) {
      const y = Math.round(yMid(p.value.poc)) + 0.5;
      g.strokeStyle = rgba(C.gold, composite ? 0.9 : 0.55);
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(col.lx - 3, y);
      g.lineTo(col.lx + col.tpoW + 2, y);
      g.stroke();
    }
    if (L.vpoc && p.volumeValue && !L.vol) {
      const y = Math.round(yMid(p.volumeValue.poc)) + 0.5;
      g.strokeStyle = rgba(C.magenta, 0.7);
      g.beginPath();
      g.moveTo(col.lx - 3, y);
      g.lineTo(col.lx + col.tpoW + 2, y);
      g.stroke();
    }

    // Letters, blocks or (composite) bars
    const maxTpo = Math.max(1, ...p.rows.map((r) => r.tpo));
    const lastIdx = Math.max(1, (p.periods?.length ?? 1) - 1);
    const fontPx = Math.max(7, Math.min(13, rowH * 0.92, (col.cellW - 1) * 1.6));
    g.font = `500 ${fontPx}px ${C.mono}`;
    g.textAlign = "center";
    g.textBaseline = "middle";
    const periodIndex = new Map((p.periods ?? []).map((x, i) => [x.letter, i]));
    for (const r of p.rows) {
      const y = yRow(r.price);
      const isPoc = L.poc && r.price === p.value.poc;
      const valueColor = isPoc ? C.gold : L.va && inValue(r.price) ? C.cyan : C.out;
      if (composite) {
        const w = (r.tpo / maxTpo) * col.tpoW;
        g.fillStyle = isPoc ? rgba(C.gold, 0.9) : L.va && inValue(r.price) ? rgba(C.cyan, 0.55) : rgba(C.out, 0.45);
        g.fillRect(col.lx, y + (rowH > 4 ? 1 : 0), Math.max(1, w), Math.max(1, rowH - (rowH > 4 ? 2 : 0)));
        continue;
      }
      for (let j = 0; j < r.letters.length; j++) {
        const ch = r.letters[j];
        const color = st.color === "time" ? (isPoc ? C.gold : mix(C.early, C.late, (periodIndex.get(ch) ?? TPO_LETTERS.indexOf(ch)) / lastIdx)) : valueColor;
        const x = col.lx + j * col.cellW;
        if (col.letters) {
          g.fillStyle = color;
          g.fillText(ch, x + col.cellW / 2, y + rowH / 2 + 0.5);
        } else {
          g.fillStyle = color;
          const gapX = col.cellW >= 3 ? 1 : 0;
          const gapY = rowH >= 4 ? 1 : 0;
          g.fillRect(x, y + gapY / 2, Math.max(0.6, col.cellW - gapX), Math.max(0.6, rowH - gapY));
        }
      }
    }

    // Volume at price
    if (L.vol && col.volW > 0) {
      const maxV = Math.max(1, ...p.rows.map((r) => r.volume));
      for (const r of p.rows) {
        if (!r.volume) continue;
        const isV = p.volumeValue && r.price === p.volumeValue.poc;
        g.fillStyle = isV && L.vpoc ? rgba(C.magenta, 0.85) : rgba(C.deep, 0.5);
        const gapY = rowH >= 4 ? 1 : 0;
        g.fillRect(col.vx, yRow(r.price) + gapY / 2, Math.max(1, (r.volume / maxV) * col.volW), Math.max(0.6, rowH - gapY));
      }
    }

    // Single prints between the extremes
    for (const s of p.singles ?? []) {
      const top = yMid(s.high) - rowH / 2;
      g.fillStyle = rgba(C.ink2, 0.55);
      g.fillRect(col.lx - 7, top, 1, yMid(s.low) + rowH / 2 - top);
    }

    // Open and close
    if (!composite) {
      const yo = yMid(p.open);
      g.fillStyle = C.ink;
      g.beginPath();
      g.moveTo(col.lx - 2, yo);
      g.lineTo(col.lx - 6, yo - 3.5);
      g.lineTo(col.lx - 6, yo + 3.5);
      g.closePath();
      g.fill();
      const closeRow = p.rows.find((r) => p.close >= r.price && p.close < r.price + rs - 1e-9) ?? p.rows.at(-1);
      const xc = col.lx + (closeRow?.letters.length ?? 1) * col.cellW + 2;
      const yc = yMid(closeRow?.price ?? p.close);
      g.fillStyle = p.complete ? C.ink : C.cyan;
      g.beginPath();
      g.moveTo(xc, yc);
      g.lineTo(xc + 4, yc - 3.5);
      g.lineTo(xc + 4, yc + 3.5);
      g.closePath();
      g.fill();
    } else if (st.data?.sessions?.length) {
      // Each session's point of control along the left edge: where value moved.
      st.data.sessions.forEach((s, i, all) => {
        const y = yMid(s.value.poc);
        const x = col.x0 + 4 + (i / Math.max(1, all.length - 1)) * 14;
        g.fillStyle = rgba(C.gold, 0.35 + 0.65 * (i / Math.max(1, all.length - 1)));
        g.fillRect(x - 2, y - 2, 4, 4);
      });
    }
  }

  function drawOverlay() {
    const { g, H } = sizeCanvas(overlay);
    const geo = st.geo;
    const h = st.hover;
    if (!geo || !h) return;
    const y = geo.yRow(h.price);
    g.fillStyle = "rgba(226, 245, 255, 0.07)";
    g.fillRect(12, y, geo.plotR - 12, geo.rowH);
    g.fillStyle = "rgba(226, 245, 255, 0.35)";
    g.fillRect(12, Math.round(y + geo.rowH / 2), geo.plotR - 12, 1);
    const col = geo.cols[h.col];
    if (col) {
      g.strokeStyle = rgba(C.cyan, 0.35);
      g.strokeRect(col.x0 + 0.5, geo.headH - 4.5, col.x1 - col.x0, H - geo.headH - geo.footH + 8);
    }
    axisTag(g, geo, Math.round(y + geo.rowH / 2) + 0.5, fmtPrice(h.price, geo.decimals), C.ink, "#021018");
  }

  // ---------------------------------------------------------------- hover

  function hitColumn(geo, x) {
    let best = -1;
    geo.cols.forEach((c, i) => {
      if (x >= c.x0 - 6 && x <= c.x1 + 8) best = i;
    });
    return best;
  }

  overlay.addEventListener("mousemove", (e) => {
    const geo = st.geo;
    if (!geo) return;
    const r = overlay.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    const price = geo.rowAt(y);
    const colIdx = hitColumn(geo, x);
    if (price === null || x > geo.plotR) {
      if (st.hover) {
        st.hover = null;
        drawOverlay();
        hideTip();
      }
      return;
    }
    const prevKey = focusKey();
    st.hover = { price, col: colIdx };
    drawOverlay();
    if (focusKey() !== prevKey) {
      renderReadout();
      draw();
    }
    const col = geo.cols[colIdx];
    if (!col) {
      hideTip();
      return;
    }
    const p = col.p;
    const row = p.rows.find((rr) => Math.abs(rr.price - price) < geo.rs / 2);
    const dp = tickDecimals(st.data.tickSize);
    const notes = [];
    if (row && row.price === p.value.poc) notes.push("POC");
    if (row && p.volumeValue && row.price === p.volumeValue.poc) notes.push("VPOC");
    if (row && price <= p.value.vah && price >= p.value.val) notes.push("in value");
    showTip(e.clientX, e.clientY, `${st.mode === "composite" ? "Composite" : dayLabel(p.key)} · ${fmtPrice(price, dp)}`, [
      ...(st.mode === "composite" ? [] : [{ name: "Letters", value: row?.letters || "—" }]),
      { name: "TPOs", value: String(row?.tpo ?? 0) },
      { name: "Volume", value: row ? num.format(row.volume) : "0" },
      ...(notes.length ? [{ name: "Note", value: notes.join(" · ") }] : []),
    ]);
  });
  overlay.addEventListener("mouseleave", () => {
    const prevKey = focusKey();
    st.hover = null;
    drawOverlay();
    hideTip();
    if (focusKey() !== prevKey) {
      renderReadout();
      draw();
    }
  });
  overlay.addEventListener("click", () => {
    const col = st.geo?.cols[st.hover?.col ?? -1];
    if (!col || st.mode === "composite") return;
    st.pinned = st.pinned === col.p.key ? null : col.p.key;
    renderReadout();
    renderTable();
    draw();
  });

  // ---------------------------------------------------------------- readout

  function focusKey() {
    if (st.mode === "composite") return st.data?.composite?.key ?? null;
    if (st.pinned && st.data?.sessions.some((s) => s.key === st.pinned)) return st.pinned;
    const h = st.geo?.cols[st.hover?.col ?? -1];
    if (h) return h.p.key;
    return st.data?.sessions.at(-1)?.key ?? null;
  }

  function focused() {
    const k = focusKey();
    return profilesShown().find((p) => p.key === k) ?? null;
  }

  function renderReadout() {
    const d = st.data;
    const p = focused();
    if (!d || !p) {
      readout.replaceChildren(el("div", { class: "empty", text: st.error ? "No reading" : "Waiting for data" }));
      return;
    }
    const dp = tickDecimals(d.tickSize);
    const f = (v) => fmtPrice(v, dp);
    const pts = (v) => `${fmtPrice(v, dp)} · ${num.format(Math.round(v / d.tickSize))}t`;
    const kv = (rows) => el("dl", { class: "kv" }, rows.filter(Boolean).flatMap(([k, v, cls, key]) => [
      el("dt", {}, key ? el("i", { class: "key", style: { background: `var(${key})` } }) : null, k),
      el("dd", { class: cls ?? "", text: v }),
    ]));
    const sec = (title, ...body) => el("div", { class: "read-sec" }, el("h3", { text: title }), ...body);
    const composite = st.mode === "composite";
    const ibR = p.ib ? p.ib.high - p.ib.low : null;
    const opened = p.openedVs
      ? `${p.openedVs.value === "inside" ? "in value" : `${p.openedVs.value} value`}${p.openedVs.range === "outside" ? ", out of range" : ""}`
      : "—";
    const ext = (v) => (ibR ? `${f(v)} · ${(v / ibR).toFixed(1)}×IB` : f(v));
    const vol = p.volumeValue;

    const naked = composite ? [] : d.sessions.filter((s) => s.naked && s.complete).reverse();
    const last = d.last?.price;

    const parts = [
      el("div", { class: "read-title", text: composite ? `${p.days.length}-SESSION COMPOSITE` : dayLabel(p.key) }),
      el("div", { class: "read-sub" },
        tag(d.session === "custom" ? `${minutesLabel(d.window.startMin)}–${minutesLabel(d.window.endMin)}` : d.session.toUpperCase(), "tag-cyan"),
        !p.complete ? tag("Live", "tag-cyan tag-live") : null,
        p.dayType ? tag(p.dayType, "", ) : null,
        composite ? tag(`${dayLabel(p.days[0], false)} → ${dayLabel(p.days.at(-1), false)}`) : null,
        st.pinned && !composite ? tag("Held") : null),
      kv([
        ["Open", f(p.open)],
        ["High", f(p.high)],
        ["Low", f(p.low)],
        ["Close", f(p.close), p.complete ? "" : "live-text"],
        ["Range", pts(p.high - p.low)],
        composite ? null : ["Time", `${hm(p.firstBarT)} – ${hm(p.lastBarT + 5 * 60_000)}`],
      ]),
      sec("Value · letters", kv([
        ["POC", f(p.value.poc), "", "--gold"],
        ["VAH", f(p.value.vah), "", "--cyan"],
        ["VAL", f(p.value.val), "", "--cyan"],
        ["Width", pts(p.value.vah - p.value.val)],
        ["TPOs", num.format(p.tpo)],
      ])),
      vol
        ? sec("Value · volume", kv([
            ["VPOC", f(vol.poc), "", "--magenta"],
            ["VAH", f(vol.vah)],
            ["VAL", f(vol.val)],
            ["Volume", num.format(p.volume)],
          ]))
        : null,
      p.ib
        ? sec("Initial balance", kv([
            ["High", f(p.ib.high), "", "--ib"],
            ["Low", f(p.ib.low), "", "--ib"],
            ["Range", pts(ibR)],
            ["Ext up", p.extension.up > 0 ? ext(p.extension.up) : "none"],
            ["Ext down", p.extension.down > 0 ? ext(p.extension.down) : "none"],
          ]))
        : null,
      sec("Structure", kv([
        composite ? null : ["Opened", opened],
        ["Buying tail", p.tails.bottom ? `${p.tails.bottom} rows` : "none"],
        ["Selling tail", p.tails.top ? `${p.tails.top} rows` : "none"],
        ["Poor high", p.complete ? (p.poor.high ? "yes" : "no") : "—", p.complete && p.poor.high ? "warn-text" : ""],
        ["Poor low", p.complete ? (p.poor.low ? "yes" : "no") : "—", p.complete && p.poor.low ? "warn-text" : ""],
        ["Single prints", p.singles.length ? p.singles.map((s) => `${f(s.low)}–${f(s.high)}`).join(", ") : "none"],
      ])),
      naked.length
        ? sec("Naked POCs", ...naked.map((s) =>
            el("div", { class: "npoc" },
              el("span", { class: "muted", text: dayLabel(s.key, false) }),
              el("span", { text: f(s.value.poc) }),
              el("span", { class: "muted", text: has(last) ? `${last - s.value.poc >= 0 ? "+" : "−"}${f(Math.abs(last - s.value.poc))}` : "" }))
          ))
        : null,
      p.dayType ? el("p", { class: "prose", style: { marginTop: "10px", fontSize: "10.5px" }, text: "Day shape is a rule of thumb from the initial balance, range extension and close." }) : null,
    ];
    // replaceChildren would print a null as text.
    readout.replaceChildren(...parts.filter(Boolean));
  }

  function renderTable() {
    tableBox.hidden = !st.table;
    base.hidden = st.table;
    overlay.hidden = st.table;
    if (!st.table) return;
    const d = st.data;
    const p = focused();
    if (!d || !p) {
      tableBox.replaceChildren(el("div", { class: "empty", text: "No data" }));
      return;
    }
    const dp = tickDecimals(d.tickSize);
    tableBox.replaceChildren(
      table(
        [
          { label: "Price", num: true, render: (r) => fmtPrice(r.price, dp) },
          ...(st.mode === "composite" ? [] : [{ label: "Letters", render: (r) => r.letters }]),
          { label: "TPOs", num: true, render: (r) => String(r.tpo) },
          { label: "Volume", num: true, render: (r) => num.format(r.volume) },
          {
            label: "",
            render: (r) =>
              [r.price === p.value.poc ? "POC" : "", p.volumeValue && r.price === p.volumeValue.poc ? "VPOC" : "", r.price <= p.value.vah && r.price >= p.value.val ? "value" : ""]
                .filter(Boolean)
                .join(" · "),
          },
        ],
        p.rows,
        "No rows"
      )
    );
  }

  // ---------------------------------------------------------------- life

  ctx.onSymbol(() => {
    st.pinned = null;
    st.rowTicks = null;
    load();
  });

  let raf = 0;
  new ResizeObserver(() => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => {
      if (!stage.clientWidth) return;
      const target = Math.floor(plotHeight() / ROW_PX);
      if (st.rowTicks === null && st.targetRows && Math.abs(target - st.targetRows) / st.targetRows > 0.25) load();
      else draw();
    });
  }).observe(stage);

  renderToolbar();
  renderReadout();

  return {
    el: root,
    every: 60_000,
    refresh() {
      // A range that ended before the latest session will not change.
      const d = st.data;
      if (d && st.to && d.available?.last && st.to < d.available.last) return;
      return load();
    },
    show() {
      renderToolbar();
    },
  };
}
