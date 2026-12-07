import { beforeEach, describe, expect, it } from "bun:test";
import { SimClock } from "../core/clock";
import { seededRng, type Rng } from "../core/random";
import { openDb, type Db } from "../storage/db";
import {
  evidenceAbove,
  ModelArena,
  sampleBeta,
  valueOf,
  type ArenaOptions,
  type CaseKind,
} from "./arena";

const NOW = Date.parse("2026-09-29T15:00:00Z");
const A = "lab/premium";
const B = "lab/standard";
const C = "lab/budget";
const COST: Record<string, number> = { [A]: 0.04, [B]: 0.017, [C]: 0.003 };

let db: Db;
let clock: SimClock;

beforeEach(() => {
  db = openDb(":memory:");
  clock = new SimClock(NOW);
});

const arena = (models = [A, B, C], opts: Partial<ArenaOptions> = {}) =>
  new ModelArena(db, clock, { entry: models, review: models }, opts);

/** Record one graded entry decision. */
function play(
  a: ModelArena,
  model: string,
  caseId: number,
  take: boolean,
  outcomeR: number,
  kind: CaseKind = "live"
) {
  a.record({
    role: "entry",
    model,
    caseKind: kind,
    caseId,
    t: clock.now(),
    decision: take ? "take" : "skip",
    costUsd: COST[model] ?? 0.01,
    latencyMs: 4000,
    acted: false,
    outcomeR,
  });
}

/** Outcomes like a real strategy: 40% winners at +2R, the rest at -1.05R. */
const outcome = (rng: Rng) => (rng() < 0.4 ? 2 : -1.05);

/**
 * A model with skill s takes winners more often and losers less often.
 * Skill 0 is a coin flip; each 0.1 of skill is worth about 0.07R a decision.
 */
const decides = (rng: Rng, skill: number, r: number) =>
  rng() < (r > 0 ? 0.5 + skill / 2 : 0.5 - skill / 2);

describe("valueOf", () => {
  it("values a trade decision by the outcome if taken, and nothing if skipped", () => {
    expect(valueOf("entry", "take", 2, null)).toBe(2);
    expect(valueOf("entry", "take", -1.05, null)).toBe(-1.05);
    expect(valueOf("entry", "skip", 2, null)).toBe(0);
    expect(valueOf("entry", "skip", -1.05, null)).toBe(0);
  });

  it("values an early exit by what it saved or gave up against holding", () => {
    // up 0.5R, exits, and the trade went on to stop out: saved 1.55R
    expect(valueOf("review", "exit", -1.05, 0.5)).toBeCloseTo(1.55, 10);
    // up 0.5R, exits, and the trade went on to its 2R target: gave up 1.5R
    expect(valueOf("review", "exit", 2, 0.5)).toBeCloseTo(-1.5, 10);
    expect(valueOf("review", "hold", 2, 0.5)).toBe(0);
    expect(valueOf("review", "tighten", -1.05, 0.5)).toBe(0);
  });
});

describe("recording and grading", () => {
  it("holds a decision until the outcome is known, then grades it", () => {
    const a = arena();
    for (const [model, decision] of [[A, "take"], [B, "skip"]] as const) {
      a.record({
        role: "entry", model, caseKind: "live", caseId: 7, t: NOW,
        decision, costUsd: 0.04, latencyMs: 3000, acted: model === A,
      });
    }
    expect(a.stats("entry").find((s) => s.model === A)).toMatchObject({ graded: 0, pending: 1 });

    expect(a.grade("entry", "live", 7, 2)).toBe(2);
    const stats = a.stats("entry");
    expect(stats.find((s) => s.model === A)).toMatchObject({ graded: 1, pending: 0, value: 2, acts: 1 });
    expect(stats.find((s) => s.model === B)).toMatchObject({ graded: 1, value: 0, acts: 0 });
    // grading again changes nothing
    expect(a.grade("entry", "live", 7, -1)).toBe(0);
    expect(a.stats("entry").find((s) => s.model === A)?.value).toBe(2);
  });

  it("records one answer per model per question", () => {
    const a = arena();
    play(a, A, 1, true, 2);
    play(a, A, 1, false, 2);
    expect(a.stats("entry").find((s) => s.model === A)).toMatchObject({ graded: 1, value: 2 });
    expect(a.has("entry", A, "live", 1)).toBe(true);
    expect(a.has("entry", B, "live", 1)).toBe(false);
  });

  it("keeps live and replayed history apart in the counts", () => {
    const a = arena();
    play(a, A, 1, true, 2, "live");
    play(a, A, 1, true, -1.05, "history");
    play(a, A, 2, false, 2, "history");
    expect(a.stats("entry").find((s) => s.model === A)).toMatchObject({
      graded: 3, live: 1, history: 2,
    });
  });

  it("grades reviews against what holding would have returned", () => {
    const a = arena();
    a.record({
      role: "review", model: A, caseKind: "live", caseId: 3, seq: 6, t: NOW,
      decision: "exit", baselineR: 0.4, costUsd: 0.006, latencyMs: 2000, acted: true,
    });
    a.record({
      role: "review", model: B, caseKind: "live", caseId: 3, seq: 6, t: NOW,
      decision: "hold", baselineR: 0.4, costUsd: 0.003, latencyMs: 2000, acted: false,
    });
    a.grade("review", "live", 3, -1.05);
    const s = a.stats("review");
    expect(s.find((x) => x.model === A)?.value).toBeCloseTo(1.45, 10);
    expect(s.find((x) => x.model === B)?.value).toBe(0);
  });

  it("reports what taking every trade would have returned, as the bar to beat", () => {
    const a = arena();
    [2, -1.05, 2, -1.05].forEach((r, i) => play(a, A, i, r > 0, r));
    const s = a.stats("entry").find((x) => x.model === A)!;
    expect(s.baseline).toBeCloseTo((2 - 1.05 + 2 - 1.05) / 4, 10);
    expect(s.value).toBeCloseTo(1, 10); // took only the winners
    expect(s.avgActR).toBe(2);
    expect(s.actRate).toBe(0.5);
  });
});

describe("paired comparison", () => {
  it("compares only on cases both models answered", () => {
    const a = arena();
    play(a, A, 1, true, 2);
    play(a, B, 1, false, 2);
    play(a, A, 2, true, 2); // B never saw case 2
    const c = a.compare("entry", A, B);
    expect(c.n).toBe(1);
    expect(c.diff).toBeCloseTo(2 - (0.04 - 0.017) / 120, 10);
  });

  it("gains its power from agreement: only the disagreements are noise", () => {
    // Both pairs differ by the same amount on average. One pair agrees on
    // 90% of cases; the other decides independently.
    const close = arena([A, B]);
    const apart = new ModelArena(openDb(":memory:"), clock, { entry: [A, B], review: [] });
    const rng = seededRng(21);
    for (let i = 0; i < 300; i++) {
      const r = outcome(rng);
      const shared = decides(rng, 0.1, r);
      // A corrects a tenth of the shared answers toward the right one
      const fix = rng() < 0.1;
      play(close, A, i, fix ? r > 0 : shared, r);
      play(close, B, i, shared, r);
      play(apart, A, i, decides(rng, 0.2, r), r);
      play(apart, B, i, decides(rng, 0.1, r), r);
    }
    const c = close.compare("entry", A, B);
    const d = apart.compare("entry", A, B);
    expect(c.disagreement).toBeLessThan(0.1);
    expect(d.disagreement).toBeGreaterThan(0.4);
    expect(c.sd).toBeLessThan(d.sd / 2);
    expect(c.evidenceBetter).toBeGreaterThan(8);
    expect(d.evidenceBetter).toBeLessThan(8);
  });

  it("calls identical decisions a tie, apart from cost", () => {
    const a = arena();
    for (let i = 0; i < 50; i++) {
      play(a, A, i, i % 2 === 0, i % 2 === 0 ? 2 : -1.05);
      play(a, B, i, i % 2 === 0, i % 2 === 0 ? 2 : -1.05);
    }
    const c = a.compare("entry", B, A);
    expect(c.diff).toBeCloseTo((0.04 - 0.017) / 120, 10);
    expect(c.disagreement).toBe(0);
    // strong evidence it is no worse; none that it decides better
    expect(c.evidenceNotWorse).toBeGreaterThan(100);
    expect(c.evidenceBetter).toBeLessThan(1);
  });
});

describe("evidenceAbove", () => {
  it("is neutral without data and never favors the wrong direction", () => {
    expect(evidenceAbove(5, 1, 1, 0, 0.15)).toBe(1);
    expect(evidenceAbove(-0.3, 1, 200, 0, 0.15)).toBeLessThan(0.01);
    expect(evidenceAbove(0, 1, 200, 0, 0.15)).toBeLessThanOrEqual(1);
  });

  it("grows with the size of the effect and the number of cases", () => {
    expect(evidenceAbove(0.2, 1, 400, 0, 0.15)).toBeGreaterThan(
      evidenceAbove(0.1, 1, 400, 0, 0.15)
    );
    expect(evidenceAbove(0.2, 1, 400, 0, 0.15)).toBeGreaterThan(
      evidenceAbove(0.2, 1, 100, 0, 0.15)
    );
  });

  it("asks for about 2.8 standard errors before giving odds of 8", () => {
    // mean / (sd / sqrt(n)) is the number of standard errors
    const at = (z: number, n: number) => evidenceAbove(z / Math.sqrt(n), 1, n, 0, 0.15);
    for (const n of [100, 400, 1600]) {
      expect(at(2.4, n)).toBeLessThan(8);
      expect(at(3.1, n)).toBeGreaterThan(8);
    }
  });

  it("keeps its promise under repeated checking", () => {
    // Two identical models, checked after every case for 1,000 cases. The
    // odds may reach 8 in at most 1 run in 8.
    const rng = seededRng(77);
    const runs = 400;
    let crossed = 0;
    for (let run = 0; run < runs; run++) {
      let sum = 0;
      let sumSq = 0;
      for (let n = 1; n <= 1000; n++) {
        const d = outcome(rng) * (rng() < 0.5 ? 1 : 0) - outcome(rng) * (rng() < 0.5 ? 1 : 0);
        sum += d;
        sumSq += d * d;
        if (n < 40) continue;
        const mean = sum / n;
        const sd = Math.sqrt(Math.max(sumSq / n - mean * mean, 0));
        if (evidenceAbove(mean, sd, n, 0, 0.15) >= 8) {
          crossed++;
          break;
        }
      }
    }
    expect(crossed / runs).toBeLessThan(1 / 8);
  });
});

describe("choosing the champion", () => {
  it("starts on the configured model and says it is unmeasured", () => {
    const a = arena();
    expect(a.champion("entry")).toBe(A);
    expect(a.championInfo("entry")).toMatchObject({ measured: false });
    expect(a.championInfo("entry").reason).toContain("not because it was measured");
    expect(a.championInfo("entry").reason).toContain("0 of the 40");
    expect(a.review("entry")).toBeNull();
  });

  it("says when a model is still in use because the evidence supports it", () => {
    const a = arena([A, B]);
    const rng = seededRng(2);
    for (let i = 0; i < 60; i++) {
      const r = outcome(rng);
      play(a, A, i, decides(rng, 0.2, r), r);
      play(a, B, i, decides(rng, 0.2, r), r);
    }
    expect(a.review("entry")).toBeNull();
    const info = a.championInfo("entry");
    expect(info).toMatchObject({ model: A, measured: true });
    expect(info.reason).toContain("Kept after measurement");
    expect(info.reason).toContain("60 graded decisions");
  });

  it("does not judge before there is enough evidence", () => {
    const a = arena([A, B]);
    // B looks far better, on 20 cases
    for (let i = 0; i < 20; i++) {
      const r = i % 2 === 0 ? 2 : -1.05;
      play(a, A, i, r < 0, r);
      play(a, B, i, r > 0, r);
    }
    expect(a.review("entry")).toBeNull();
    expect(a.champion("entry")).toBe(A);
  });

  it("promotes a model that is measurably better, and says why", () => {
    const a = arena([A, B]);
    const rng = seededRng(11);
    for (let i = 0; i < 250; i++) {
      const r = outcome(rng);
      play(a, A, i, decides(rng, 0, r), r);
      play(a, B, i, decides(rng, 0.5, r), r);
    }
    const change = a.review("entry");
    expect(change).toMatchObject({ from: A, to: B });
    expect(change!.reason).toContain("more per decision");
    expect(change!.reason).toContain("250 shared cases");
    expect(change!.reason).toMatch(/The evidence favors it [\d,a-z ]+ to 1/);
    expect(a.champion("entry")).toBe(B);
    expect(a.championInfo("entry").measured).toBe(true);
    expect(a.changes()).toHaveLength(1);
  });

  it("moves to a cheaper model only when it is shown to decide as well", () => {
    const a = arena([A, B]);
    // B makes the same decisions as A at under half the cost
    for (let i = 0; i < 60; i++) {
      const r = i % 5 < 2 ? 2 : -1.05;
      play(a, A, i, i % 3 !== 0, r);
      play(a, B, i, i % 3 !== 0, r);
    }
    // 60 shared cases is enough to judge, not enough to call them equal
    expect(a.review("entry")).toBeNull();

    for (let i = 60; i < 100; i++) {
      const r = i % 5 < 2 ? 2 : -1.05;
      play(a, A, i, i % 3 !== 0, r);
      play(a, B, i, i % 3 !== 0, r);
    }
    const change = a.review("entry");
    expect(change).toMatchObject({ from: A, to: B });
    expect(change!.reason).toContain("decided as well as");
    expect(change!.reason).toContain("$0.0170");
  });

  it("does not move to a cheaper model that decides worse", () => {
    const a = arena([A, C]);
    const rng = seededRng(5);
    for (let i = 0; i < 200; i++) {
      const r = outcome(rng);
      play(a, A, i, decides(rng, 0.4, r), r);
      play(a, C, i, decides(rng, 0, r), r);
    }
    expect(a.review("entry")).toBeNull();
    expect(a.champion("entry")).toBe(A);
  });

  it("measures 'as good' against the best model, so quality cannot erode step by step", () => {
    // Each model is 0.03R a decision worse than the one before, which is
    // inside the 0.05R margin. If each step were judged against the current
    // champion, the system could walk A -> B -> C, ending 0.06R worse than
    // it began. Judged against the best, it stops at B.
    const a = arena([A, B, C]);
    const step = (i: number, h: number) => i % 100 === h || i % 100 === h + 30 || i % 100 === h + 60;
    const run = (from: number, to: number, reviewing: boolean) => {
      for (let i = from; i < to; i++) {
        const win = i % 2 === 0;
        const r = win ? 2 : -1;
        const base = win || i % 10 === 1;
        play(a, A, i, base, r);
        play(a, B, i, base || step(i, 3), r);
        play(a, C, i, base || step(i, 3) || step(i, 7), r);
        if (reviewing && i % 20 === 0) a.review("entry");
      }
    };

    run(0, 1000, false);
    expect(a.compare("entry", B, A).diff).toBeCloseTo(-0.03, 2);
    expect(a.compare("entry", C, B).diff).toBeCloseTo(-0.03, 2);
    expect(a.compare("entry", C, A).diff).toBeCloseTo(-0.06, 2);
    // Taken one step at a time, each would pass:
    expect(a.compare("entry", B, A).evidenceNotWorse).toBeGreaterThan(8);
    expect(a.compare("entry", C, B).evidenceNotWorse).toBeGreaterThan(8);
    // but C is not as good as the best:
    expect(a.compare("entry", C, A).evidenceNotWorse).toBeLessThan(1);

    expect(a.review("entry")).toMatchObject({ from: A, to: B });

    run(1000, 2000, true);
    expect(a.review("entry")).toBeNull();
    expect(a.champion("entry")).toBe(B);
    expect(a.changes()).toHaveLength(1);
  });

  it("counts the model's own cost against it", () => {
    // Make 1R worth $1 so that cost is large next to the results.
    const a = arena([A, C], { riskUsd: 1, marginR: 0.001 });
    for (let i = 0; i < 300; i++) {
      const r = i % 2 === 0 ? 0.05 : -0.05;
      play(a, A, i, r > 0, r); // better decisions: +0.025R, costing 0.04R
      play(a, C, i, true, r); //  worse decisions:  0.000R, costing 0.003R
    }
    const s = a.stats("entry");
    expect(s.find((x) => x.model === A)!.value).toBeGreaterThan(
      s.find((x) => x.model === C)!.value
    );
    expect(s.find((x) => x.model === A)!.netValue).toBeLessThan(
      s.find((x) => x.model === C)!.netValue
    );
    expect(a.review("entry")).toMatchObject({ to: C });
  });
});

// These run thousands of simulated cases.
const SLOW = 120_000;

describe("behavior under noise", () => {
  /** Run an arena over `cases`, reviewing every 10, and return the champion changes. */
  function simulate(seed: number, skills: Record<string, number>, cases: number) {
    const local = new ModelArena(
      openDb(":memory:"),
      clock,
      { entry: Object.keys(skills), review: [] }
    );
    const rng = seededRng(seed);
    let firstSwitchAt: number | null = null;
    for (let i = 0; i < cases; i++) {
      const r = outcome(rng);
      for (const [model, skill] of Object.entries(skills)) {
        play(local, model, i, decides(rng, skill, r), r);
      }
      if (i % 20 === 19 && local.review("entry") && firstSwitchAt === null) firstSwitchAt = i + 1;
    }
    return { arena: local, changes: local.changes().length, firstSwitchAt };
  }

  it("does not flip between models that are equally good", () => {
    // Same price, same skill: any change of champion is a false alarm. The
    // evidence is checked 30 times in each run.
    let runsWithChange = 0;
    const runs = 60;
    for (let seed = 1; seed <= runs; seed++) {
      if (simulate(seed, { "x/one": 0.2, "x/two": 0.2 }, 600).changes > 0) runsWithChange++;
    }
    expect(runsWithChange / runs).toBeLessThan(1 / 8);
  }, SLOW);

  it("does not promote a worse model", () => {
    let promoted = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const r = simulate(seed, { "x/good": 0.3, "x/poor": 0.1 }, 600);
      if (r.arena.champion("entry") === "x/poor") promoted++;
    }
    expect(promoted).toBe(0);
  }, SLOW);

  it("finds a better model, given enough cases", () => {
    // These models decide independently, the hardest case. The gap between
    // them is worth about 0.2R a decision.
    let found = 0;
    const at: number[] = [];
    const runs = 40;
    for (let seed = 1; seed <= runs; seed++) {
      const r = simulate(seed, { "x/poor": 0.05, "x/good": 0.35 }, 1000);
      if (r.arena.champion("entry") === "x/good") {
        found++;
        at.push(r.firstSwitchAt as number);
      }
    }
    expect(found / runs).toBeGreaterThan(0.9);
    const median = at.sort((x, y) => x - y)[Math.floor(at.length / 2)] as number;
    expect(median).toBeLessThanOrEqual(500);
  }, SLOW);

  it("prefers the cheaper of two equally skilled models, given enough cases", () => {
    let cheaper = 0;
    const runs = 30;
    for (let seed = 1; seed <= runs; seed++) {
      const local = new ModelArena(openDb(":memory:"), clock, { entry: [A, C], review: [] });
      const rng = seededRng(seed);
      // Equal skill shows up as mostly identical answers.
      for (let i = 0; i < 1500; i++) {
        const r = outcome(rng);
        const shared = decides(rng, 0.3, r);
        play(local, A, i, rng() < 0.05 ? !shared : shared, r);
        play(local, C, i, rng() < 0.05 ? !shared : shared, r);
        if (i % 50 === 49) local.review("entry");
      }
      if (local.champion("entry") === C) cheaper++;
    }
    expect(cheaper / runs).toBeGreaterThan(0.6);
  }, SLOW);
});

describe("benching", () => {
  it("stops asking a model that is clearly behind, but keeps sampling it", () => {
    const a = arena([A, B, C]);
    const rng = seededRng(3);
    for (let i = 0; i < 150; i++) {
      const r = outcome(rng);
      play(a, A, i, decides(rng, 0.5, r), r);
      play(a, B, i, decides(rng, 0.5, r), r);
      play(a, C, i, decides(rng, -0.5, r), r); // reliably wrong
    }
    a.review("entry");
    expect(a.status("entry", C)).toBe("benched");
    expect(a.status("entry", B)).not.toBe("benched");

    const ask = seededRng(9);
    let asked = 0;
    for (let i = 0; i < 1000; i++) if (a.shouldAsk("entry", C, ask)) asked++;
    expect(asked).toBeGreaterThan(150);
    expect(asked).toBeLessThan(250);
    expect(a.shouldAsk("entry", A, ask)).toBe(true);
  });

  it("never benches the champion", () => {
    const a = arena([A, B]);
    const rng = seededRng(3);
    for (let i = 0; i < 30; i++) {
      const r = outcome(rng);
      play(a, A, i, decides(rng, -0.5, r), r);
      play(a, B, i, decides(rng, 0.5, r), r);
    }
    a.review("entry"); // too few cases to switch
    expect(a.status("entry", A)).toBe("champion");
  });

  it("falls back to the best-measured other model", () => {
    const a = arena([A, B, C]);
    const rng = seededRng(4);
    for (let i = 0; i < 60; i++) {
      const r = outcome(rng);
      play(a, A, i, decides(rng, 0.3, r), r);
      play(a, B, i, decides(rng, 0.4, r), r);
      play(a, C, i, decides(rng, -0.3, r), r);
    }
    expect(a.runnerUp("entry")).toBe(B);
    expect(a.runnerUp("entry", [B])).toBe(C);
    expect(arena([A]).runnerUp("entry")).toBeNull();
  });

  it("falls back in configured order until models have been measured", () => {
    const a = arena([A, B, C]);
    expect(a.runnerUp("entry")).toBe(B);
    // a few lucky results for C are not a measurement
    for (let i = 0; i < 10; i++) {
      play(a, B, i, true, -1.05);
      play(a, C, i, true, 2);
    }
    expect(a.runnerUp("entry")).toBe(B);
  });
});

describe("persistence", () => {
  it("keeps the champion across a restart", () => {
    const a = arena([A, B]);
    const rng = seededRng(11);
    for (let i = 0; i < 120; i++) {
      const r = outcome(rng);
      play(a, A, i, decides(rng, 0, r), r);
      play(a, B, i, decides(rng, 0.5, r), r);
    }
    a.review("entry");
    const restarted = arena([A, B]);
    expect(restarted.champion("entry")).toBe(B);
    expect(restarted.championInfo("entry").reason).toContain("more per decision");
  });

  it("drops a champion that is no longer configured", () => {
    const a = arena([A, B]);
    const rng = seededRng(11);
    for (let i = 0; i < 120; i++) {
      const r = outcome(rng);
      play(a, A, i, decides(rng, 0, r), r);
      play(a, B, i, decides(rng, 0.5, r), r);
    }
    a.review("entry");
    expect(arena([A, C]).champion("entry")).toBe(A);
  });
});

describe("choosing who invents strategies", () => {
  const price = (m: string) => COST[m] ?? 1;

  function proposals(model: string, n: number, admitted: number) {
    for (let i = 0; i < n; i++) {
      db.query(
        `INSERT INTO experiments (t, strategy_id, strategy_name, origin, model, symbol, verdict)
         VALUES (?, ?, ?, 'llm', ?, 'MNQ', ?)`
      ).run(NOW, `${model}-${i}`, `idea ${i}`, model, i < admitted ? "pass" : "fail");
    }
    db.query(
      "INSERT INTO ai_calls (t, kind, model, purpose, cost, ok) VALUES (?, 'llm', ?, 'ideation', ?, 1)"
    ).run(NOW, model, price(model));
  }

  it("gives every model a first try, least expensive first", () => {
    const a = arena();
    const rng = seededRng(1);
    expect(a.pickIdeationModel([A, B, C], rng, price)).toBe(C);
    proposals(C, 4, 0);
    expect(a.pickIdeationModel([A, B, C], rng, price)).toBe(B);
    proposals(B, 4, 0);
    expect(a.pickIdeationModel([A, B, C], rng, price)).toBe(A);
  });

  it("comes to favor the model whose ideas survive testing", () => {
    const a = arena();
    proposals(A, 80, 16); // 20% survive
    proposals(B, 80, 1);
    proposals(C, 80, 1);
    const rng = seededRng(2);
    const picks: Record<string, number> = { [A]: 0, [B]: 0, [C]: 0 };
    for (let i = 0; i < 300; i++) picks[a.pickIdeationModel([A, B, C], rng, price)]!++;
    expect(picks[A]).toBeGreaterThan(270);
  });

  it("uses the cheaper model when the ideas are as good", () => {
    const a = arena();
    proposals(A, 200, 20);
    proposals(C, 200, 20);
    const rng = seededRng(2);
    let cheap = 0;
    for (let i = 0; i < 300; i++) if (a.pickIdeationModel([A, C], rng, price) === C) cheap++;
    expect(cheap).toBeGreaterThan(180);
  });

  it("keeps trying the others while little is known", () => {
    const a = arena();
    proposals(A, 4, 1);
    proposals(B, 4, 0);
    proposals(C, 4, 0);
    const rng = seededRng(2);
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) seen.add(a.pickIdeationModel([A, B, C], rng, price));
    expect(seen.size).toBe(3);
  });

  it("reports each model's record", () => {
    const a = arena();
    proposals(A, 10, 2);
    db.query(
      `INSERT INTO experiments (t, strategy_id, strategy_name, origin, model, symbol, verdict)
       VALUES (?, 'x', 'bad', 'llm', ?, '', 'invalid')`
    ).run(NOW, A);
    expect(a.ideationStats([A, B])).toEqual([
      { model: A, proposals: 11, invalid: 1, admitted: 2, admitRate: 2 / 11, calls: 1, avgCostUsd: 0.04 },
      { model: B, proposals: 0, invalid: 0, admitted: 0, admitRate: 0, calls: 0, avgCostUsd: 0 },
    ]);
  });
});

describe("sampleBeta", () => {
  it("has the right mean and stays in range", () => {
    const rng = seededRng(8);
    for (const [a, b] of [[1, 1], [3, 9], [20, 2], [0.5, 0.5]] as const) {
      let sum = 0;
      for (let i = 0; i < 4000; i++) {
        const x = sampleBeta(a, b, rng);
        expect(x).toBeGreaterThanOrEqual(0);
        expect(x).toBeLessThanOrEqual(1);
        sum += x;
      }
      expect(sum / 4000).toBeCloseTo(a / (a + b), 1);
    }
  });
});

describe("whether a model earns its place", () => {
  const SLOW = 30_000;
  const rules = (a: ModelArena, model: string) => {
    const s = a.stats("entry").find((m) => m.model === model);
    if (!s?.vsRules) throw new Error("no rule comparison");
    return s.vsRules;
  };

  it("measures a model against taking everything and taking nothing, after its cost", () => {
    const a = arena([A]);
    play(a, A, 1, true, 2);
    play(a, A, 2, false, -1.05);
    play(a, A, 3, true, -1.05);
    play(a, A, 4, false, 2);
    const { takeAll, takeNone } = rules(a, A);
    const costR = 0.04 / 120;

    // followed: 2, 0, -1.05, 0. Everything: 2, -1.05, -1.05, 2. Nothing: 0.
    expect(takeAll.n).toBe(4);
    expect(takeNone.diff).toBeCloseTo(0.95 / 4 - costR, 10);
    expect(takeAll.diff).toBeCloseTo((0.95 - 1.9) / 4 - costR, 10);
  });

  it("is not offered for position reviews", () => {
    const a = arena([A]);
    a.record({
      role: "review", model: A, caseKind: "live", caseId: 1, t: NOW, decision: "exit",
      costUsd: 0.01, latencyMs: 1000, acted: true, baselineR: 0.5, outcomeR: -1,
    });
    expect(a.stats("review")[0]?.vsRules).toBeNull();
  });

  it(
    "finds that a skilled model beats both rules",
    () => {
      const rng = seededRng(11);
      const a = arena([A]);
      for (let i = 1; i <= 600; i++) {
        const r = outcome(rng);
        play(a, A, i, decides(rng, 0.5, r), r);
      }
      const { takeAll, takeNone } = rules(a, A);
      expect(takeAll.evidenceBetter).toBeGreaterThan(8);
      expect(takeNone.evidenceBetter).toBeGreaterThan(8);
      expect(takeAll.evidenceWorse).toBeLessThan(1);
    },
    SLOW
  );

  it(
    "does not credit a model that decides by coin flip",
    () => {
      let credited = 0;
      for (let seed = 1; seed <= 40; seed++) {
        db = openDb(":memory:");
        const rng = seededRng(seed);
        const a = arena([A]);
        // opportunities with no edge, so neither rule is better than the other
        for (let i = 1; i <= 200; i++) {
          const r = rng() < 0.344 ? 2 : -1.05;
          play(a, A, i, rng() < 0.5, r);
        }
        const { takeAll, takeNone } = rules(a, A);
        if (Math.min(takeAll.evidenceBetter, takeNone.evidenceBetter) >= 8) credited++;
      }
      expect(credited).toBe(0);
    },
    SLOW
  );

  it(
    "finds that a model is worse than taking nothing when the opportunities lose money",
    () => {
      const rng = seededRng(5);
      const a = arena([A]);
      for (let i = 1; i <= 600; i++) {
        const r = rng() < 0.2 ? 2 : -1.05;
        play(a, A, i, rng() < 0.5, r);
      }
      expect(rules(a, A).takeNone.evidenceWorse).toBeGreaterThan(8);
    },
    SLOW
  );
});
