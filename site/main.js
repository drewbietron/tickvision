// Tick Vision site: hero tape animation, scroll reveals, copy button.
// No analytics, no cookies, no network calls.

const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/* ---------- hero: an illustrative tick tape (random walk, not market data) ---------- */
(function tape() {
  const canvas = document.getElementById("tape");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  let w = 0, h = 0, dpr = 1;
  const candleW = 14;
  let candles = [];
  let price = 0;
  let offset = 0;

  function nextCandle(prevClose) {
    const open = prevClose;
    const drift = (Math.random() - 0.5) * 22;
    const close = open + drift;
    const high = Math.max(open, close) + Math.random() * 10;
    const low = Math.min(open, close) - Math.random() * 10;
    return { open, close, high, low };
  }

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = canvas.clientWidth; h = canvas.clientHeight;
    canvas.width = w * dpr; canvas.height = h * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const need = Math.ceil(w / candleW) + 4;
    if (!candles.length) {
      price = 0;
      for (let i = 0; i < need; i++) { const c = nextCandle(price); candles.push(c); price = c.close; }
    }
    while (candles.length < need) { const c = nextCandle(price); candles.push(c); price = c.close; }
  }

  function draw() {
    ctx.clearRect(0, 0, w, h);

    // grid
    ctx.strokeStyle = "rgba(28,36,48,0.55)";
    ctx.lineWidth = 1;
    const gs = 56;
    for (let x = -(offset % gs); x < w; x += gs) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
    for (let y = 0; y < h; y += gs) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }

    // scale to visible range
    let lo = Infinity, hi = -Infinity;
    for (const c of candles) { lo = Math.min(lo, c.low); hi = Math.max(hi, c.high); }
    const pad = (hi - lo) * 0.25 + 1;
    lo -= pad; hi += pad;
    const y = (v) => h * 0.12 + (1 - (v - lo) / (hi - lo)) * h * 0.76;

    // candles
    candles.forEach((c, i) => {
      const x = i * candleW - offset;
      const up = c.close >= c.open;
      const fade = Math.min(1, x / (w * 0.35));
      const a = 0.12 + 0.38 * Math.max(0, fade);
      ctx.strokeStyle = up ? `rgba(53,240,161,${a})` : `rgba(255,95,109,${a})`;
      ctx.fillStyle = ctx.strokeStyle;
      ctx.beginPath(); ctx.moveTo(x + candleW / 2, y(c.high)); ctx.lineTo(x + candleW / 2, y(c.low)); ctx.stroke();
      const top = y(Math.max(c.open, c.close)), bot = y(Math.min(c.open, c.close));
      ctx.fillRect(x + 3, top, candleW - 6, Math.max(1.5, bot - top));
    });

    // close-price line with glow
    ctx.beginPath();
    candles.forEach((c, i) => {
      const x = i * candleW - offset + candleW / 2;
      i ? ctx.lineTo(x, y(c.close)) : ctx.moveTo(x, y(c.close));
    });
    ctx.strokeStyle = "rgba(52,211,255,0.55)";
    ctx.lineWidth = 1.6;
    ctx.shadowColor = "rgba(52,211,255,0.8)";
    ctx.shadowBlur = 12;
    ctx.stroke();
    ctx.shadowBlur = 0;

    // scanning "vision" line
    const scanX = w * 0.78;
    const g = ctx.createLinearGradient(scanX - 120, 0, scanX, 0);
    g.addColorStop(0, "rgba(53,240,161,0)");
    g.addColorStop(1, "rgba(53,240,161,0.10)");
    ctx.fillStyle = g;
    ctx.fillRect(scanX - 120, 0, 120, h);
    ctx.strokeStyle = "rgba(53,240,161,0.5)";
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(scanX, 0); ctx.lineTo(scanX, h); ctx.stroke();
  }

  function step() {
    offset += 0.45;
    if (offset >= candleW) {
      offset -= candleW;
      candles.shift();
      const c = nextCandle(price); candles.push(c); price = c.close;
    }
    draw();
    requestAnimationFrame(step);
  }

  resize();
  window.addEventListener("resize", resize);
  if (reduce) draw(); else requestAnimationFrame(step);
})();

/* ---------- reveal on scroll ---------- */
(function reveal() {
  const els = document.querySelectorAll(".reveal");
  if (reduce || !("IntersectionObserver" in window)) { els.forEach((e) => e.classList.add("in")); return; }
  const io = new IntersectionObserver((entries) => {
    entries.forEach((e) => {
      if (!e.isIntersecting) return;
      const sibs = [...e.target.parentElement.children].filter((n) => n.classList.contains("reveal"));
      const i = Math.max(0, sibs.indexOf(e.target));
      e.target.style.transitionDelay = `${Math.min(i, 6) * 70}ms`;
      e.target.classList.add("in");
      io.unobserve(e.target);
    });
  }, { threshold: 0.15, rootMargin: "0px 0px -40px 0px" });
  els.forEach((e) => io.observe(e));
})();

/* ---------- copy button ---------- */
document.querySelectorAll(".copy").forEach((btn) => {
  btn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(btn.dataset.copy);
      btn.textContent = "Copied";
    } catch {
      btn.textContent = "Select and copy";
    }
    setTimeout(() => (btn.textContent = "Copy"), 1800);
  });
});
