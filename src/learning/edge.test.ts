import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EMPTY_METRICS, type Metrics } from "../backtest/metrics";
import { SimClock } from "../core/clock";
import type { Candidate } from "../core/types";
import { openDb } from "../storage/db";
import { Journal, type ExperimentRow, type StepOutcomes } from "../storage/journal";
import {
  compareNoise,
  contenders,
  fmtR,
  gateSentence,
  gradeGate,
  nearMisses,
  noiseSentence,
  searchStats,
  summarize,
  type ContenderInput,
} from "./edge";
import { DEFAULT_CRITERIA, requiredTStat, type BacktestSummary } from "./lab";

const NOW = Date.parse("2026-09-30T15:00:00Z");
const c = DEFAULT_CRITERIA;
const metrics = (over: Partial<Metrics>): Metrics => ({ ...EMPTY_METRICS, ...over });
const none: StepOutcomes = { n: 0, wins: 0, sumR: 0, sumR2: 0 };

const summary = (over: { all?: Partial<Metrics>; inSample?: Partial<Metrics>; outSample?: Partial<Metrics> } = {}): BacktestSummary => ({
  at: NOW,
  symbols: ["NQ"],
  bars: 10_000,
  from: 0,
  to: NOW,
  all: metrics({ trades: 80, avgR: 0.25, tStat: 2.4, avgBarsHeld: 12, ...over.all }),
  inSample: metrics({ trades: 55, avgR: 0.28, profitFactor: 1.5, ...over.inSample }),
  outSample: metrics({ trades: 25, avgR: 0.2, profitFactor: 1.3, ...over.outSample }),
  bySymbol: {},
});

const input = (over: Partial<ContenderInput> & { id: string }): ContenderInput => ({
  name: over.id,
  origin: "seed",
  status: "shadow",
  side: "long",
  symbols: null,
  backtest: null,
  forward: { n: 0, wins: 0, sumR: 0 },
  probPositive: 0.5,
  ...over,
});

const forward = (n: number, avgR: number) => ({ n, wins: Math.round(n * 0.4), sumR: n * avgR });

describe("contenders", () => {
  it("ranks trading first, then by the system's belief that each makes money", () => {
    const list = contenders(
      [
        input({ id: "fresh" }),
        input({ id: "two", forward: forward(20, 0.15), probPositive: 0.55 }),
        input({ id: "trading", status: "live", forward: forward(30, 0.2), probPositive: 0.8 }),
        input({ id: "one", forward: forward(22, -0.05), probPositive: 0.4 }),
      ],
      c,
      100,
      3
    );
    expect(list.map((x) => x.id)).toEqual(["trading", "two", "fresh", "one"]);
    expect(list.find((x) => x.id === "two")?.met).toBe(2);
  });

  it("says what stands between each and real money, in the lab's own numbers", () => {
    const [x] = contenders([input({ id: "x", forward: forward(7, -0.05), probPositive: 0.42 })], c, 100, 3);
    expect(x!.next).toBe("Needs 13 more forward outcomes, its average to rise from −0.05R to +0.10R and its chance of being profitable to rise from 42% to 70%");
    const [y] = contenders([input({ id: "y", forward: forward(25, 0.3), probPositive: 0.9 })], c, 100, 3);
    expect(y!.met).toBe(3);
    expect(y!.next).toContain("Meets the bar");
    const [w] = contenders([input({ id: "w" })], c, 100, 3);
    expect(w!.next).toContain("an average of +0.10R or better");
  });

  it("estimates the trading days to a verdict from how often it signals", () => {
    // Its backtest's pace until there are enough live days to go by.
    const [a] = contenders([input({ id: "a", forward: forward(2, 0.1), forwardDays: 1, backtest: summary({ all: { tradesPerDay: 0.5 } }) })], c, 100, 3);
    expect(a!.eta).toEqual({ tradingDays: 36, basis: "backtest" });
    expect(a!.next).toContain("18 more forward outcomes (about 36 trading days at its backtest's pace)");
    // Then its own.
    const [b] = contenders([input({ id: "b", forward: forward(12, 0.1), forwardDays: 6, backtest: summary({ all: { tradesPerDay: 0.5 } }) })], c, 100, 3);
    expect(b!.eta).toEqual({ tradingDays: 4, basis: "forward" });
    const [z] = contenders([input({ id: "z" })], c, 100, 3);
    expect(z!.eta).toBeNull();
    expect(z!.next).toContain("20 more forward outcomes (it has not signaled yet)");
  });

  it("judges each backtest by today's bar", () => {
    const [x] = contenders([input({ id: "x", backtest: summary({ all: { tStat: 1.7 } }) })], c, 5000, 3);
    expect(x!.backtest?.verdict.pass).toBe(false);
    expect(x!.backtest?.verdict.stage).toBe("luck");
    expect(requiredTStat(c.minTStat, 5000)).toBeGreaterThan(1.7);
  });
});

const experiment = (over: Partial<ExperimentRow>): ExperimentRow => ({
  id: 1,
  t: NOW,
  strategyId: "s",
  strategyName: "S",
  origin: "mutation",
  model: null,
  symbol: "NQ",
  inSample: metrics({ trades: 40, avgR: 0.15, profitFactor: 1.3 }),
  outSample: metrics({ trades: 15, avgR: 0.1, profitFactor: 1.2 }),
  verdict: "fail",
  stage: "luck",
  notes: "t-statistic 0.96 is below the 1.98 required after 583 experiments | target 2 -> 2.57",
  ...over,
});

describe("nearMisses", () => {
  it("puts the furthest first, shows a repeated result once, and splits reason from changes", () => {
    const rows = [
      experiment({ id: 1, strategyName: "Unseen fail", stage: "unseen_edge", outSample: metrics({ trades: 20, avgR: 0.02 }), notes: "Did not hold up" }),
      experiment({ id: 2, strategyName: "Luck A" }),
      experiment({ id: 3, strategyName: "Luck A again" }),
      experiment({ id: 4, strategyName: "Luck B", outSample: metrics({ trades: 15, avgR: 0.3 }) }),
    ];
    const list = nearMisses(rows, 10);
    expect(list.map((m) => m.name)).toEqual(["Luck B", "Luck A", "Unseen fail"]);
    expect(list[1]!.reason).toBe("t-statistic 0.96 is below the 1.98 required after 583 experiments");
    expect(list[1]!.changes).toBe("target 2 -> 2.57");
    expect(list[1]!.stageLabel).toBe("Could be luck");
  });
});

describe("searchStats", () => {
  it("counts where ideas stop, in the lab's order, and by source", () => {
    const s = searchStats(
      [
        { stage: "history_edge", origin: "mutation", n: 90 },
        { stage: "luck", origin: "mutation", n: 4 },
        { stage: "passed", origin: "llm", n: 1 },
        { stage: "history_trades", origin: "llm", n: 5 },
        { stage: null, origin: "mutation", n: 2 },
      ],
      30,
      c
    );
    expect(s.experiments).toBe(102);
    expect(s.passed).toBe(1);
    expect(s.stages.map((x) => x.key).slice(0, 3)).toEqual(["invalid", "history_trades", "history_edge"]);
    expect(s.stages.find((x) => x.key === "unknown")?.n).toBe(2);
    expect(s.origins).toEqual([
      { origin: "mutation", tested: 96, passed: 0 },
      { origin: "llm", tested: 6, passed: 1 },
    ]);
    expect(s.requiredT).toBeCloseTo(requiredTStat(c.minTStat, 102), 10);
  });
});

describe("summarize", () => {
  const search = searchStats([{ stage: "history_edge", origin: "mutation", n: 2000 }, { stage: "luck", origin: "mutation", n: 4 }], 300, c);
  const steps = { live: { found: none, passed: none }, history: { found: none, passed: none } };
  const say = (list: ContenderInput[], misses = nearMisses([experiment({})], 5)) =>
    summarize({ contenders: contenders(list, c, 2004, 3), nearMisses: misses, search, steps });

  it("does not call a strategy past the outcomes needed 'N of 20'", () => {
    const s = say([input({ id: "a", name: "Old seed", forward: forward(22, -0.3), probPositive: 0.2 })]);
    expect(s.lines.join(" ")).toContain("Old seed has the most, 22, averaging −0.30R");
  });

  it("says there is no edge when nothing has shown one, however close a backtest came", () => {
    const s = say([input({ id: "a", forward: forward(4, 0.5), probPositive: 0.6 })]);
    expect(s.level).toBe("none");
    expect(s.headline).toBe("No edge yet");
    // The near miss is reported, but not called a lead.
    expect(s.lines.join(" ")).toContain("The furthest any idea got: S");
    expect(s.lines.join(" ")).toContain('Most stop at "did not make money on past data" (100%)');
    expect(s.lines.join(" ")).toContain("the furthest along has 4 of the 20 outcomes needed");
  });

  it("names a strategy that passed its backtest before any near miss", () => {
    const s = say([input({ id: "p", name: "Fade short", origin: "mutation", backtest: summary(), forward: forward(3, 0.1) })]);
    expect(s.level).toBe("none");
    expect(s.lines[0]).toBe("Fade short passed its backtest, +0.20R a trade on unseen data, and is forward-testing: 3 of the 20 live outcomes it needs so far.");
  });

  it("calls a lead only on forward results", () => {
    expect(say([input({ id: "a", name: "Pullback", forward: forward(12, 0.2), probPositive: 0.6 })]).level).toBe("leads");
  });

  it("calls it close when a strategy meets two of the three conditions", () => {
    const s = say([input({ id: "a", name: "Pullback", forward: forward(21, 0.15), probPositive: 0.6 })]);
    expect(s.level).toBe("close");
    expect(s.headline).toBe("Getting close: Pullback");
    expect(s.lines[0]).toContain("It meets 2 of the 3 conditions");
  });

  it("reports trading only when a strategy is cleared for real money", () => {
    const list = contenders([input({ id: "a", name: "Pullback", status: "live", forward: forward(30, 0.2), probPositive: 0.8 })], c, 2004, 3);
    const s = summarize({ contenders: list, nearMisses: [], search, steps, production: [{ id: "a", cleared: true, reason: "History +0.16R" }] });
    expect(s.level).toBe("trading");
    expect(s.headline).toBe("Cleared for real money: 1 strategy");
    expect(s.lines[0]).toBe("Pullback has made +0.20R a trade over 30 forward outcomes, with a 80% chance it is profitable.");
  });

  it("does not call a promoted strategy trading when it is not cleared for real money", () => {
    const list = contenders([input({ id: "a", name: "Momentum short", status: "live", forward: forward(29, 0.43), probPositive: 0.8 })], c, 2004, 3);
    const why = "Fails on its history: In-sample average -0.14R is below 0.1R";
    const s = summarize({ contenders: list, nearMisses: [], search, steps, production: [{ id: "a", cleared: false, reason: why }] });
    expect(s.level).toBe("close");
    expect(s.headline).toBe("Promoted, not cleared for real money: Momentum short");
    expect(s.lines[0]).toContain(`Real orders need more: ${why}.`);
    // Without a verdict it is not assumed to be cleared either.
    expect(summarize({ contenders: list, nearMisses: [], search, steps }).level).toBe("close");
  });

  it("says what the opportunities themselves made, once there are enough", () => {
    const found = { n: 2905, wins: 850, sumR: -238, sumR2: 3000 };
    const passed = { n: 119, wins: 32, sumR: -34, sumR2: 150 };
    const s = summarize({
      contenders: [],
      nearMisses: [],
      search,
      steps: { live: { found: none, passed: none }, history: { found, passed } },
    });
    expect(s.lines.at(-1)).toBe(
      "Taking every opportunity the scouts found would have made −0.08R each over 2,905 cases; the 119 the classifier passed, −0.29R each."
    );
  });
});

describe("gradeGate", () => {
  const opts = { evidence: 8, scale: 0.15, minCases: 30 };
  // A win is +2R, a loss -1R.
  const cases = (n: number, winRate: number, pass: boolean) =>
    Array.from({ length: n }, (_, i) => ({ pass, r: i < Math.round(n * winRate) ? 2 : -1 }));

  it("finds a classifier that chooses against itself", () => {
    const g = gradeGate([...cases(150, 0.2, true), ...cases(3000, 0.33, false)], opts);
    expect(g.finding).toBe("picks_worse");
    expect(g.passedAvgR).toBeCloseTo(-0.4, 10);
    expect(g.evidenceWorse).toBeGreaterThanOrEqual(8);
    expect(gateSentence(g)).toContain("choosing against itself");
  });

  it("finds one that chooses well", () => {
    const g = gradeGate([...cases(300, 0.5, true), ...cases(3000, 0.3, false)], opts);
    expect(g.finding).toBe("picks_better");
  });

  it("claims nothing on a difference chance explains, or on too few cases", () => {
    expect(gradeGate([...cases(150, 0.34, true), ...cases(3000, 0.33, false)], opts).finding).toBe("unclear");
    expect(gradeGate([...cases(10, 0, true), ...cases(3000, 0.5, false)], opts).finding).toBe("too_few");
    expect(gateSentence(gradeGate([...cases(10, 0, true)], opts))).toBeNull();
  });

  it("is judged on choosing, not on trading less", () => {
    // Everything loses; a gate that passes a random few does not look skilled.
    const g = gradeGate([...cases(100, 0.3, true), ...cases(3000, 0.3, false)], opts);
    expect(g.finding).toBe("unclear");
  });
});

describe("compareNoise", () => {
  const opts = { evidence: 8, scale: 0.15, minCases: 30 };
  const rows = (n: number, real: (i: number) => number, noise: (i: number) => number) =>
    Array.from({ length: n }, (_, i) => ({ realT: real(i), noiseT: noise(i), realStage: i % 3 ? "history_edge" : "unseen_edge", noiseStage: "history_edge" }));
  const wobble = (i: number) => ((i * 37) % 11) / 5 - 1; // spread from -1 to 1

  it("finds ideas that do better on the real prices", () => {
    const c = compareNoise(rows(200, (i) => 0.6 + wobble(i), (i) => wobble(i * 3)), opts);
    expect(c.finding).toBe("real_better");
    expect(c.realProfitable).toBeCloseTo(67 / 200, 10);
    expect(c.noiseProfitable).toBe(0);
    expect(noiseSentence(c)).toContain("finding real structure");
  });

  it("claims nothing when the real prices do no better", () => {
    const c = compareNoise(rows(200, (i) => wobble(i), (i) => wobble(i * 7)), opts);
    expect(c.finding).toBe("unclear");
    expect(noiseSentence(c)).toContain("nothing it has tried shows structure beyond chance");
    expect(compareNoise(rows(10, () => 3, () => 0), opts).finding).toBe("too_few");
  });
});

describe("fmtR", () => {
  it("signs results the way the console does", () => {
    expect(fmtR(0.1)).toBe("+0.10R");
    expect(fmtR(-0.25)).toBe("−0.25R");
    expect(fmtR(0.001)).toBe("0.00R");
  });
});

// ---------------------------------------------------------------------------

describe("journal: what the edge view reads", () => {
  const dir = mkdtempSync(join(tmpdir(), "market-ai-edge-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("labels experiments recorded before stages were, from the reason written then", () => {
    const path = join(dir, "old.db");
    const db = openDb(path);
    const insert = db.query("INSERT INTO experiments (t, strategy_id, strategy_name, origin, symbol, verdict, notes) VALUES (?, 's', 'S', 'mutation', 'NQ', ?, ?)");
    const notes: [string, string][] = [
      ["fail", "Only 12 in-sample trades (need 30) | only MBT"],
      ["fail", "In-sample average 0.02R is below 0.1R"],
      ["fail", "In-sample profit factor 1.05 is below 1.15"],
      ["fail", "Average hold of 1.4 bars is too short; this would be scalping"],
      ["fail", "Only 4 out-of-sample trades (need 12)"],
      ["fail", "Did not hold up out of sample: -0.10R against 0.20R in sample"],
      ["fail", "Out-of-sample profit factor 1.00 is below 1.05"],
      ["fail", "t-statistic 0.96 is below the 1.98 required after 583 experiments"],
      ["fail", "Passed the tests, but is no better than the variants of this idea already in play"],
      ["invalid", 'entry: Unknown operator "=="'],
      ["pass", "0.30R in sample, 0.20R out of sample over 80 trades (t = 2.40)"],
    ];
    notes.forEach(([verdict, note], i) => insert.run(NOW + i, verdict, note));
    db.exec("UPDATE experiments SET stage = NULL");
    db.close();

    const again = openDb(path);
    const stages = again.query<{ stage: string }, []>("SELECT stage FROM experiments ORDER BY t").all().map((r) => r.stage);
    expect(stages).toEqual([
      "history_trades", "history_edge", "history_edge", "hold", "unseen_trades",
      "unseen_edge", "unseen_edge", "luck", "crowded", "invalid", "passed",
    ]);
    again.close();
  });

  it("counts variations of an idea by its lineage, and what reached each step", () => {
    const clock = new SimClock(NOW);
    const journal = new Journal(openDb(":memory:"), clock);
    const exp = (strategyId: string, verdict: string, stage: string) =>
      journal.insertExperiment({ strategyId, strategyName: strategyId, origin: "mutation", symbol: "NQ", inSample: null, outSample: null, verdict, stage, notes: "" });
    exp("user-vwap-i1", "fail", "history_edge");
    exp("user-vwap-i1-va1", "fail", "luck");
    exp("user-vwap-i1-vb2", "pass", "passed");
    exp("user-vwap-i10-va1", "fail", "luck"); // another idea whose id shares a prefix
    expect(journal.variationsOf("user-vwap-i1")).toEqual({ tested: 2, passed: 1 });
    expect(journal.experimentsAt(["luck"], 10).map((e) => e.strategyId)).toEqual(["user-vwap-i10-va1", "user-vwap-i1-va1"]);
    expect(journal.experimentCount(NOW + 1)).toBe(0);

    const cand = (over: Partial<Candidate>, stage: "jev" | "llm" | "executed", action: "skipped" | "traded", r: number, gate: 0 | 1, llm?: "take" | "skip") => {
      const id = journal.insertCandidate(
        { t: NOW, symbol: "NQ", strategyId: "s", strategyName: "S", side: "long", entry: 1, stop: 0, target: 2, riskTicks: 4, targetR: 2, regime: "ranging", session: "rth_open", features: {}, plan: {}, ...over },
        { stage, action }
      );
      journal.updateCandidate(id, { gatePass: gate === 1, llmDecision: llm ?? null, outcome: r > 0 ? "win" : "loss", outcomeR: r, outcomeT: NOW + 1 });
    };
    cand({}, "jev", "skipped", -1, 0);
    cand({}, "llm", "skipped", 2, 1, "skip");
    cand({}, "executed", "traded", 1, 1, "take");
    const steps = journal.stepOutcomes("m");
    expect(steps.live.found).toEqual({ n: 3, wins: 2, sumR: 2, sumR2: 6 });
    expect(steps.live.passed.n).toBe(2);
    expect(steps.live.taken).toEqual({ n: 1, wins: 1, sumR: 1, sumR2: 1 });
    expect(steps.live.traded.n).toBe(1);
    expect(steps.history.found.n).toBe(0);
  });
});
