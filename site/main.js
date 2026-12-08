// Tick Vision site. No analytics, no cookies, no network calls.
const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const LIME = "#d4ff3a", ORANGE = "#ff6a3d";

function fitCanvas(canvas) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = canvas.clientWidth, h = canvas.clientHeight;
  canvas.width = w * dpr; canvas.height = h * dpr;
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

/* ---------- scroll progress ---------- */
(() => {
  const bar = $("#progress");
  const on = () => {
    const max = document.documentElement.scrollHeight - innerHeight;
    bar.style.transform = `scaleX(${max > 0 ? scrollY / max : 0})`;
  };
  addEventListener("scroll", on, { passive: true }); on();
})();

/* ---------- hero: random-walk candles with a crosshair ---------- */
(() => {
  const canvas = $("#tape"), hero = $(".hero");
  if (!canvas) return;
  const CW = 12;
  let ctx, w, h, candles = [], price = 100, offset = 0, mouse = null;
  const next = (p) => {
    const o = p, c = o + (Math.random() - 0.49) * 1.1;
    return { o, c, h: Math.max(o, c) + Math.random() * 0.5, l: Math.min(o, c) - Math.random() * 0.5 };
  };
  const resize = () => {
    ({ ctx, w, h } = fitCanvas(canvas));
    const need = Math.ceil(w / CW) + 3;
    while (candles.length < need) { const k = next(price); candles.push(k); price = k.c; }
  };
  const draw = () => {
    ctx.clearRect(0, 0, w, h);
    let lo = Infinity, hi = -Infinity;
    for (const k of candles) { lo = Math.min(lo, k.l); hi = Math.max(hi, k.h); }
    const pad = (hi - lo) * 0.18; lo -= pad; hi += pad;
    const y = (v) => h * 0.08 + (1 - (v - lo) / (hi - lo)) * h * 0.8;
    const inv = (py) => lo + (1 - (py - h * 0.08) / (h * 0.8)) * (hi - lo);

    ctx.strokeStyle = "rgba(239,234,223,0.045)"; ctx.lineWidth = 1;
    for (let gy = 0; gy < h; gy += 64) { ctx.beginPath(); ctx.moveTo(0, gy + .5); ctx.lineTo(w, gy + .5); ctx.stroke(); }

    candles.forEach((k, i) => {
      const x = i * CW - offset, up = k.c >= k.o;
      const a = 0.25 + 0.55 * Math.min(1, Math.max(0, (x - w * 0.25) / (w * 0.45)));
      ctx.globalAlpha = a;
      ctx.fillStyle = ctx.strokeStyle = up ? LIME : ORANGE;
      ctx.beginPath(); ctx.moveTo(x + CW / 2 + .5, y(k.h)); ctx.lineTo(x + CW / 2 + .5, y(k.l)); ctx.stroke();
      const t = y(Math.max(k.o, k.c)), b = y(Math.min(k.o, k.c));
      ctx.fillRect(x + 2, t, CW - 4, Math.max(1, b - t));
    });
    ctx.globalAlpha = 1;

    if (mouse) {
      const i = Math.max(0, Math.min(candles.length - 1, Math.floor((mouse.x + offset) / CW)));
      const k = candles[i], cx = i * CW - offset + CW / 2;
      ctx.setLineDash([3, 4]); ctx.strokeStyle = "rgba(239,234,223,.45)";
      ctx.beginPath(); ctx.moveTo(cx + .5, 0); ctx.lineTo(cx + .5, h); ctx.moveTo(0, mouse.y + .5); ctx.lineTo(w, mouse.y + .5); ctx.stroke();
      ctx.setLineDash([]);
      const label = inv(mouse.y).toFixed(2);
      ctx.font = "12px ui-monospace, SFMono-Regular, Menlo, monospace";
      const tw = ctx.measureText(label).width + 12;
      ctx.fillStyle = LIME; ctx.fillRect(w - tw - 8, mouse.y - 10, tw, 20);
      ctx.fillStyle = "#0b0c0e"; ctx.fillText(label, w - tw - 2, mouse.y + 4);
      $("#ro-bar").textContent = `BAR ${String(i + 1).padStart(3, "0")}`;
      $("#ro-ohlc").textContent = `O ${k.o.toFixed(2)}  H ${k.h.toFixed(2)}  L ${k.l.toFixed(2)}  C ${k.c.toFixed(2)}`;
    }
  };
  const step = () => {
    offset += 0.35;
    if (offset >= CW) { offset -= CW; candles.shift(); const k = next(price); candles.push(k); price = k.c; }
    draw(); requestAnimationFrame(step);
  };
  hero.addEventListener("mousemove", (e) => { const r = canvas.getBoundingClientRect(); mouse = { x: e.clientX - r.left, y: e.clientY - r.top }; if (reduce) draw(); });
  hero.addEventListener("mouseleave", () => { mouse = null; $("#ro-bar").textContent = "—"; $("#ro-ohlc").textContent = "move over the chart"; if (reduce) draw(); });
  resize(); addEventListener("resize", () => { resize(); draw(); });
  if (reduce) draw(); else requestAnimationFrame(step);
})();

/* ---------- worked example ---------- */
(() => {
  const EX = [
    {
      say: "On NQ, when price breaks above the high of the first 30 minutes on strong volume, and it's above VWAP, buy. Stop at one and a half times the average range, take profit at twice what I risked, and only take trades before 11 Central.",
      rules: {
        name: "Opening range breakout long", side: "long", symbols: ["NQ"],
        entry: { all: [
          { left: "close", op: "crosses_above", right: "or_high" },
          { left: "rvol", op: ">=", right: 1.2 },
          { left: "close", op: ">", right: "vwap" } ] },
        stop: { type: "atr", mult: 1.5 }, target: { type: "r", mult: 2 },
        windows: [{ start: "09:00", end: "11:00" }], cooldownBars: 12,
        management: { breakevenAtR: 1, timeStopBars: 36 },
      },
      bars: [0.5, 0.8, -0.3, 0.6, 1.0, 0.4, 0.7, -0.5, 0.9, 0.3, 0.6, 0.5, 0.4, 0.6],
      checks: [
        [1, "Rules are valid", "Fixed format, checked before anything runs. No generated code.", "ok"],
        [1, "Holds long enough", "Average hold of at least 15 minutes.", "avg 38 min"],
        [1, "Lasting results", "Makes money in 3/4 of half-year stretches, and in the latest.", "10 of 12"],
        [1, "Unseen data", "Holds up on the history it never saw.", "2 of 2"],
        [1, "Scrambled prices", "Does clearly better on real prices than on the same bars shuffled.", "better"],
        [1, "Rising bar for luck", "Clears a bar set by the number of experiments run so far.", "37 tries"],
        [1, "Not a repeat", "Same rules not tested in the last month; at most two variants per idea.", "ok"],
      ],
      verdict: ["Passed the backtest", "pass"],
      flow: [
        ["done", "Candidate", "Passed every backtest check."],
        ["here", "Shadow: forward test", "Follows live prices with simulated fills. Every setup is recorded, taken or not."],
        ["", "Promoted: trades automatically", "Once the forward record clears the bar, its setups become real orders on the accounts you listed."],
        ["", "Demoted, or retired", "If results decay it steps back to simulation; persistent losses retire it."],
      ],
      log: [
        ["09:14:02", "setup", "Opening range breakout long · NQ · close crossed or_high, rvol 1.4"],
        ["09:14:03", "review", "take · matches the rules, nothing unusual in the tape"],
        ["09:14:03", "risk", "1 contract · daily loss limit 12% used · drawdown ok"],
        ["09:14:04", "order", "BUY 1 NQ · stop 1.5 ATR · target 2R · account …1234"],
        ["09:14:04", "filled", "working: stop and target placed as a bracket"],
        ["09:41:37", "exit", "target hit · logged to the strategy's live record"],
      ],
    },
    {
      say: "On ES, if price spikes more than two standard deviations above VWAP in the first hour, sell it and expect it to snap back. Stop one average range above, take profit at VWAP.",
      rules: {
        name: "Morning spike fade short", side: "short", symbols: ["ES"],
        entry: { all: [
          { left: "close", op: "crosses_above", right: "vwap_upper" } ] },
        stop: { type: "atr", mult: 1 }, target: { type: "level", feature: "vwap" },
        windows: [{ start: "08:30", end: "09:30" }], cooldownBars: 6,
        management: { timeStopBars: 24 },
      },
      bars: [0.9, -0.4, 0.7, -0.6, 0.5, -0.2, 0.8, -0.7, 0.3, -0.5, 0.4, -0.6, -0.3, -0.5],
      checks: [
        [1, "Rules are valid", "Fixed format, checked before anything runs. No generated code.", "ok"],
        [1, "Holds long enough", "Average hold of at least 15 minutes.", "avg 21 min"],
        [0, "Lasting results", "Makes money in 3/4 of half-year stretches, and in the latest.", "6 of 12"],
        [0, "Unseen data", "Holds up on the history it never saw.", "0 of 2"],
        [0, "Scrambled prices", "Does clearly better on real prices than on the same bars shuffled.", "no better"],
        [0, "Rising bar for luck", "Clears a bar set by the number of experiments run so far.", "missed"],
        [1, "Not a repeat", "Same rules not tested in the last month; at most two variants per idea.", "ok"],
      ],
      verdict: ["Rejected", "fail"],
      flow: [
        ["stop", "Rejected", "It never places an order, on any account."],
        ["", "Variations may be tried", "The lab can test up to two variants of the idea. Each faces the same checks."],
        ["", "No retrying for a month", "The same rules can't be retested to sneak past the bar."],
      ],
      log: [
        ["—", "blocked", "Morning spike fade short was rejected in the backtest."],
        ["—", "blocked", "Rejected strategies never reach the order step, on any account."],
        ["—", "info", "Only promoted strategies can trade. This one never was."],
      ],
    },
  ];

  let ex = 0, step = 0, typer = null;
  const panes = $$(".pane"), steps = $$(".step");

  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const json = (o) => esc(JSON.stringify(o, null, 2))
    .replace(/"(\w+)":/g, '<span class="k">"$1"</span>:')
    .replace(/: "([^"]*)"/g, ': <span class="s">"$1"</span>')
    .replace(/"([^"]*)"(,?)$/gm, '<span class="s">"$1"</span>$2')
    .replace(/: (-?\d+\.?\d*)/g, ': <span class="n">$1</span>');

  function type(el, text) {
    clearInterval(typer);
    if (reduce) { el.textContent = text; return; }
    el.textContent = ""; let i = 0;
    typer = setInterval(() => { el.textContent = text.slice(0, ++i); if (i >= text.length) clearInterval(typer); }, 18);
  }

  function render() {
    const d = EX[ex];
    panes.forEach((p, i) => p.classList.toggle("on", i === step));
    steps.forEach((s, i) => { s.classList.toggle("on", i === step); s.classList.toggle("done", i < step); });
    $("#prev").disabled = step === 0;
    $("#next").textContent = step === 5 ? "Start over ↺" : "Next step →";

    if (step === 0) type($("#say"), d.say);
    if (step === 1) $("#rules").innerHTML = json(d.rules);
    if (step === 2) {
      const host = $("#bars"); host.innerHTML = "";
      const max = Math.max(...d.bars.map(Math.abs));
      const ups = d.bars.slice(0, 12).filter((v) => v > 0).length;
      $("#bt-sum").textContent = `${ups} of 12 stretches up`;
      d.bars.forEach((v, i) => {
        const b = document.createElement("div");
        b.className = `bar ${v >= 0 ? "up" : "dn"}${i >= 12 ? " held" : ""}`;
        const year = 18 + Math.floor(i / 2);
        b.innerHTML = `<i style="height:0"></i>${i % 2 === 0 ? `<span>'${year}</span>` : ""}`;
        host.appendChild(b);
        setTimeout(() => (b.firstChild.style.height = `${(Math.abs(v) / max) * 46}%`), reduce ? 0 : 40 * i);
      });
    }
    if (step === 3) {
      const ul = $("#checks"); ul.innerHTML = "";
      const tag = $("#verdict-tag"); tag.textContent = ""; tag.className = "";
      d.checks.forEach(([ok, t, sub, val], i) => {
        const li = document.createElement("li");
        li.className = ok ? "pass" : "fail";
        li.innerHTML = `<span class="mk">${ok ? "✓" : "✕"}</span><div>${t}<small>${sub}</small></div><span class="val">${val}</span>`;
        ul.appendChild(li);
        setTimeout(() => li.classList.add("show"), reduce ? 0 : 120 * i);
      });
      setTimeout(() => { tag.textContent = d.verdict[0]; tag.className = d.verdict[1]; }, reduce ? 0 : 120 * d.checks.length);
    }
    if (step === 5) {
      const el = $("#log"); el.innerHTML = "";
      const tag = $("#live-tag"); tag.textContent = ex === 0 ? "live" : "blocked"; tag.style.color = ex === 0 ? "" : "var(--orange)";
      d.log.forEach(([t, k, m], i) => setTimeout(() => {
        const cls = k === "blocked" ? "n" : k === "order" || k === "filled" || k === "exit" ? "s" : "k";
        el.innerHTML += `<span class="k">${t}</span>  <span class="${cls}">${k.padEnd(7)}</span> ${esc(m)}\n`;
      }, reduce ? 0 : 380 * i));
    }
    if (step === 4) {
      $("#flow").innerHTML = d.flow.map(([cls, t, p]) => `<div class="node ${cls}"><span class="dot"></span><div><b>${t}</b><p>${p}</p></div></div>`).join("");
    }
  }

  steps.forEach((s) => s.addEventListener("click", () => { step = +s.dataset.step; render(); }));
  $("#prev").addEventListener("click", () => { if (step > 0) { step--; render(); } });
  $("#next").addEventListener("click", () => { step = step === 5 ? 0 : step + 1; render(); });
  $$(".ex-pick").forEach((b) => b.addEventListener("click", () => {
    ex = +b.dataset.ex;
    $$(".ex-pick").forEach((x) => { x.classList.toggle("on", x === b); x.setAttribute("aria-selected", x === b); });
    render();
  }));

  // start typing when the section first comes into view
  const io = new IntersectionObserver((es) => { if (es[0].isIntersecting) { render(); io.disconnect(); } }, { threshold: 0.25 });
  io.observe($(".stepper"));
})();

/* ---------- market profile ---------- */
(() => {
  const canvas = $("#mp"); if (!canvas) return;
  const LETTERS = "ABCDEFGHIJKLM";
  const P = LETTERS.length, N_SESS = 3, ROW = 2.5, BASE = 21200;
  const DAYS = ["Tue", "Wed", "Thu"];
  const layers = { va: true, poc: true, vol: true, ib: true, npoc: true };
  let mode = "split", sessions = [], shown = P, anim = 0, hover = null, geo = null;
  const gauss = () => { let u = 0, v = 0; while (!u) u = Math.random(); while (!v) v = Math.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
  const fmt = (r) => (BASE + r * ROW).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  function genSession(start) {
    const trend = Math.random() < 0.3 ? (Math.random() < 0.5 ? -1 : 1) * (2.4 + Math.random() * 2) : 0;
    const home = start + gauss() * 6;
    let c = start;
    const periods = [];
    for (let i = 0; i < P; i++) {
      const range = i < 2 ? 10 + Math.random() * 12 : 4 + Math.random() * 8;
      c += trend + (home + trend * i - c) * 0.3 + gauss() * 4;
      const lo = Math.round(c - range / 2);
      const vol = (1 + 1.3 * Math.exp(-i / 2) + 0.9 * Math.exp(-(P - 1 - i) / 2)) * (0.8 + Math.random() * 0.4);
      periods.push({ lo, hi: lo + Math.max(1, Math.round(range)), vol });
    }
    const a = periods[0], z = periods[P - 1];
    return {
      periods,
      open: Math.round(a.lo + Math.random() * (a.hi - a.lo)),
      close: Math.round(z.lo + Math.random() * (z.hi - z.lo)),
    };
  }

  /** Letters, volume, point of control, value area and IB for a set of periods. */
  function build(periods, upto) {
    const rows = new Map();
    periods.forEach((pd, idx) => {
      const i = idx % P;
      if (i >= upto) return;
      const vol = pd.vol;
      const n = pd.hi - pd.lo + 1;
      for (let r = pd.lo; r <= pd.hi; r++) {
        const row = rows.get(r) ?? { tpo: [], vol: 0 };
        row.tpo.push(i); row.vol += vol / n; rows.set(r, row);
      }
    });
    if (!rows.size) return null;
    const keys = [...rows.keys()].sort((a, b) => a - b);
    const lo = keys[0], hi = keys[keys.length - 1], mid = (lo + hi) / 2;
    let poc = lo, vpoc = lo, total = 0;
    for (const r of keys) {
      const t = rows.get(r).tpo.length; total += t;
      const pt = rows.get(poc).tpo.length;
      if (t > pt || (t === pt && Math.abs(r - mid) < Math.abs(poc - mid))) poc = r;
      if (rows.get(r).vol > rows.get(vpoc).vol) vpoc = r;
    }
    let vaLo = poc, vaHi = poc, inVa = rows.get(poc).tpo.length;
    const cnt = (r) => rows.get(r)?.tpo.length ?? 0;
    while (inVa < total * 0.7 && (vaLo > lo || vaHi < hi)) {
      const up = vaHi < hi ? cnt(vaHi + 1) : -1, dn = vaLo > lo ? cnt(vaLo - 1) : -1;
      if (up >= dn) { vaHi++; inVa += up; } else { vaLo--; inVa += dn; }
    }
    const ibs = periods.filter((_, k) => k % P < Math.min(2, upto));
    const ib = ibs.length ? [Math.min(...ibs.map((x) => x.lo)), Math.max(...ibs.map((x) => x.hi))] : null;
    const maxVol = Math.max(...keys.map((r) => rows.get(r).vol));
    return { rows, lo, hi, poc, vpoc, vaLo, vaHi, ib, maxVol, total };
  }

  function regen() {
    sessions = [];
    let start = 80;
    for (let k = 0; k < N_SESS; k++) { const s = genSession(start); sessions.push(s); start = s.close + Math.round(gauss() * 4); }
  }

  function draw() {
    const { ctx, w, h } = fitCanvas(canvas);
    const L = 70, R = 14, TOP = 18, B = 30;
    const groups = mode === "split"
      ? sessions.map((s, k) => ({ label: DAYS[k], k, prof: build(s.periods, shown), s }))
      : [{ label: `${DAYS[0]}–${DAYS[N_SESS - 1]} composite`, k: -1, prof: build(sessions.flatMap((s) => s.periods), shown), s: null }];
    const all = sessions.flatMap((s) => s.periods);
    const lo = Math.min(...all.map((x) => x.lo)) - 2, hi = Math.max(...all.map((x) => x.hi)) + 2;
    const rowH = (h - TOP - B) / (hi - lo + 1);
    const y = (r) => TOP + (hi - r) * rowH;
    const colW = (w - L - R) / groups.length;
    const fs = Math.max(7, Math.min(12, rowH * 0.92));
    const full = mode === "split" ? null : build(all, P);
    const widest = full ? Math.max(...[...full.rows.values()].map((r) => r.tpo.length)) : P;
    const cw = mode === "split" ? Math.min(fs * 0.66, (colW - 30) / P) : Math.min(12, (colW * 0.56) / widest);
    geo = { L, R, TOP, B, lo, hi, rowH, colW, groups, y };

    // price grid
    ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textBaseline = "middle";
    const every = Math.max(1, Math.ceil(24 / rowH));
    for (let r = lo; r <= hi; r++) {
      if ((r - lo) % every) continue;
      ctx.fillStyle = "#686a66"; ctx.fillText(fmt(r), 6, y(r) + rowH / 2);
      ctx.fillStyle = "rgba(239,234,223,.035)"; ctx.fillRect(L, Math.round(y(r) + rowH / 2), w - L - R, 1);
    }

    groups.forEach((g, gi) => {
      const x0 = L + gi * colW, xl = x0 + 18;
      const pr = g.prof; if (!pr) return;
      if (gi) { ctx.fillStyle = "rgba(239,234,223,.08)"; ctx.fillRect(x0, TOP, 1, h - TOP - B); }
      ctx.fillStyle = "#686a66"; ctx.textBaseline = "alphabetic";
      ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.fillText(g.label, xl, h - 10); ctx.textBaseline = "middle";

      if (layers.va) {
        ctx.fillStyle = "rgba(239,234,223,.055)";
        ctx.fillRect(x0 + 1, y(pr.vaHi), colW - 2, (pr.vaHi - pr.vaLo + 1) * rowH);
        ctx.fillStyle = "rgba(239,234,223,.22)";
        ctx.fillRect(x0 + 1, y(pr.vaHi), colW - 2, 1); ctx.fillRect(x0 + 1, y(pr.vaLo - 1), colW - 2, 1);
      }
      if (layers.vol) {
        for (const [r, row] of pr.rows) {
          const bw = (row.vol / pr.maxVol) * colW * 0.34;
          ctx.fillStyle = r === pr.vpoc ? "rgba(255,106,61,.55)" : "rgba(255,106,61,.16)";
          ctx.fillRect(x0 + colW - 4 - bw, y(r) + 1, bw, Math.max(1, rowH - 2));
        }
      }
      if (layers.ib && pr.ib && mode === "split") {
        ctx.fillStyle = LIME;
        ctx.fillRect(x0 + 7, y(pr.ib[1]), 3, (pr.ib[1] - pr.ib[0] + 1) * rowH);
      }
      if (layers.poc) {
        ctx.fillStyle = "rgba(212,255,58,.14)";
        ctx.fillRect(x0 + 1, y(pr.poc), colW - 2, rowH);
      }

      ctx.font = `600 ${fs}px ui-monospace, SFMono-Regular, Menlo, monospace`;
      for (const [r, row] of pr.rows) {
        const inVa = r >= pr.vaLo && r <= pr.vaHi;
        const single = row.tpo.length === 1 && r > pr.lo && r < pr.hi;
        const cy = y(r) + rowH / 2;
        row.tpo.forEach((i, j) => {
          const cx = xl + j * cw;
          if (mode === "composite") {
            ctx.fillStyle = r === pr.poc && layers.poc ? LIME : inVa && layers.va ? "rgba(239,234,223,.72)" : "rgba(239,234,223,.3)";
            ctx.fillRect(cx, y(r) + 1.5, Math.max(1, cw - 1.5), Math.max(1, rowH - 3));
            return;
          }
          ctx.fillStyle = r === pr.poc && layers.poc ? LIME : single ? ORANGE : inVa && layers.va ? "#efeadf" : "#7d7f7a";
          ctx.fillText(LETTERS[i], cx, cy + 0.5);
        });
      }
      if (g.s && shown === P) {
        ctx.fillStyle = "#efeadf";
        ctx.fillRect(xl - 9, y(g.s.open) + rowH / 2 - 1, 5, 2);
        ctx.fillRect(xl - 9, y(g.s.close) + rowH / 2 - 1, 5, 2);
        ctx.fillRect(xl - 7, y(g.s.close) + rowH / 2 - 3, 1, 6);
      }
      // naked POCs: no later session traded through them
      if (layers.npoc && g.s && shown === P) {
        const later = sessions.slice(g.k + 1);
        if (later.length && !later.some((s) => s.periods.some((p) => p.lo <= pr.poc && p.hi >= pr.poc))) {
          const yy = y(pr.poc) + rowH / 2;
          ctx.setLineDash([4, 4]); ctx.strokeStyle = LIME; ctx.lineWidth = 1;
          ctx.beginPath(); ctx.moveTo(x0 + colW, yy); ctx.lineTo(w - R, yy); ctx.stroke(); ctx.setLineDash([]);
          ctx.fillStyle = LIME; ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
          ctx.textAlign = "right"; ctx.fillText(`naked POC ${fmt(pr.poc)}`, w - R - 2, yy - 8); ctx.textAlign = "left";
        }
      }
    });

    // crosshair
    if (hover) {
      const yy = y(hover.r) + rowH / 2;
      ctx.fillStyle = "rgba(239,234,223,.35)"; ctx.fillRect(L, Math.round(yy), w - L - R, 1);
      ctx.fillStyle = "#efeadf"; ctx.fillRect(0, yy - 9, L - 6, 18);
      ctx.fillStyle = "#0b0c0e"; ctx.font = "600 11px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.textBaseline = "middle"; ctx.fillText(fmt(hover.r), 6, yy);
    }
  }

  function readout() {
    const out = $("#mp-read");
    if (!hover || !geo) { out.textContent = "point at a row"; return; }
    const g = geo.groups[hover.g]; const pr = g?.prof;
    const row = pr?.rows.get(hover.r);
    if (!row) { out.textContent = `${fmt(hover.r)} · not traded${g ? ` ${g.label}` : ""}`; return; }
    const tags = [];
    if (hover.r === pr.poc) tags.push("POC");
    if (hover.r === pr.vpoc) tags.push("VPOC");
    if (hover.r >= pr.vaLo && hover.r <= pr.vaHi) tags.push("in value");
    if (row.tpo.length === 1 && hover.r > pr.lo && hover.r < pr.hi) tags.push("single print");
    const letters = mode === "split" ? ` ${row.tpo.map((i) => LETTERS[i]).join("")}` : "";
    out.textContent = `${fmt(hover.r)} · ${row.tpo.length} TPO${row.tpo.length > 1 ? "s" : ""}${letters}${tags.length ? " · " + tags.join(", ") : ""}`;
  }

  function play() {
    cancelAnimationFrame(anim);
    if (reduce) { shown = P; draw(); return; }
    const t0 = performance.now();
    const tick = (now) => {
      shown = Math.min(P, 1 + Math.floor((now - t0) / 120));
      draw();
      if (shown < P) anim = requestAnimationFrame(tick);
    };
    anim = requestAnimationFrame(tick);
  }

  canvas.addEventListener("pointermove", (e) => {
    if (!geo) return;
    const b = canvas.getBoundingClientRect();
    const px = e.clientX - b.left, py = e.clientY - b.top;
    const r = geo.hi - Math.floor((py - geo.TOP) / geo.rowH);
    const g = Math.max(0, Math.min(geo.groups.length - 1, Math.floor((px - geo.L) / geo.colW)));
    hover = r >= geo.lo && r <= geo.hi ? { r, g } : null;
    draw(); readout();
  });
  canvas.addEventListener("pointerleave", () => { hover = null; draw(); readout(); });
  $$(".tog").forEach((b) => b.addEventListener("click", () => {
    layers[b.dataset.layer] = !layers[b.dataset.layer];
    b.classList.toggle("on", layers[b.dataset.layer]);
    b.setAttribute("aria-pressed", layers[b.dataset.layer]);
    draw();
  }));
  $$(".mp-pick").forEach((b) => b.addEventListener("click", () => {
    mode = b.dataset.mode;
    $$(".mp-pick").forEach((x) => x.classList.toggle("on", x === b));
    hover = null; readout(); play();
  }));
  $("#mp-new").addEventListener("click", () => { regen(); hover = null; readout(); play(); });
  addEventListener("resize", () => sessions.length && draw());

  regen();
  const io = new IntersectionObserver((es) => { if (es[0].isIntersecting) { play(); io.disconnect(); } }, { threshold: 0.2 });
  io.observe(canvas);
})();

/* ---------- luck machine ---------- */
(() => {
  const canvas = $("#luck"); if (!canvas) return;
  const T = 100;
  let ctx, w, h, paths = [], anim = 0;
  const slider = $("#tries"), out = $("#tries-out");
  const luckBar = (n) => (n < 2 ? 0 : Math.sqrt(T) * Math.sqrt(2 * Math.log(n)));

  function gen(n) {
    paths = [];
    for (let i = 0; i < n; i++) {
      const p = [0]; let s = 0;
      for (let t = 0; t < T; t++) { s += Math.random() < 0.5 ? 1 : -1; p.push(s); }
      paths.push(p);
    }
  }
  function draw(progress) {
    ({ ctx, w, h } = fitCanvas(canvas));
    const L = 44, R = 16, TOP = 20, B = 28;
    const range = 40;
    const x = (t) => L + (t / T) * (w - L - R);
    const y = (v) => TOP + (1 - (v + range) / (2 * range)) * (h - TOP - B);
    ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillStyle = "#686a66"; ctx.strokeStyle = "rgba(239,234,223,.07)";
    for (let v = -40; v <= 40; v += 20) {
      ctx.beginPath(); ctx.moveTo(L, y(v) + .5); ctx.lineTo(w - R, y(v) + .5); ctx.stroke();
      ctx.fillText(`${v > 0 ? "+" : ""}${v}R`, 4, y(v) + 4);
    }
    ctx.fillText("trade 1", L, h - 8); ctx.fillText("trade 100", w - R - 62, h - 8);

    const upto = Math.max(1, Math.floor(progress * T));
    let best = null, bestEnd = -Infinity;
    paths.forEach((p) => { if (p[T] > bestEnd) { bestEnd = p[T]; best = p; } });
    const alpha = Math.max(0.06, Math.min(0.5, 6 / paths.length));
    ctx.lineWidth = 1;
    paths.forEach((p) => {
      if (p === best) return;
      ctx.strokeStyle = `rgba(239,234,223,${alpha})`;
      ctx.beginPath(); for (let t = 0; t <= upto; t++) (t ? ctx.lineTo : ctx.moveTo).call(ctx, x(t), y(p[t])); ctx.stroke();
    });
    const bar = luckBar(paths.length);
    ctx.setLineDash([6, 6]); ctx.strokeStyle = ORANGE; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(L, y(bar)); ctx.lineTo(w - R, y(bar)); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = ORANGE; ctx.fillText("luck bar", w - R - 56, y(bar) - 8);
    if (best) {
      ctx.strokeStyle = LIME; ctx.lineWidth = 2.2;
      ctx.beginPath(); for (let t = 0; t <= upto; t++) (t ? ctx.lineTo : ctx.moveTo).call(ctx, x(t), y(best[t])); ctx.stroke();
      const ex = x(upto), ey = y(best[upto]);
      ctx.fillStyle = LIME; ctx.beginPath(); ctx.arc(ex, ey, 4, 0, Math.PI * 2); ctx.fill();
    }
    if (progress >= 1) {
      $("#best").textContent = `${bestEnd > 0 ? "+" : ""}${bestEnd}R`;
      $("#bar").textContent = `+${bar.toFixed(0)}R`;
    }
  }
  function run() {
    cancelAnimationFrame(anim);
    gen(+slider.value);
    $("#best").textContent = "…"; $("#bar").textContent = "…";
    if (reduce) { draw(1); return; }
    const t0 = performance.now();
    const tick = (now) => { const p = Math.min(1, (now - t0) / 1400); draw(p); if (p < 1) anim = requestAnimationFrame(tick); };
    anim = requestAnimationFrame(tick);
  }
  slider.addEventListener("input", () => (out.textContent = slider.value));
  slider.addEventListener("change", run);
  $("#run").addEventListener("click", run);
  addEventListener("resize", () => paths.length && draw(1));
  const io = new IntersectionObserver((es) => { if (es[0].isIntersecting) { run(); io.disconnect(); } }, { threshold: 0.2 });
  io.observe(canvas);
})();

/* ---------- terminal typing ---------- */
(() => {
  const el = $("#term-out"); if (!el) return;
  const lines = [
    ["c", "# install Bun"], ["p", "curl -fsSL https://bun.sh/install | bash"], ["", ""],
    ["c", "# get Tick Vision"], ["p", "git clone https://github.com/drewbietron/tickvision && cd tickvision"],
    ["p", "bun install"], ["", ""],
    ["c", "# made-up prices, no keys, no cost"], ["p", "bun run demo"],
    ["o", "✓ dashboard at http://127.0.0.1:4317"],
  ];
  const html = (n, partial) => lines.slice(0, n).map(([k, t], i) => {
    const txt = i === n - 1 && partial != null ? t.slice(0, partial) : t;
    return k === "p" ? `<span class="p">$</span> ${txt}` : k ? `<span class="${k}">${txt}</span>` : "";
  }).join("\n");
  const go = () => {
    if (reduce) { el.innerHTML = html(lines.length); return; }
    let li = 0, ci = 0;
    const tick = () => {
      if (li >= lines.length) { el.innerHTML = html(lines.length) + ' <span class="cur"></span>'; return; }
      const [k, t] = lines[li];
      if (k !== "p" || ci >= t.length) { li++; ci = 0; el.innerHTML = html(li); setTimeout(tick, k === "p" ? 260 : 90); return; }
      ci++; el.innerHTML = html(li + 1, ci) + '<span class="cur"></span>';
      setTimeout(tick, 22);
    };
    tick();
  };
  const io = new IntersectionObserver((es) => { if (es[0].isIntersecting) { go(); io.disconnect(); } }, { threshold: 0.4 });
  io.observe(el);
})();

/* ---------- reveal ---------- */
(() => {
  const els = $$(".block > h2, .manifest .item, .install-steps li, .stepper, .mp-chart, .mp-list div, .luck-chart, .rules li, .ledger .row, .faq details");
  if (reduce || !("IntersectionObserver" in window)) return;
  els.forEach((e) => e.classList.add("reveal"));
  const io = new IntersectionObserver((es) => es.forEach((e) => {
    if (!e.isIntersecting) return;
    const sibs = [...e.target.parentElement.children];
    e.target.style.transitionDelay = `${Math.min(sibs.indexOf(e.target), 6) * 60}ms`;
    e.target.classList.add("in"); io.unobserve(e.target);
  }), { threshold: 0.12 });
  els.forEach((e) => io.observe(e));
})();

/* ---------- install with an assistant ---------- */
(() => {
  const tabs = $$(".ai-tab"); if (!tabs.length) return;
  tabs.forEach((t) => t.addEventListener("click", () => {
    tabs.forEach((x) => { x.classList.toggle("on", x === t); x.setAttribute("aria-selected", x === t); });
    $$(".ai-pane").forEach((p) => p.classList.toggle("on", p.dataset.aiPane === t.dataset.ai));
  }));
  $$(".copy-ai").forEach((btn) => btn.addEventListener("click", async () => {
    const label = btn.textContent;
    try { await navigator.clipboard.writeText(btn.dataset.copy); btn.textContent = "Copied. Paste it in Terminal"; }
    catch { btn.textContent = "Select the text and copy it"; }
    setTimeout(() => (btn.textContent = label), 2400);
  }));
})();

/* ---------- console tour ---------- */
(() => {
  const img = $("#tour-img"); if (!img) return;
  const V = [
    ["profile", "Profile", "Market profile for any market and session: value area, points of control, volume, initial balance and naked levels, with every number in the readout."],
    ["edge", "Edge", "How close anything is to an edge, in one paragraph written from the lab's own tests. Your plain-words ideas go in here."],
    ["price", "Price", "Candles with the levels strategies read, and every decision and trade marked where it happened."],
    ["trades", "Trades", "Every simulated and real fill, with the strategy, the reason and the result."],
    ["strategies", "Strategies", "Each strategy's record on unseen data, forward tests and its stage: testing, shadow, or promoted to trade."],
    ["lab", "Lab", "The search itself: what was tried, what passed, and how high the bar for luck has risen."],
  ];
  const tabs = $(".tour-tabs"), cap = $("#tour-cap");
  tabs.innerHTML = V.map(([k, l], i) => `<button role="tab" data-i="${i}"><b>${i + 1}</b>${l}</button>`).join("");
  let cur = -1;
  const show = (i) => {
    if (i === cur) return; cur = i;
    const [k, l, c] = V[i];
    img.classList.add("swap");
    setTimeout(() => { img.src = `/shots/${k}.jpg?v=8`; img.alt = `Tick Vision console, ${l} view, on demo data`; img.classList.remove("swap"); }, reduce ? 0 : 160);
    cap.textContent = c;
    $$(".tour-tabs button").forEach((b, j) => { b.classList.toggle("on", j === i); b.setAttribute("aria-selected", j === i); });
  };
  tabs.addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) show(+b.dataset.i); });
  let inView = false, started = false;
  new IntersectionObserver((es) => {
    inView = es[0].isIntersecting;
    if (es[0].isIntersecting && !started) {
      started = true; show(0);
      V.forEach(([k]) => { const pre = new Image(); pre.src = `/shots/${k}.jpg?v=8`; });
    }
  }, { threshold: 0.05, rootMargin: "600px 0px" }).observe(img);
  addEventListener("keydown", (e) => {
    if (!inView || e.metaKey || e.ctrlKey || e.altKey || /input|textarea/i.test(e.target.tagName)) return;
    const n = +e.key; if (n >= 1 && n <= V.length) show(n - 1);
  });
  img.addEventListener("click", () => img.src && window.open(img.src, "_blank", "noopener"));
})();

/* ---------- copy ---------- */
$$(".copy").forEach((btn) => btn.addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(btn.dataset.copy); btn.textContent = "Copied"; }
  catch { btn.textContent = "Select and copy"; }
  setTimeout(() => (btn.textContent = "Copy"), 1800);
}));
