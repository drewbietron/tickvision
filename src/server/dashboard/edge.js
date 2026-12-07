/*
 * Edge: how close the system is to trading on an edge, what it is finding,
 * and your own ideas.
 *
 * Reads /api/edge. The verdict at the top is written by the engine from the
 * lab's own criteria and its graded outcomes (src/learning/edge.ts); this
 * page only shows it. An idea added here is written as rules by an LLM,
 * shown back in words to be checked, then backtested like anything the lab
 * finds and forward-tested on live data. It trades nothing until it proves
 * itself the way every strategy must.
 */

import { cost, duration, el, get, has, hideTip, meter, num, panel, pct, post, rMult, showTip, sideTag, stamp, table, tag, tone } from "/lib.js";
import { ORIGIN } from "/views.js";

const LEVEL = {
  trading: ["TRADING", "tag-good"],
  close: ["CLOSE", "tag-cyan"],
  leads: ["LEAD", "tag-cyan"],
  none: ["NO EDGE YET", ""],
};

function fillPanel(code, title, body, aside) {
  const p = panel(code, title, body);
  p.classList.add("fill");
  if (aside) p.querySelector(".panel-head").appendChild(aside);
  return p;
}

const aside = (text) => el("span", { class: "panel-aside", text });
const share = (n, of) => (n > 0 && n / of < 0.01 ? "<1%" : pct(n / of));
const nR = (n, avg) => (n ? `${num.format(n)} · ${rMult(avg)}` : "—");
const tradesAt = (n, avg) => (n ? `${num.format(n)} trade${n === 1 ? "" : "s"} at ${rMult(avg)}` : "no trades");
/** A tick beside a figure that meets its bar; the column title says what the bar is. */
const check = (ok) => (ok ? el("span", { class: "edge-ok", text: " ✓", title: "Meets the bar" }) : null);

/** A small bar with its value, for a count against what is needed. */
function progress(have, need, text) {
  const f = need > 0 ? Math.min(have / need, 1) : 0;
  return el("span", { class: "bar-cell", title: `${have} of ${need}` },
    el("i", {}, el("b", { style: { width: `${(f * 100).toFixed(0)}%`, background: f >= 1 ? "var(--good)" : "var(--cyan)" } })),
    text);
}

export function edgeView() {
  const st = { data: null, drafts: [], assumptions: [], unsupported: [], busy: null, reports: [], confirm: null };

  // ---------------------------------------------------------------- panels

  const banner = el("section", { class: "panel edge-banner", "aria-live": "polite" });
  const closestBox = el("div", { class: "edge-list" });
  const stagesBox = el("div", { class: "edge-stages" });
  const stepsBox = el("div");
  const missBox = el("div", { class: "edge-list" });
  const ideaList = el("div", { class: "idea-list" });
  const composer = el("div", { class: "idea-composer" });

  const closest = fillPanel("25", "Closest to trading", closestBox, aside("real money only after the forward test"));
  const stages = panel("26", "Where ideas stop", stagesBox);
  const steps = panel("27", "Does each step add anything?", stepsBox);
  const misses = fillPanel("28", "Nearest misses from the search", missBox, aside("could still be luck"));
  const ideas = fillPanel("29", "Your ideas", el("div", { class: "idea-scroll" }, composer, ideaList), aside("tested like everything else"));

  // A report, read top to bottom: the view scrolls rather than squeeze it.
  const root = el("div", { class: "edge" },
    banner,
    el("div", { class: "edge-grid" },
      closest,
      ideas,
      misses,
      el("div", { class: "edge-col" }, stages, steps)));

  // ---------------------------------------------------------------- verdict

  function renderBanner() {
    const d = st.data;
    const [word, cls] = LEVEL[d.level] ?? LEVEL.none;
    // The engine's clock: in a replay it is not the browser's.
    const now = d.now;
    const lab = d.lab;
    const nextCycle = !lab.enabled
      ? "switched off"
      : lab.running
        ? "running now"
        : has(lab.lastAt)
          ? lab.lastAt + lab.everyMin * 60_000 > now
            ? `in ${duration(lab.lastAt + lab.everyMin * 60_000 - now)}`
            : "due now"
          : "waiting for price history";
    const nextIdeas = !lab.enabled ? "switched off" : has(lab.ideationDueAt) && lab.ideationDueAt > now ? `in ${duration(lab.ideationDueAt - now)}` : "at the next research cycle";

    banner.replaceChildren(
      el("div", { class: "edge-verdict" },
        el("div", { class: "edge-head" }, tag(word, cls), el("h2", { class: "edge-headline", text: d.headline })),
        el("div", { class: "edge-lines" }, d.lines.map((l) => el("p", { text: l })))),
      el("div", { class: "edge-miles" },
        el("div", { class: "ctl-label", text: "WHAT IT IS CLOSE TO" }),
        ...d.milestones.map((m) =>
          meter(m.label, m.need ? `${num.format(m.have)} / ${num.format(m.need)}` : num.format(m.have), m.need ? m.have / m.need : 0, m.good ? "good" : "", m.note)),
        el("div", { class: "edge-next" },
          el("span", {}, "Next research cycle ", el("b", { text: nextCycle })),
          el("span", {}, "Next strategy ideas from an LLM ", el("b", { text: nextIdeas })),
          ...labLines(lab, now)))
    );
  }

  /** What the lab tests against, where its pass has got to, and what the last one did. */
  function labLines(lab, now) {
    const lines = [];
    const h = lab.history ?? [];
    if (h.length > 0) {
      const from = Math.min(...h.map((x) => x.from));
      const to = Math.max(...h.map((x) => x.to));
      const years = (to - from) / (365.25 * 86_400_000);
      const markets = [...new Set(h.map((x) => x.market))].join(", ");
      lines.push(el("span", {}, "Tests against ", el("b", { text: `${years.toFixed(1)} years of ${markets}` }), ` since ${new Date(from).toISOString().slice(0, 10)}`));
    }
    const p = lab.progress;
    if (p) {
      const what = p.phase === "idea" ? "Your idea" : p.phase === "ideas" ? "The LLM's ideas" : "Research cycle";
      const where = p.markets.current
        ? `${p.markets.current}, market ${Math.min(p.markets.done + 1, p.markets.total)} of ${p.markets.total}, month ${p.months.done} of ${p.months.total}`
        : "starting";
      lines.push(
        meter(`${what} under way: ${p.strategies} strategies through the history`, `${Math.round(p.fraction * 100)}%`, p.fraction, "", where),
        el("span", {}, el("b", { text: where }), ` · ${duration(now - p.startedAt)} so far`)
      );
    } else if (lab.last) {
      const l = lab.last;
      lines.push(
        el("span", {}, "Last cycle ", el("b", { text: `${duration(now - l.at)} ago` }),
          l.skipped ? `: ${l.skipped}` : `: ${l.tested} tested, ${l.admitted} admitted, ${l.repeats} repeat${l.repeats === 1 ? "" : "s"} skipped${l.refreshed ? `, ${l.refreshed} in play re-tested` : ""}`)
      );
    }
    return lines;
  }

  // ---------------------------------------------------------------- strategies in play

  function renderClosest() {
    const list = st.data.contenders;
    if (!list.length) {
      closestBox.replaceChildren(el("div", { class: "empty", text: "Nothing is being tested" }));
      return;
    }
    closestBox.replaceChildren(
      ...list.map((c) => {
        const bt = c.backtest?.verdict;
        return el("div", { class: `edge-item${c.status === "live" ? " edge-item-live" : ""}` },
          el("div", { class: "edge-item-head" },
            el("b", { text: c.name }),
            el("span", { class: "muted", text: ORIGIN[c.origin] ?? c.origin }),
            el("span", { class: "edge-item-tags" },
              sideTag(c.side),
              tag(c.status === "live" ? "Trading" : "Forward test", c.status === "live" ? "tag-good" : "tag-cyan"))),
          el("div", { class: "edge-item-facts" },
            el("span", { title: "Outcomes on live data since it was admitted; it needs this many before it can trade" },
              "Forward ", progress(c.forward.n, c.forward.need, `${c.forward.n}/${c.forward.need}`)),
            el("span", { title: `Average forward result; it needs ${rMult(c.forward.needAvgR)} or better` },
              "Avg ", el("b", { class: tone(c.forward.avgR), text: rMult(c.forward.avgR) }), check(has(c.forward.avgR) && c.forward.avgR >= c.forward.needAvgR)),
            el("span", { title: `The system's belief that it makes money, from its forward results and its backtest; it needs ${pct(c.needProb)}` },
              "P(profit) ", el("b", { text: pct(c.probPositive) }), check(c.probPositive >= c.needProb)),
            bt
              ? el("span", { title: `${bt.reason}. Built-in strategies and your ideas are forward-tested whatever their backtest says.` },
                  "Backtest ", tag(bt.pass ? "Passes" : shortStage(bt.stage), bt.pass ? "tag-good" : ""))
              : null),
          el("div", { class: "edge-item-next", text: c.next }));
      })
    );
  }

  const SHORT = {
    history_trades: "Too few trades",
    history_edge: "Loses on past data",
    hold: "Too brief",
    unseen_trades: "Few unseen trades",
    unseen_edge: "Fails unseen",
    unstable: "Unstable",
    luck: "Could be luck",
    crowded: "Crowded",
    invalid: "Unreadable",
  };
  const shortStage = (s) => SHORT[s] ?? s;

  // ---------------------------------------------------------------- the search

  function renderStages() {
    const s = st.data.search;
    const shown = s.stages.filter((x) => x.n > 0 || x.key === "passed");
    const max = Math.max(1, ...shown.map((x) => x.n));
    const originText = s.origins.map((o) => `${ORIGIN[o.origin] ?? o.origin} ${num.format(o.tested)}${o.passed ? ` (${num.format(o.passed)} passed)` : ""}`).join(" · ");
    stagesBox.replaceChildren(
      el("div", { class: "tile-note", text: `${num.format(s.experiments)} tested · ${num.format(s.lastDay)} in the last day` }),
      ...shown.map((x) => {
        const row = el("div", { class: `stage-row${x.key === "passed" ? " stage-pass" : ""}` },
          el("span", { class: "stage-label", text: x.label }),
          el("span", { class: "stage-n", text: `${num.format(x.n)}${s.experiments ? ` · ${share(x.n, s.experiments)}` : ""}` }),
          el("div", { class: "stage-track" }, el("div", { class: "stage-fill", style: { width: `${(x.n / max) * 100}%` } })));
        row.addEventListener("mousemove", (e) => showTip(e.clientX, e.clientY, x.label, [
          { name: "Experiments", value: num.format(x.n) },
          { name: "Share", value: s.experiments ? pct(x.n / s.experiments, 1) : "—" },
        ]));
        row.addEventListener("mouseleave", hideTip);
        return row;
      }),
      ...(st.data.noise?.n
        ? [el("p", { class: `edge-note edge-gate edge-noise-${st.data.noise.finding}`, text: `Same ideas on scrambled prices: ${pct(st.data.noise.realProfitable)} made money on the real past data against ${pct(st.data.noise.noiseProfitable)} on scrambled, over ${num.format(st.data.noise.n)} ideas.${st.data.noise.sentence ? ` ${st.data.noise.sentence}` : ""}` })]
        : []),
      el("p", { class: "edge-note", text: `The luck test now needs t ≥ ${s.requiredT.toFixed(2)}. It starts at ${s.baseT.toFixed(2)} and rises with every experiment, because the best of many tries looks good by chance.` }),
      ...(originText ? [el("p", { class: "edge-note", text: `By source: ${originText}` })] : [])
    );
  }

  function renderSteps() {
    const { live, history } = st.data.steps;
    const cell = (x) => (x && x.n ? `${num.format(x.n)} · ${rMult(x.sumR / x.n)}` : "—");
    const avg = (x) => (x && x.n ? x.sumR / x.n : null);
    const rows = [
      { label: "Everything found", live: live.found, history: history.found },
      { label: "Passed the classifier", live: live.passed, history: history.passed },
      { label: "Analyst said take", live: live.taken, history: history.taken },
      { label: "Traded", live: live.traded, history: null },
    ];
    stepsBox.replaceChildren(
      table(
        [
          { label: "Step", render: (r) => r.label },
          { label: "Live", num: true, render: (r) => cell(r.live), tone: (r) => avg(r.live), title: "Cases, and the average result of each" },
          { label: "History", num: true, render: (r) => cell(r.history), tone: (r) => avg(r.history), title: "Cases replayed from past prices, and the average result of each" },
        ],
        rows,
        "No outcomes yet"
      ),
      ...(st.data.gate?.sentence ? [el("p", { class: `edge-note edge-gate edge-gate-${st.data.gate.finding}`, text: st.data.gate.sentence })] : []),
      el("p", { class: "edge-note", text: `What a one-contract trade on each would have made, with pessimistic fills. A step helps only if its average beats the row above it. History's analyst row is ${String(st.data.champion).split("/").pop()}'s answers.` })
    );
  }

  function renderMisses() {
    const list = st.data.nearMisses;
    const everywhere = (sym) => sym.split(",").length >= 5 ? "every market" : sym.replaceAll(",", ", ");
    missBox.replaceChildren(
      ...(list.length
        ? list.map((m) =>
            el("div", { class: "edge-item" },
              el("div", { class: "edge-item-head" },
                el("b", { text: m.name, title: m.changes ? `Changed from its parent: ${m.changes}` : "" }),
                el("span", { class: "muted", text: `${ORIGIN[m.origin] ?? m.origin} · ${everywhere(m.symbol)}` }),
                el("span", { class: "edge-item-tags" }, tag(shortStage(m.stage)))),
              el("div", { class: "edge-item-facts" },
                el("span", {}, "Past ", el("b", { class: tone(m.inSample.avgR), text: nR(m.inSample.trades, m.inSample.avgR) })),
                el("span", {}, "Unseen ", el("b", { class: tone(m.outSample.avgR), text: nR(m.outSample.trades, m.outSample.avgR) })),
                el("span", { class: "muted", text: stamp(m.t) })),
              el("div", { class: "edge-item-next", text: m.reason })))
        : [el("div", { class: "empty", text: "Nothing has made money on past data yet" })])
    );
  }

  // ---------------------------------------------------------------- your ideas

  const textarea = el("textarea", {
    class: "idea-text",
    rows: "3",
    maxlength: "2000",
    "aria-label": "Your idea",
    placeholder: "Describe a setup you'd trade, in your own words. For example: after the first hour, buy when price reclaims VWAP on above-average volume; stop 1.5 ATR, target 2R.",
  });
  const note = el("span", { class: "idea-status", role: "status" });

  const TEMPLATE = {
    name: "My setup",
    description: "What it looks for and why it should work.",
    side: "long",
    entry: { all: [{ left: "close", op: "crosses_above", right: "vwap" }, { left: "rvol", op: ">=", right: 1.2 }] },
    stop: { type: "atr", mult: 1.5 },
    target: { type: "r", mult: 2 },
    windows: [{ start: "09:30", end: "13:30" }],
    cooldownBars: 12,
    management: {},
  };

  async function translate() {
    const text = textarea.value.trim();
    if (text.length < 12) {
      say("Describe the setup in a sentence or two.", true);
      return;
    }
    st.busy = "translate";
    say("Writing it as rules… this can take a minute.");
    renderComposer();
    try {
      const res = await post("/api/ideas/translate", { text });
      const body = await res.json();
      if (!body.ok) {
        st.unsupported = body.unsupported ?? [];
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      st.drafts = body.drafts.map((d) => ({ spec: d.spec, rules: d.rules, json: JSON.stringify(d.spec, null, 2), error: null }));
      st.assumptions = body.assumptions;
      st.unsupported = body.unsupported;
      st.reports = [];
      say(`Check that this is what you meant, then test it. Written by ${String(body.model).split("/").pop()} for ${cost(body.cost)}.`);
    } catch (e) {
      say(e.message, true);
    } finally {
      st.busy = null;
      renderComposer();
    }
  }

  function writeJson() {
    st.drafts = [{ spec: null, rules: null, json: JSON.stringify(TEMPLATE, null, 2), error: null, open: true }];
    st.assumptions = [];
    st.unsupported = [];
    st.reports = [];
    say("Write the rules, press CHECK to read them back in words, then test.");
    renderComposer();
  }

  async function checkDraft(d) {
    let spec;
    try {
      spec = JSON.parse(d.json);
    } catch (e) {
      d.error = `Not valid JSON: ${e.message}`;
      renderComposer();
      return;
    }
    const res = await post("/api/ideas/check", { spec });
    const body = await res.json();
    if (body.ok) {
      d.spec = body.spec;
      d.rules = body.rules;
      d.error = null;
    } else {
      d.error = body.error;
    }
    renderComposer();
  }

  async function testDrafts() {
    const ready = st.drafts.filter((d) => d.spec);
    if (!ready.length) return;
    st.busy = "test";
    say(`Testing on past data and trying variations…`);
    renderComposer();
    const reports = [];
    try {
      for (const d of ready) {
        const res = await post("/api/ideas/test", { spec: d.spec });
        const body = await res.json();
        if (!body.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
        reports.push(body.result);
      }
      st.drafts = [];
      st.assumptions = [];
      st.unsupported = [];
      st.reports = reports;
      textarea.value = "";
      say("");
    } catch (e) {
      st.reports = reports;
      say(e.message, true);
    } finally {
      st.busy = null;
      renderComposer();
      refresh();
    }
  }

  function say(text, bad = false) {
    note.textContent = text;
    note.classList.toggle("warn-text", bad);
  }

  function rulesView(rules) {
    return el("div", { class: "idea-rules" },
      el("div", { class: "idea-rules-head", text: "Enters at a five-minute close when all of these hold:" }),
      el("ul", {}, rules.entry.map((line) => el("li", { text: line }))),
      el("dl", {},
        el("dt", { text: "Stop" }), el("dd", { text: rules.stop }),
        el("dt", { text: "Target" }), el("dd", { text: rules.target }),
        el("dt", { text: "Hours" }), el("dd", { text: rules.hours }),
        el("dt", { text: "Markets" }), el("dd", { text: rules.markets }),
        el("dt", { text: "Managed" }), el("dd", { text: rules.management.join(" · ") })),
      rules.features.length
        ? el("details", {}, el("summary", { text: "What the names mean" }),
            el("dl", { class: "idea-glossary" }, rules.features.flatMap((f) => [el("dt", { text: f.name }), el("dd", { text: f.doc })])))
        : null);
  }

  function draftView(d) {
    const editor = el("textarea", { class: "idea-json", rows: "12", spellcheck: "false", "aria-label": "Rules as JSON", oninput: (e) => { d.json = e.target.value; } });
    editor.value = d.json;
    return el("div", { class: "idea-card" },
      d.spec ? el("div", { class: "idea-card-head" }, sideTag(d.spec.side), el("b", { text: d.spec.name })) : null,
      d.spec?.description ? el("p", { class: "idea-desc", text: d.spec.description }) : null,
      d.rules ? rulesView(d.rules) : null,
      el("details", { open: d.open || !d.spec },
        el("summary", { text: "Edit the rules (JSON)" }),
        editor,
        el("div", { class: "idea-actions" }, el("button", { type: "button", class: "btn", text: "CHECK", onclick: () => checkDraft(d) }))),
      d.error ? el("p", { class: "warn-text idea-error", text: d.error }) : null);
  }

  function reportView(r) {
    const bt = r.backtest;
    const v = r.variations;
    const best = v.best;
    const c = st.data?.criteria;
    return el("div", { class: "idea-card idea-report" },
      el("div", { class: "idea-card-head" }, el("b", { text: r.name }), tag(r.verdict.pass ? "Passed the backtest" : "Did not pass", r.verdict.pass ? "tag-good" : "")),
      el("p", { class: "idea-facts" },
        `Past data: ${tradesAt(bt.inSample.trades, bt.inSample.avgR)} · Unseen: ${tradesAt(bt.outSample.trades, bt.outSample.avgR)} · t ${bt.all.tStat.toFixed(2)} · ${bt.symbols.join(", ")}`),
      el("p", { text: r.verdict.reason }),
      el("p", { class: "idea-facts" },
        v.tested
          ? `${v.tested} variations tried; ${v.admitted.length ? `${v.admitted.length} passed and joined the forward test` : "none passed"}.${best ? ` Furthest: ${best.name} (${best.changes}), stopped at "${best.verdict.stage === "passed" ? "passed" : shortStage(best.verdict.stage).toLowerCase()}" with ${tradesAt(best.outSample.trades, best.outSample.avgR)} unseen.` : ""}`
          : "No variations could be made from it."),
      el("p", { class: "muted", text: `It is now forward-testing on live data, and trades only after ${c?.promoteMinForward ?? "enough"} forward outcomes averaging ${rMult(c?.promoteMinAvgR)} or better with a ${pct(c?.promoteMinProbPositive)} chance it is profitable. The unseen data was unseen by the search, not necessarily by you; only the forward test is new to everyone.` }));
  }

  function renderComposer() {
    const busy = !!st.busy;
    textarea.disabled = busy;
    const children = [
      textarea,
      el("div", { class: "idea-actions" },
        el("button", { type: "button", class: "btn", text: st.busy === "translate" ? "WRITING…" : "WRITE IT AS RULES", disabled: busy, onclick: translate }),
        el("button", { type: "button", class: "btn btn-quiet", text: "OR WRITE THE RULES", disabled: busy, onclick: writeJson }),
        note),
    ];
    if (st.unsupported.length) {
      children.push(el("div", { class: "idea-flag idea-flag-bad" }, el("b", { text: "It can't see: " }), st.unsupported.join(" · ")));
    }
    if (st.assumptions.length) {
      children.push(el("div", { class: "idea-flag" }, el("b", { text: "Filled in for you: " }), st.assumptions.join(" · ")));
    }
    if (st.drafts.length) {
      children.push(...st.drafts.map(draftView));
      children.push(el("div", { class: "idea-actions" },
        el("button", { type: "button", class: "btn btn-go", text: st.busy === "test" ? "TESTING…" : st.drafts.length > 1 ? "TEST BOTH" : "TEST IT", disabled: busy || !st.drafts.some((d) => d.spec), onclick: testDrafts }),
        el("button", { type: "button", class: "btn btn-quiet", text: "DISCARD", disabled: busy, onclick: () => { st.drafts = []; st.assumptions = []; st.unsupported = []; say(""); renderComposer(); } })));
    }
    children.push(...st.reports.map(reportView));
    composer.replaceChildren(...children);
  }

  async function withdraw(idea) {
    if (st.confirm !== idea.id) {
      st.confirm = idea.id;
      renderIdeas();
      setTimeout(() => {
        if (st.confirm === idea.id) {
          st.confirm = null;
          renderIdeas();
        }
      }, 4000);
      return;
    }
    st.confirm = null;
    const res = await post("/api/ideas/withdraw", { id: idea.id });
    const body = await res.json().catch(() => ({}));
    if (!body.ok) say(body.error ?? "Could not withdraw it", true);
    refresh();
  }

  const STATUS = { live: ["Trading", "tag-good"], shadow: ["Forward test", "tag-cyan"], retired: ["Withdrawn or retired", ""], candidate: ["Candidate", ""] };

  function renderIdeas() {
    const list = st.data?.ideas ?? [];
    ideaList.replaceChildren(
      ...(list.length ? [el("div", { class: "ctl-label idea-list-head", text: `YOUR IDEAS · ${list.length}` })] : []),
      ...list.map((i) => {
        const bt = i.backtest;
        return el("div", { class: `idea${i.status === "retired" ? " idea-retired" : ""}` },
          el("div", { class: "idea-card-head" },
            sideTag(i.side),
            el("b", { text: i.name }),
            tag(...(STATUS[i.status] ?? [i.status, ""])),
            i.status !== "retired"
              ? el("button", { type: "button", class: "btn btn-quiet idea-withdraw", text: st.confirm === i.id ? "SURE? CLICK AGAIN" : "WITHDRAW", onclick: () => withdraw(i) })
              : null),
          el("p", { class: "idea-facts" },
            `Added ${stamp(i.createdAt)} · backtest ${bt ? (bt.verdict.pass ? "passed" : shortStage(bt.verdict.stage).toLowerCase()) : "—"} · forward ${i.forward.n}/${i.forward.need}${has(i.forward.avgR) ? ` at ${rMult(i.forward.avgR)}` : ""} · ${pct(i.probPositive)} chance profitable · ${num.format(i.variations.tested)} variations tried, ${num.format(i.variations.passed)} passed`),
          i.status !== "retired" && i.next ? el("p", { class: "muted", text: i.next }) : null,
          el("details", {}, el("summary", { text: "Rules" }), i.description ? el("p", { class: "idea-desc", text: i.description }) : null, rulesView(i.rules)));
      })
    );
  }

  // ---------------------------------------------------------------- loading

  async function refresh() {
    st.data = await get("/api/edge");
    renderBanner();
    renderClosest();
    renderStages();
    renderSteps();
    renderMisses();
    renderIdeas();
  }

  banner.replaceChildren(el("div", { class: "empty", text: "Reading the lab's results…" }));
  renderComposer();
  return { el: root, every: 30_000, refresh };
}
