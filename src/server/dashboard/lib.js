/*
 * Shared pieces for the console: DOM builders, formatting, Central Time,
 * the tooltip, tables and small SVG charts.
 *
 * Every string reaches the page through textContent. Strategy names,
 * headlines and model output are data, never markup.
 */

export const CT = "America/Chicago";
export const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------------ DOM

const SVG_NS = "http://www.w3.org/2000/svg";

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  setAttrs(node, attrs);
  append(node, children);
  return node;
}

export function svg(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  setAttrs(node, attrs, true);
  append(node, children);
  return node;
}

function setAttrs(node, attrs, isSvg = false) {
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "text") node.textContent = String(v);
    else if (k === "class" && !isSvg) node.className = v;
    else if (k === "style" && typeof v === "object") Object.assign(node.style, v);
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
    else node.setAttribute(k, v === true ? "" : String(v));
  }
}

function append(node, children) {
  for (const c of children.flat(Infinity)) {
    if (c === undefined || c === null || c === false) continue;
    node.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
  }
}

// ------------------------------------------------------------------ format

export const has = (v) => v !== null && v !== undefined && Number.isFinite(v);
const usd0f = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const usd2f = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2 });
const usd4f = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 4 });
export const num = new Intl.NumberFormat("en-US");
const compactf = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

// A value that rounds to zero is shown as zero: no sign and no gain or loss tone.
const signOf = (v, text) => (!/[1-9]/.test(text) ? "" : v > 0 ? "+" : "−");
export const money = (v, digits = 0) => (has(v) ? (digits ? usd2f : usd0f).format(v).replace(/^-/, "−") : "—");
export const signed = (v, digits = 2) => {
  if (!has(v)) return "—";
  const text = (digits ? usd2f : usd0f).format(Math.abs(v));
  return signOf(v, text) + text;
};
export const pct = (v, d = 0) => (has(v) ? `${(v * 100).toFixed(d)}%` : "—");
export const rMult = (v) => {
  if (!has(v)) return "—";
  const text = Math.abs(v).toFixed(2);
  return `${signOf(v, text)}${text}R`;
};
export const compact = (v) => (has(v) ? compactf.format(v) : "—");
export const tone = (v) => (!has(v) || Math.abs(v) < 0.005 ? "" : v > 0 ? "gain" : "loss");
export const words = (s) => String(s ?? "").replaceAll("_", " ");
export const shortModel = (m) => String(m ?? "").split("/").pop();

/** Decimals a tick size needs: 0.25 → 2, 0.1 → 1, 5 → 0. */
export const tickDecimals = (tick) => (String(Number(tick.toPrecision(10))).split(".")[1] ?? "").length;
const priceFormats = new Map();
export function price(v, decimals = 2) {
  if (!has(v)) return "—";
  let f = priceFormats.get(decimals);
  if (!f) {
    f = new Intl.NumberFormat("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
    priceFormats.set(decimals, f);
  }
  return f.format(v);
}
/** A price with no more decimals than it needs, for instruments of unknown tick. */
export const px = (v) => (has(v) ? num.format(Number(v.toFixed(4))) : "—");

// A classifier call costs a few thousandths of a cent, which must not print as $0.00.
export function cost(v) {
  if (!has(v)) return "—";
  const a = Math.abs(v);
  if (a === 0) return "$0.00";
  if (a < 0.01) return `$${Number(a.toPrecision(2))}`;
  return a < 1 ? usd4f.format(v) : usd2f.format(v);
}

export function duration(ms) {
  if (!has(ms)) return "—";
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** hh:mm:ss for a countdown. */
export function countdown(ms) {
  if (!has(ms) || ms < 0) return "—";
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const pad = (n) => String(n).padStart(2, "0");
  return `${h >= 24 ? `${Math.floor(h / 24)}d ` : ""}${pad(h % 24)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

// ------------------------------------------------------------------ central time

const partsFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: CT, hourCycle: "h23", weekday: "short",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
});
const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function ctParts(t) {
  const p = {};
  for (const x of partsFmt.formatToParts(new Date(t))) p[x.type] = x.value;
  const hour = Number(p.hour) % 24;
  return {
    year: Number(p.year), month: Number(p.month), day: Number(p.day),
    hour, minute: Number(p.minute), second: Number(p.second),
    weekday: WEEKDAYS[p.weekday], minuteOfDay: hour * 60 + Number(p.minute),
  };
}

/** Offset that turns a UTC instant into Central wall-clock time, for chart axes. */
export function ctOffset(t) {
  const p = ctParts(t);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(t / 1000) * 1000;
}

const hmFmt = new Intl.DateTimeFormat("en-US", { timeZone: CT, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const stampFmt = new Intl.DateTimeFormat("en-US", { timeZone: CT, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export const hm = (t) => (has(t) ? hmFmt.format(t) : "—");
export const stamp = (t) => (has(t) ? stampFmt.format(t) : "—");

const DOW = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
const MON = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
/** "2026-09-29" → "TUE 29 SEP" */
export function dayLabel(day, withMonth = true) {
  const [y, m, d] = day.split("-").map(Number);
  const dow = DOW[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return withMonth ? `${dow} ${String(d).padStart(2, "0")} ${MON[m - 1]}` : `${dow} ${String(d).padStart(2, "0")}`;
}

/** Where the Globex week stands at `t`, and the next boundary. */
export function sessionPhase(t) {
  const p = ctParts(t);
  const m = p.minuteOfDay;
  const wd = p.weekday;
  const at = (hh, mm, addDays = 0) => {
    // The instant of hh:mm CT, `addDays` calendar days from today.
    const base = t - (m * 60 + p.second) * 1000 + addDays * 86_400_000;
    const guess = base + (hh * 60 + mm) * 60_000;
    // Correct for a daylight-saving change between now and then.
    return guess + (ctOffset(t) - ctOffset(guess));
  };
  const weekend = wd === 6 || (wd === 0 && m < 17 * 60) || (wd === 5 && m >= 16 * 60);
  if (weekend) {
    const toSun = (7 - wd) % 7;
    return { key: "closed", label: "MARKET CLOSED", next: "GLOBEX OPENS", at: at(17, 0, toSun) };
  }
  if (m >= 16 * 60 && m < 17 * 60) return { key: "break", label: "DAILY BREAK", next: "GLOBEX OPENS", at: at(17, 0) };
  if (m >= 8 * 60 + 30 && m < 15 * 60) return { key: "rth", label: "REGULAR HOURS", next: "RTH CLOSE", at: at(15, 0) };
  if (m >= 15 * 60 && m < 16 * 60) return { key: "post", label: "POST-CLOSE", next: "DAILY BREAK", at: at(16, 0) };
  return { key: "globex", label: "OVERNIGHT", next: "RTH OPEN", at: m >= 17 * 60 ? at(8, 30, 1) : at(8, 30) };
}

// ------------------------------------------------------------------ transport

export async function get(path) {
  const res = await fetch(path, { cache: "no-store" });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `${path}: HTTP ${res.status}`);
  }
  return res.json();
}

let TOKEN = document.querySelector('meta[name="control-token"]')?.content ?? "";

/**
 * A request that changes something; the server wants the page's token. The
 * token is minted when the engine starts, so a page that has outlived a
 * restart carries a stale one: on a refusal the page fetches the current
 * token once and tries again, and says plainly if that does not work.
 */
export async function post(path, body, signal) {
  const send = () =>
    fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Control-Token": TOKEN },
      body: JSON.stringify(body ?? {}),
      signal,
    });
  let res = await send();
  if (res.status === 403) {
    try {
      const fresh = await (await fetch("/api/token", { cache: "no-store" })).json();
      if (fresh?.token) TOKEN = fresh.token;
    } catch {
      // the engine may be restarting; the retry below says so
    }
    res = await send();
    if (res.status === 403) throw new Error("The console is out of date with the engine. Reload the page.");
  }
  return res;
}

// ------------------------------------------------------------------ tooltip

export function showTip(x, y, title, rows) {
  const t = $("tip");
  if (!t) return;
  t.replaceChildren(
    title ? el("div", { class: "tip-title", text: title }) : null,
    ...rows.map((r) =>
      el(
        "div",
        { class: "tip-row" },
        r.color ? el("i", { class: "tip-key", style: { background: r.color } }) : null,
        el("span", { class: "tip-name", text: r.name }),
        el("b", { class: r.cls ?? "", text: r.value })
      )
    )
  );
  t.hidden = false;
  const w = t.offsetWidth;
  const h = t.offsetHeight;
  const left = x + 16 + w > window.innerWidth ? x - w - 16 : x + 16;
  const top = Math.min(Math.max(8, y - h / 2), window.innerHeight - h - 8);
  t.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
}

export function hideTip() {
  const t = $("tip");
  if (t) t.hidden = true;
}

// ------------------------------------------------------------------ pieces

export const tag = (text, cls = "") => el("span", { class: `tag ${cls}`.trim(), text });
export const sideTag = (s) => tag(s === "long" ? "LONG" : "SHORT", s === "long" ? "tag-good" : "tag-bad");

/** A panel with a coded header. */
export function panel(code, title, ...body) {
  return el(
    "section",
    { class: "panel" },
    el("header", { class: "panel-head" }, el("span", { class: "panel-code", text: code }), el("h2", { text: title })),
    ...body
  );
}

/**
 * A table. columns: [{ label, render(row) → string | Node, num?, tone?(row), cls? }]
 */
export function table(columns, rows, emptyText) {
  if (!rows.length) return el("div", { class: "empty", text: emptyText });
  return el(
    "table",
    { class: "grid-table" },
    el("thead", {}, el("tr", {}, columns.map((c) => el("th", { class: c.num ? "num" : "", text: c.label, title: c.title ?? "" })))),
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

/** A thin labelled meter. level: "", "warn", "bad", "good". */
export function meter(label, value, fraction, level = "", note = "") {
  const f = Math.max(0, Math.min(1, has(fraction) ? fraction : 0));
  return el(
    "div",
    { class: `meter ${level ? `meter-${level}` : ""}`, title: note },
    el("div", { class: "meter-top" }, el("span", { class: "meter-label", text: label }), el("span", { class: "meter-value", text: value })),
    el("div", { class: "meter-track" }, el("div", { class: "meter-fill", style: { width: `${(f * 100).toFixed(1)}%` } }))
  );
}

/** A labelled figure: small caps label over a number. */
export function stat(label, value, cls = "", title = "") {
  return el("div", { class: "stat", title }, el("span", { class: "stat-label", text: label }), el("span", { class: `stat-value ${cls}`, text: value }));
}

// ------------------------------------------------------------------ svg charts

const niceStep = (span, count) => {
  const raw = span / Math.max(count, 1);
  const mag = 10 ** Math.floor(Math.log10(raw || 1));
  const n = raw / mag;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * mag;
};

export function ticks(lo, hi, count = 4) {
  if (!(hi > lo)) return [lo];
  const step = niceStep(hi - lo, count);
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(Number(v.toFixed(10)));
  return out;
}

/**
 * Lines over time on one axis. series: [{ name, color, points: [{t, v}] , width? }]
 */
export function lineChart(box, { series, format, emptyText, height }) {
  box.replaceChildren();
  const pts = series.flatMap((s) => s.points);
  if (pts.length < 2) {
    box.appendChild(el("div", { class: "empty", text: emptyText }));
    return;
  }
  const W = Math.max(box.clientWidth, 200);
  const H = height ?? Math.max(box.clientHeight, 120);
  const m = { l: 8, r: 64, t: 10, b: 20 };
  const t0 = Math.min(...pts.map((p) => p.t));
  const t1 = Math.max(...pts.map((p) => p.t));
  let lo = Math.min(...pts.map((p) => p.v));
  let hi = Math.max(...pts.map((p) => p.v));
  if (hi === lo) { hi += 1; lo -= 1; }
  const pad = (hi - lo) * 0.08;
  lo -= pad; hi += pad;
  const x = (t) => m.l + ((t - t0) / Math.max(t1 - t0, 1)) * (W - m.l - m.r);
  const y = (v) => m.t + ((hi - v) / (hi - lo)) * (H - m.t - m.b);
  const root = svg("svg", { width: W, height: H, class: "chart-svg", role: "img" });
  for (const v of ticks(lo, hi, 4)) {
    root.appendChild(svg("line", { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v), class: "grid" }));
    root.appendChild(svg("text", { x: W - m.r + 6, y: y(v) + 3, class: "axis", text: format(v) }));
  }
  root.appendChild(svg("text", { x: m.l, y: H - 5, class: "axis", text: stamp(t0) }));
  root.appendChild(svg("text", { x: W - m.r, y: H - 5, class: "axis", "text-anchor": "end", text: stamp(t1) }));
  for (const s of series) {
    if (s.points.length < 2) continue;
    const d = s.points.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join("");
    root.appendChild(svg("path", { d, fill: "none", stroke: s.color, "stroke-width": s.width ?? 2, "stroke-linejoin": "round", class: s.glow ? "glow" : "" }));
    const last = s.points[s.points.length - 1];
    root.appendChild(svg("circle", { cx: x(last.t), cy: y(last.v), r: 3, fill: s.color }));
  }
  // Crosshair
  const cross = svg("line", { y1: m.t, y2: H - m.b, class: "cross", visibility: "hidden" });
  root.appendChild(cross);
  const hit = svg("rect", { x: m.l, y: 0, width: W - m.l - m.r, height: H, fill: "transparent" });
  hit.addEventListener("mousemove", (e) => {
    const r = root.getBoundingClientRect();
    const t = t0 + ((e.clientX - r.left - m.l) / (W - m.l - m.r)) * (t1 - t0);
    cross.setAttribute("x1", e.clientX - r.left);
    cross.setAttribute("x2", e.clientX - r.left);
    cross.setAttribute("visibility", "visible");
    const rows = series.map((s) => {
      let best = s.points[0];
      for (const p of s.points) if (Math.abs(p.t - t) < Math.abs(best.t - t)) best = p;
      return { name: s.name, value: format(best.v), color: s.color, t: best.t };
    });
    showTip(e.clientX, e.clientY, stamp(rows[0]?.t), rows);
  });
  hit.addEventListener("mouseleave", () => {
    cross.setAttribute("visibility", "hidden");
    hideTip();
  });
  root.appendChild(hit);
  box.appendChild(root);
}

/**
 * Columns from a zero baseline. items: [{ label, value, title, extra: [{name, value}] }]
 * Diverging values take the gain and loss tones.
 */
export function columnChart(box, { items, format, emptyText, diverging = false, color = "var(--cyan)" }) {
  box.replaceChildren();
  if (!items.length) {
    box.appendChild(el("div", { class: "empty", text: emptyText }));
    return;
  }
  const W = Math.max(box.clientWidth, 200);
  const H = Math.max(box.clientHeight, 120);
  const m = { l: 8, r: 64, t: 10, b: 20 };
  const vals = items.map((i) => i.value);
  let lo = Math.min(0, ...vals);
  let hi = Math.max(0, ...vals);
  if (hi === lo) hi = lo + 1;
  const y = (v) => m.t + ((hi - v) / (hi - lo)) * (H - m.t - m.b);
  const slot = (W - m.l - m.r) / items.length;
  const bw = Math.max(2, Math.min(28, slot - 2));
  const root = svg("svg", { width: W, height: H, class: "chart-svg", role: "img" });
  for (const v of ticks(lo, hi, 4)) {
    root.appendChild(svg("line", { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v), class: v === 0 ? "baseline" : "grid" }));
    root.appendChild(svg("text", { x: W - m.r + 6, y: y(v) + 3, class: "axis", text: format(v) }));
  }
  items.forEach((it, i) => {
    const x0 = m.l + i * slot + (slot - bw) / 2;
    const top = Math.min(y(it.value), y(0));
    const h = Math.max(1, Math.abs(y(it.value) - y(0)));
    const fill = diverging ? (it.value >= 0 ? "var(--good)" : "var(--bad)") : color;
    const bar = svg("rect", { x: x0, y: top, width: bw, height: h, rx: Math.min(2, bw / 2), fill, class: "col" });
    const target = svg("rect", { x: m.l + i * slot, y: m.t, width: slot, height: H - m.t - m.b, fill: "transparent" });
    target.addEventListener("mousemove", (e) =>
      showTip(e.clientX, e.clientY, it.title ?? it.label, [{ name: "value", value: format(it.value) }, ...(it.extra ?? [])])
    );
    target.addEventListener("mouseleave", hideTip);
    root.append(bar, target);
    if (items.length <= 16 || i % Math.ceil(items.length / 12) === 0) {
      root.appendChild(svg("text", { x: x0 + bw / 2, y: H - 5, class: "axis", "text-anchor": "middle", text: it.label }));
    }
  });
  box.appendChild(root);
}
