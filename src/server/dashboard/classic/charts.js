/*
 * Chart helpers, drawn as plain SVG.
 *
 * Every string that reaches the page goes through textContent. Headlines,
 * strategy names and model output are untrusted data and are never parsed
 * as HTML.
 */

const SVG_NS = "http://www.w3.org/2000/svg";

export function svg(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "text") node.textContent = String(v);
    else node.setAttribute(k, String(v));
  }
  for (const c of children) if (c) node.appendChild(c);
  return node;
}

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = String(v);
    else if (k === "style") Object.assign(node.style, v);
    else if (k.startsWith("on") && typeof v === "function") {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat()) {
    if (c === undefined || c === null || c === false) continue;
    node.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
  }
  return node;
}

// ------------------------------------------------------------------ tooltip

const tip = () => document.getElementById("tooltip");

export function showTooltip(clientX, clientY, { title, rows }) {
  const t = tip();
  if (!t) return;
  t.replaceChildren();
  if (title) t.appendChild(el("div", { class: "tt-title", text: title }));
  for (const r of rows) {
    const key = r.color
      ? el("span", {
          class: r.kind === "box" ? "key-box" : "key-line",
          style: { background: r.color },
        })
      : null;
    t.appendChild(
      el(
        "div",
        { class: "tt-row" },
        // The reader has the series and wants the number, so the value leads.
        el("span", { class: "tt-value", text: r.value }),
        el("span", { class: "tt-name" }, key, r.name)
      )
    );
  }
  t.hidden = false;
  const pad = 14;
  const box = t.getBoundingClientRect();
  let x = clientX + pad;
  let y = clientY + pad;
  if (x + box.width > window.innerWidth - 8) x = clientX - box.width - pad;
  if (y + box.height > window.innerHeight - 8) y = clientY - box.height - pad;
  t.style.left = `${Math.max(8, x)}px`;
  t.style.top = `${Math.max(8, y)}px`;
}

export function hideTooltip() {
  const t = tip();
  if (t) t.hidden = true;
}

// ------------------------------------------------------------------ scales

/** Round tick values covering [min, max]. */
export function niceTicks(min, max, count = 5) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1];
  if (min === max) {
    const pad = Math.abs(min) * 0.05 || 1;
    min -= pad;
    max += pad;
  }
  const span = max - min;
  const raw = span / Math.max(count, 1);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm >= 5 ? 10 : norm >= 2.5 ? 5 : norm >= 1.5 ? 2 : 1) * mag;
  const start = Math.floor(min / step) * step;
  const ticks = [];
  for (let v = start; v <= max + step * 0.5; v += step) {
    ticks.push(Number(v.toFixed(10)));
  }
  return ticks;
}

const linear = (d0, d1, r0, r1) => (v) =>
  d1 === d0 ? (r0 + r1) / 2 : r0 + ((v - d0) / (d1 - d0)) * (r1 - r0);

function widthOf(container, fallback = 640) {
  const w = container.clientWidth;
  return w > 0 ? w : fallback;
}

function emptyState(container, message) {
  container.replaceChildren(el("div", { class: "empty", text: message }));
}

/** A bar with a rounded data-end and a square end at the baseline. */
function barPath(x, y, w, h, r, end) {
  const rr = Math.max(0, Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2));
  if (end === "right") {
    return `M${x},${y} H${x + w - rr} Q${x + w},${y} ${x + w},${y + rr} V${y + h - rr} Q${x + w},${y + h} ${x + w - rr},${y + h} H${x} Z`;
  }
  if (end === "top") {
    return `M${x},${y + h} V${y + rr} Q${x},${y} ${x + rr},${y} H${x + w - rr} Q${x + w},${y} ${x + w},${y + rr} V${y + h} Z`;
  }
  // bottom
  return `M${x},${y} H${x + w} V${y + h - rr} Q${x + w},${y + h} ${x + w - rr},${y + h} H${x + rr} Q${x},${y + h} ${x},${y + h - rr} Z`;
}

// ------------------------------------------------------------------ line chart

/**
 * Line chart with a crosshair that reads every series at once.
 *
 * series: [{ name, color, points: [{ x, y }], area }]
 * The first series drives the x positions the crosshair snaps to.
 */
export function lineChart(container, { series, formatX, formatY, height = 260, emptyText }) {
  const drawable = series.filter((s) => s.points.length > 0);
  if (drawable.length === 0 || drawable[0].points.length < 2) {
    emptyState(container, emptyText ?? "Not enough data yet.");
    return;
  }

  const width = widthOf(container);
  const m = { top: 14, right: 96, bottom: 26, left: 62 };
  const iw = Math.max(width - m.left - m.right, 80);
  const ih = height - m.top - m.bottom;

  const xs = drawable.flatMap((s) => s.points.map((p) => p.x));
  const ys = drawable.flatMap((s) => s.points.map((p) => p.y));
  const x0 = Math.min(...xs);
  const x1 = Math.max(...xs);
  const ticks = niceTicks(Math.min(...ys), Math.max(...ys), 5);
  const y0 = ticks[0];
  const y1 = ticks[ticks.length - 1];
  const sx = linear(x0, x1, m.left, m.left + iw);
  const sy = linear(y0, y1, m.top + ih, m.top);

  const root = svg("svg", {
    viewBox: `0 0 ${width} ${height}`,
    role: "img",
    "aria-label": drawable.map((s) => s.name).join(" and "),
  });

  const grid = svg("g", { class: "grid" });
  for (const t of ticks) {
    grid.appendChild(svg("line", { x1: m.left, x2: m.left + iw, y1: sy(t), y2: sy(t) }));
    grid.appendChild(
      svg("text", { x: m.left - 8, y: sy(t) + 4, "text-anchor": "end", text: formatY(t) })
    );
  }
  root.appendChild(grid);
  root.appendChild(
    svg("line", { class: "baseline", x1: m.left, x2: m.left + iw, y1: m.top + ih, y2: m.top + ih })
  );

  const xTickCount = Math.max(2, Math.min(6, Math.floor(iw / 120)));
  for (let i = 0; i <= xTickCount; i++) {
    const v = x0 + ((x1 - x0) * i) / xTickCount;
    root.appendChild(
      svg("text", {
        x: sx(v),
        y: height - 8,
        "text-anchor": i === 0 ? "start" : i === xTickCount ? "end" : "middle",
        text: formatX(v),
      })
    );
  }

  for (const s of drawable) {
    const d = s.points
      .map((p, i) => `${i ? "L" : "M"}${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`)
      .join(" ");
    if (s.area) {
      const last = s.points[s.points.length - 1];
      const first = s.points[0];
      root.appendChild(
        svg("path", {
          d: `${d} L${sx(last.x)},${m.top + ih} L${sx(first.x)},${m.top + ih} Z`,
          fill: s.color,
          "fill-opacity": 0.1,
        })
      );
    }
    root.appendChild(
      svg("path", {
        d,
        fill: "none",
        stroke: s.color,
        "stroke-width": 2,
        "stroke-linejoin": "round",
        "stroke-linecap": "round",
      })
    );
  }

  // Direct labels at the line ends, kept from overlapping each other.
  const ends = drawable
    .map((s) => {
      const p = s.points[s.points.length - 1];
      return { s, x: sx(p.x), y: sy(p.y), labelY: sy(p.y) };
    })
    .sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) {
    if (ends[i].labelY - ends[i - 1].labelY < 15) ends[i].labelY = ends[i - 1].labelY + 15;
  }
  for (const e of ends) {
    root.appendChild(
      svg("circle", {
        cx: e.x,
        cy: e.y,
        r: 4,
        fill: e.s.color,
        stroke: "var(--surface-1)",
        "stroke-width": 2,
      })
    );
    if (Math.abs(e.labelY - e.y) > 1) {
      root.appendChild(
        svg("line", { class: "baseline", x1: e.x + 6, y1: e.y, x2: e.x + 10, y2: e.labelY })
      );
    }
    root.appendChild(
      svg("text", { class: "direct", x: e.x + 12, y: e.labelY + 4, text: e.s.name })
    );
  }

  // Crosshair layer
  const base = drawable[0].points;
  const cross = svg("line", {
    class: "crosshair",
    y1: m.top,
    y2: m.top + ih,
    visibility: "hidden",
  });
  const dots = drawable.map((s) =>
    svg("circle", {
      r: 4,
      fill: s.color,
      stroke: "var(--surface-1)",
      "stroke-width": 2,
      visibility: "hidden",
    })
  );
  root.appendChild(cross);
  dots.forEach((d) => root.appendChild(d));

  const valueAt = (points, x) => {
    // Series may be sampled differently; take the latest point at or before x.
    let found = points[0];
    for (const p of points) {
      if (p.x <= x) found = p;
      else break;
    }
    return found;
  };

  let index = base.length - 1;
  const show = (i, clientX, clientY) => {
    index = Math.max(0, Math.min(base.length - 1, i));
    const p = base[index];
    const px = sx(p.x);
    cross.setAttribute("x1", px);
    cross.setAttribute("x2", px);
    cross.setAttribute("visibility", "visible");
    const rows = drawable.map((s, k) => {
      const v = valueAt(s.points, p.x);
      dots[k].setAttribute("cx", px);
      dots[k].setAttribute("cy", sy(v.y));
      dots[k].setAttribute("visibility", "visible");
      return { name: s.name, value: formatY(v.y), color: s.color, kind: "line" };
    });
    showTooltip(clientX, clientY, { title: formatX(p.x, true), rows });
  };
  const hide = () => {
    cross.setAttribute("visibility", "hidden");
    dots.forEach((d) => d.setAttribute("visibility", "hidden"));
    hideTooltip();
  };

  const hit = svg("rect", {
    class: "hit",
    x: m.left,
    y: m.top,
    width: iw,
    height: ih,
    tabindex: 0,
    "aria-label": "Use the left and right arrow keys to read values",
  });
  hit.addEventListener("pointermove", (e) => {
    const box = root.getBoundingClientRect();
    const vx = ((e.clientX - box.left) / box.width) * width;
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < base.length; i++) {
      const d = Math.abs(sx(base[i].x) - vx);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    show(best, e.clientX, e.clientY);
  });
  hit.addEventListener("pointerleave", hide);
  hit.addEventListener("blur", hide);
  hit.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const box = root.getBoundingClientRect();
    const next = index + (e.key === "ArrowRight" ? 1 : -1);
    const clamped = Math.max(0, Math.min(base.length - 1, next));
    const cx = box.left + (sx(base[clamped].x) / width) * box.width;
    show(clamped, cx, box.top + box.height / 3);
  });
  root.appendChild(hit);

  const legend =
    drawable.length >= 2
      ? el(
          "div",
          { class: "legend" },
          drawable.map((s) =>
            el(
              "span",
              { class: "legend-item" },
              el("span", { class: "key-line", style: { background: s.color } }),
              s.name
            )
          )
        )
      : null;

  container.replaceChildren(...[legend, root].filter(Boolean));
}

// ------------------------------------------------------------------ horizontal bars

/**
 * Horizontal bars for ordered stages. items: [{ label, value, color, note }]
 */
export function stageBars(container, { items, formatValue, emptyText }) {
  if (items.length === 0 || items.every((i) => i.value === 0)) {
    emptyState(container, emptyText ?? "Nothing yet.");
    return;
  }
  const width = widthOf(container);
  const labelW = Math.min(190, Math.max(130, width * 0.3));
  const valueW = 110;
  const row = 38;
  const thick = 18;
  const m = { top: 6, left: labelW, right: valueW };
  const iw = Math.max(width - m.left - m.right, 60);
  const height = m.top * 2 + items.length * row;
  const max = Math.max(...items.map((i) => i.value), 1);
  const sx = linear(0, max, 0, iw);

  const root = svg("svg", { viewBox: `0 0 ${width} ${height}`, role: "img", "aria-label": "Stages" });
  root.appendChild(
    svg("line", { class: "baseline", x1: m.left, x2: m.left, y1: m.top, y2: height - m.top })
  );

  items.forEach((item, i) => {
    const y = m.top + i * row + (row - thick) / 2;
    const w = Math.max(sx(item.value), item.value > 0 ? 3 : 0);
    root.appendChild(
      svg("text", {
        class: "direct",
        x: m.left - 10,
        y: y + thick / 2 + 4,
        "text-anchor": "end",
        text: item.label,
      })
    );
    if (w > 0) {
      root.appendChild(svg("path", { d: barPath(m.left, y, w, thick, 4, "right"), fill: item.color }));
    }
    root.appendChild(
      svg("text", {
        class: "value",
        x: m.left + w + 8,
        y: y + thick / 2 + 4,
        text: formatValue(item.value) + (item.note ? `  ${item.note}` : ""),
      })
    );

    // The whole row responds, not just the painted bar.
    const hit = svg("rect", {
      class: "hit mark",
      x: 0,
      y: m.top + i * row,
      width,
      height: row,
      tabindex: 0,
      "aria-label": `${item.label}: ${formatValue(item.value)}`,
    });
    const open = (cx, cy) =>
      showTooltip(cx, cy, {
        title: item.label,
        rows: [
          { name: "opportunities", value: formatValue(item.value), color: item.color, kind: "box" },
          ...(item.detail ? [{ name: item.detail.name, value: item.detail.value }] : []),
        ],
      });
    hit.addEventListener("pointermove", (e) => open(e.clientX, e.clientY));
    hit.addEventListener("pointerleave", hideTooltip);
    hit.addEventListener("focus", () => {
      const b = hit.getBoundingClientRect();
      open(b.left + b.width / 2, b.top);
    });
    hit.addEventListener("blur", hideTooltip);
    root.appendChild(hit);
  });

  container.replaceChildren(root);
}

// ------------------------------------------------------------------ columns

/**
 * Columns growing from a zero baseline. With `diverging`, values above and
 * below the baseline take the two pole colors.
 * items: [{ label, value, title }]
 */
export function columnChart(
  container,
  { items, formatValue, height = 240, diverging = false, color = "var(--series-1)", seriesName, emptyText }
) {
  if (items.length === 0) {
    emptyState(container, emptyText ?? "Nothing yet.");
    return;
  }
  const width = widthOf(container);
  const m = { top: 22, right: 16, bottom: 28, left: 62 };
  const iw = Math.max(width - m.left - m.right, 80);
  const ih = height - m.top - m.bottom;

  const values = items.map((i) => i.value);
  const ticks = niceTicks(Math.min(0, ...values), Math.max(0, ...values), 4);
  const y0 = ticks[0];
  const y1 = ticks[ticks.length - 1];
  const sy = linear(y0, y1, m.top + ih, m.top);
  const slot = iw / items.length;
  // Thin marks: the leftover width in each slot is air, which also separates neighbors.
  const bw = Math.max(2, Math.min(24, slot - 2));

  const root = svg("svg", {
    viewBox: `0 0 ${width} ${height}`,
    role: "img",
    "aria-label": seriesName ?? "Values by day",
  });
  const grid = svg("g", { class: "grid" });
  for (const t of ticks) {
    grid.appendChild(svg("line", { x1: m.left, x2: m.left + iw, y1: sy(t), y2: sy(t) }));
    grid.appendChild(
      svg("text", { x: m.left - 8, y: sy(t) + 4, "text-anchor": "end", text: formatValue(t) })
    );
  }
  root.appendChild(grid);

  // Label only the extremes and the latest; the axis and tooltip carry the rest.
  const iMax = values.indexOf(Math.max(...values));
  const iMin = values.indexOf(Math.min(...values));
  const labeled = new Set([items.length - 1, iMax, ...(diverging ? [iMin] : [])]);
  const labelEvery = Math.max(1, Math.ceil(items.length / Math.max(2, Math.floor(iw / 70))));

  items.forEach((item, i) => {
    const cx = m.left + slot * i + slot / 2;
    const zero = sy(0);
    const top = sy(item.value);
    const h = Math.abs(zero - top);
    const positive = item.value >= 0;
    const fill = diverging ? (positive ? "var(--up)" : "var(--down)") : color;

    if (h >= 0.5) {
      root.appendChild(
        svg("path", {
          d: positive
            ? barPath(cx - bw / 2, top, bw, h, 4, "top")
            : barPath(cx - bw / 2, zero, bw, h, 4, "bottom"),
          fill,
        })
      );
    }
    if (labeled.has(i) && items.length <= 40) {
      root.appendChild(
        svg("text", {
          class: "value",
          x: cx,
          y: positive ? top - 6 : top + 14,
          "text-anchor": "middle",
          text: formatValue(item.value),
        })
      );
    }
    if (i % labelEvery === 0 || i === items.length - 1) {
      root.appendChild(
        svg("text", { x: cx, y: height - 9, "text-anchor": "middle", text: item.label })
      );
    }

    const hit = svg("rect", {
      class: "hit mark",
      x: m.left + slot * i,
      y: m.top,
      width: slot,
      height: ih,
      tabindex: 0,
      "aria-label": `${item.title ?? item.label}: ${formatValue(item.value)}`,
    });
    const open = (x, y) =>
      showTooltip(x, y, {
        title: item.title ?? item.label,
        rows: [
          { name: seriesName ?? "", value: formatValue(item.value), color: fill, kind: "box" },
          ...(item.extra ?? []),
        ],
      });
    hit.addEventListener("pointermove", (e) => open(e.clientX, e.clientY));
    hit.addEventListener("pointerleave", hideTooltip);
    hit.addEventListener("focus", () => {
      const b = hit.getBoundingClientRect();
      open(b.left + b.width / 2, b.top + 20);
    });
    hit.addEventListener("blur", hideTooltip);
    root.appendChild(hit);
  });

  root.appendChild(
    svg("line", { class: "baseline", x1: m.left, x2: m.left + iw, y1: sy(0), y2: sy(0) })
  );

  const legend = diverging
    ? el(
        "div",
        { class: "legend" },
        el("span", { class: "legend-item" }, el("span", { class: "key-box", style: { background: "var(--up)" } }), "Gain"),
        el("span", { class: "legend-item" }, el("span", { class: "key-box", style: { background: "var(--down)" } }), "Loss")
      )
    : null;
  container.replaceChildren(...[legend, root].filter(Boolean));
}

// ------------------------------------------------------------------ reliability

/**
 * Predicted probability against actual win rate, with the diagonal that a
 * perfectly calibrated classifier would follow.
 * bins: [{ meanP, winRate, n, avgR }]
 */
export function reliabilityChart(container, { bins, height = 300, emptyText }) {
  if (bins.length === 0) {
    emptyState(container, emptyText ?? "No graded opportunities yet.");
    return;
  }
  const width = widthOf(container);
  const m = { top: 14, right: 20, bottom: 40, left: 54 };
  const iw = Math.max(width - m.left - m.right, 80);
  const ih = height - m.top - m.bottom;
  const sx = linear(0, 1, m.left, m.left + iw);
  const sy = linear(0, 1, m.top + ih, m.top);
  const pct = (v) => `${Math.round(v * 100)}%`;

  const root = svg("svg", {
    viewBox: `0 0 ${width} ${height}`,
    role: "img",
    "aria-label": "Classifier calibration",
  });
  const grid = svg("g", { class: "grid" });
  for (const t of [0, 0.25, 0.5, 0.75, 1]) {
    grid.appendChild(svg("line", { x1: m.left, x2: m.left + iw, y1: sy(t), y2: sy(t) }));
    grid.appendChild(svg("text", { x: m.left - 8, y: sy(t) + 4, "text-anchor": "end", text: pct(t) }));
    grid.appendChild(svg("text", { x: sx(t), y: m.top + ih + 16, "text-anchor": "middle", text: pct(t) }));
  }
  root.appendChild(grid);
  root.appendChild(
    svg("text", {
      x: m.left + iw / 2,
      y: height - 6,
      "text-anchor": "middle",
      text: "Win probability the classifier gave",
    })
  );
  root.appendChild(
    svg("text", {
      x: 12,
      y: m.top + ih / 2,
      "text-anchor": "middle",
      transform: `rotate(-90 12 ${m.top + ih / 2})`,
      text: "Share that actually won",
    })
  );

  // Reference: where every point would sit if the probabilities were exact.
  root.appendChild(
    svg("line", { class: "baseline", x1: sx(0), y1: sy(0), x2: sx(1), y2: sy(1) })
  );
  root.appendChild(
    svg("text", {
      class: "direct",
      x: sx(0.97),
      y: sy(0.97) + 16,
      "text-anchor": "end",
      text: "perfectly calibrated",
    })
  );

  const sorted = [...bins].sort((a, b) => a.meanP - b.meanP);
  if (sorted.length >= 2) {
    root.appendChild(
      svg("path", {
        d: sorted
          .map((b, i) => `${i ? "L" : "M"}${sx(b.meanP).toFixed(1)},${sy(b.winRate).toFixed(1)}`)
          .join(" "),
        fill: "none",
        stroke: "var(--series-1)",
        "stroke-width": 2,
        "stroke-linejoin": "round",
      })
    );
  }
  for (const b of sorted) {
    root.appendChild(
      svg("circle", {
        cx: sx(b.meanP),
        cy: sy(b.winRate),
        r: 5,
        fill: "var(--series-1)",
        stroke: "var(--surface-1)",
        "stroke-width": 2,
      })
    );
    // A dot is a small target; the hit area is much larger than the mark.
    const hit = svg("circle", {
      class: "hit mark",
      cx: sx(b.meanP),
      cy: sy(b.winRate),
      r: 14,
      tabindex: 0,
      "aria-label": `Scored ${pct(b.meanP)}, won ${pct(b.winRate)}, ${b.n} opportunities`,
    });
    const open = (x, y) =>
      showTooltip(x, y, {
        title: `Scored ${pct(b.lo)} to ${pct(b.hi)}`,
        rows: [
          { name: "actually won", value: pct(b.winRate), color: "var(--series-1)", kind: "line" },
          { name: "opportunities", value: String(b.n) },
          { name: "average result", value: `${b.avgR >= 0 ? "+" : ""}${b.avgR.toFixed(2)}R` },
        ],
      });
    hit.addEventListener("pointermove", (e) => open(e.clientX, e.clientY));
    hit.addEventListener("pointerleave", hideTooltip);
    hit.addEventListener("focus", () => {
      const r = hit.getBoundingClientRect();
      open(r.left + r.width / 2, r.top);
    });
    hit.addEventListener("blur", hideTooltip);
    root.appendChild(hit);
  }

  container.replaceChildren(root);
}

// ------------------------------------------------------------------ intervals

/**
 * One value per row with the range it plausibly lies in. One row is the
 * point of the chart and takes the accent; the rest recede.
 * items: [{ label, note, value, lo, hi, emphasized, rows }]
 * refs:  [{ value, label }] vertical reference lines
 */
export function intervalChart(container, { items, refs = [], formatValue, axisLabel, emptyText }) {
  if (items.length === 0) {
    emptyState(container, emptyText ?? "Nothing yet.");
    return;
  }
  const width = widthOf(container);
  const labelW = Math.min(250, Math.max(150, width * 0.34));
  const m = { top: 30, right: 84, bottom: 40, left: labelW };
  const row = 40;
  const iw = Math.max(width - m.left - m.right, 80);
  const ih = items.length * row;
  const height = m.top + ih + m.bottom;

  const all = [...items.flatMap((i) => [i.lo, i.hi, i.value]), ...refs.map((r) => r.value), 0];
  const ticks = niceTicks(Math.min(...all), Math.max(...all), 5);
  // The last tick can fall short of the largest value. The scale must not.
  const sx = linear(
    Math.min(ticks[0], ...all),
    Math.max(ticks[ticks.length - 1], ...all),
    m.left,
    m.left + iw
  );

  const root = svg("svg", { viewBox: `0 0 ${width} ${height}`, role: "img", "aria-label": axisLabel });
  const grid = svg("g", { class: "grid" });
  for (const t of ticks) {
    grid.appendChild(svg("line", { x1: sx(t), x2: sx(t), y1: m.top, y2: m.top + ih }));
    grid.appendChild(
      svg("text", { x: sx(t), y: m.top + ih + 16, "text-anchor": "middle", text: formatValue(t) })
    );
  }
  root.appendChild(grid);
  root.appendChild(
    svg("text", { x: m.left + iw / 2, y: height - 6, "text-anchor": "middle", text: axisLabel })
  );

  // Reference lines carry their own labels, staggered so neighbors do not collide.
  [...refs]
    .sort((a, b) => a.value - b.value)
    .forEach((ref, i) => {
      root.appendChild(
        svg("line", { class: "baseline", x1: sx(ref.value), x2: sx(ref.value), y1: m.top - 4, y2: m.top + ih })
      );
      root.appendChild(
        svg("text", {
          class: "direct",
          x: sx(ref.value),
          y: m.top - 8 - (i % 2) * 13,
          "text-anchor": "middle",
          text: ref.label,
        })
      );
    });

  items.forEach((item, i) => {
    const cy = m.top + i * row + row / 2;
    const color = item.emphasized ? "var(--series-1)" : "var(--deemphasis)";

    root.appendChild(
      svg("text", {
        class: item.emphasized ? "value" : "direct",
        x: m.left - 12,
        y: cy - (item.note ? 3 : -4),
        "text-anchor": "end",
        text: item.label,
      })
    );
    if (item.note) {
      root.appendChild(
        svg("text", { x: m.left - 12, y: cy + 11, "text-anchor": "end", text: item.note })
      );
    }

    if (item.hi > item.lo) {
      root.appendChild(
        svg("line", {
          x1: sx(item.lo),
          x2: sx(item.hi),
          y1: cy,
          y2: cy,
          stroke: color,
          "stroke-width": 2,
          "stroke-linecap": "round",
        })
      );
    }
    root.appendChild(
      svg("circle", {
        cx: sx(item.value),
        cy,
        r: 5,
        fill: color,
        stroke: "var(--surface-1)",
        "stroke-width": 2,
      })
    );
    root.appendChild(
      svg("text", {
        class: "value",
        x: m.left + iw + 10,
        y: cy + 4,
        text: formatValue(item.value),
      })
    );

    const hit = svg("rect", {
      class: "hit mark",
      x: 0,
      y: m.top + i * row,
      width,
      height: row,
      tabindex: 0,
      "aria-label": `${item.label}: ${formatValue(item.value)}, likely between ${formatValue(item.lo)} and ${formatValue(item.hi)}`,
    });
    const open = (x, y) =>
      showTooltip(x, y, {
        title: item.label,
        rows: [
          { name: "per decision", value: formatValue(item.value), color, kind: "line" },
          { name: "likely range", value: `${formatValue(item.lo)} to ${formatValue(item.hi)}` },
          ...(item.rows ?? []),
        ],
      });
    hit.addEventListener("pointermove", (e) => open(e.clientX, e.clientY));
    hit.addEventListener("pointerleave", hideTooltip);
    hit.addEventListener("focus", () => {
      const b = hit.getBoundingClientRect();
      open(b.left + b.width / 2, b.top);
    });
    hit.addEventListener("blur", hideTooltip);
    root.appendChild(hit);
  });

  const legend = el(
    "div",
    { class: "legend" },
    el("span", { class: "legend-item" }, el("span", { class: "key-line", style: { background: "var(--series-1)" } }), "In use"),
    el("span", { class: "legend-item" }, el("span", { class: "key-line", style: { background: "var(--deemphasis)" } }), "Being compared")
  );
  container.replaceChildren(legend, root);
}

// ------------------------------------------------------------------ table twin

/** The accessible equivalent of a chart: the same data as a table. */
export function dataTable(container, { columns, rows, emptyText }) {
  if (rows.length === 0) {
    emptyState(container, emptyText ?? "Nothing yet.");
    return;
  }
  container.replaceChildren(
    el(
      "div",
      { class: "table-wrap" },
      el(
        "table",
        {},
        el(
          "thead",
          {},
          el(
            "tr",
            {},
            columns.map((c) => el("th", { class: c.num ? "num" : "", text: c.label }))
          )
        ),
        el(
          "tbody",
          {},
          rows.map((r) =>
            el(
              "tr",
              {},
              columns.map((c) => el("td", { class: c.num ? "num" : "", text: r[c.key] ?? "" }))
            )
          )
        )
      )
    )
  );
}
