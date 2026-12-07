import { beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { EMPTY_METRICS, type Metrics } from "../backtest/metrics";
import { MemoryLedger, OpenRouterClient } from "../clients/openrouter";
import { SimClock } from "../core/clock";
import { loadConfig } from "../core/config";
import { getInstrument } from "../core/instruments";
import { Logger } from "../core/logger";
import type { Candidate, InstrumentSpec } from "../core/types";
import { Analyst } from "../intelligence/analyst";
import { generateBars } from "../market/synthetic";
import { openDb } from "../storage/db";
import { Journal } from "../storage/journal";
import type { StrategySpec } from "../strategies/dsl";
import { seedStrategies } from "../strategies/library";
import { Bandit } from "./bandit";
import {
  blockCount,
  DEFAULT_CRITERIA,
  EXPERIMENT_STAGES,
  judge,
  Lab,
  lineageOf,
  requiredTStat,
  timeBlocks,
  weightedTStat,
  type BacktestSummary,
  type LabCriteria,
} from "./lab";
import { computeMetrics } from "../backtest/metrics";
import { computeSnapshots, runBacktest } from "../backtest/engine";
import { Lessons } from "./lessons";

// These run whole research cycles, which on a busy machine take longer than
// Bun's 5 s default; the slowest already set their own, longer, limits.
setDefaultTimeout(30_000);

const NOW = Date.parse("2026-09-29T15:00:00Z");
const cfg = loadConfig({});
const log = new Logger(new SimClock(NOW), "error", true).scope("lab");

const metrics = (over: Partial<Metrics>): Metrics => ({ ...EMPTY_METRICS, ...over });

const summary = (over: {
  all?: Partial<Metrics>;
  inSample?: Partial<Metrics>;
  outSample?: Partial<Metrics>;
}): BacktestSummary => ({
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

describe("requiredTStat", () => {
  it("raises the bar as more experiments are run", () => {
    expect(requiredTStat(1.5, 0)).toBe(1.5);
    expect(requiredTStat(1.5, 100)).toBeCloseTo(1.5 + 0.25 * Math.log(2), 10);
    expect(requiredTStat(1.5, 5000)).toBeGreaterThan(requiredTStat(1.5, 500));
    expect(requiredTStat(1.5, 5000)).toBeLessThan(3);
  });
});

describe("judge", () => {
  const j = (s: BacktestSummary, experiments = 0) => judge(s, DEFAULT_CRITERIA, experiments, 3);

  it("passes a strategy that holds up in and out of sample", () => {
    const v = j(summary({}));
    expect(v.pass).toBe(true);
    expect(v.reason).toContain("out of sample");
  });

  it("rejects too few trades to mean anything", () => {
    expect(j(summary({ inSample: { trades: 12 } })).reason).toContain("in-sample trades");
    expect(j(summary({ outSample: { trades: 4 } })).reason).toContain("out-of-sample trades");
  });

  it("rejects a strategy that only worked in sample", () => {
    const v = j(summary({ outSample: { avgR: -0.1 } }));
    expect(v.pass).toBe(false);
    expect(v.reason).toContain("Did not hold up out of sample");
  });

  it("rejects weak in-sample results", () => {
    expect(j(summary({ inSample: { avgR: 0.02 } })).pass).toBe(false);
    expect(j(summary({ inSample: { profitFactor: 1.05 } })).pass).toBe(false);
    expect(j(summary({ outSample: { profitFactor: 1.0 } })).pass).toBe(false);
  });

  it("rejects scalping, however profitable it looks", () => {
    const v = j(summary({ all: { avgBarsHeld: 1.4, avgR: 0.9, tStat: 6 } }));
    expect(v.pass).toBe(false);
    expect(v.reason).toContain("scalping");
  });

  it("rejects a result that is not statistically distinguishable from luck", () => {
    expect(j(summary({ all: { tStat: 1.1 } })).reason).toContain("t-statistic");
  });

  it("names the stage each verdict stops at, in the order the lab tests", () => {
    const stage = (s: BacktestSummary) => j(s).stage;
    expect(stage(summary({}))).toBe("passed");
    expect(stage(summary({ inSample: { trades: 12 } }))).toBe("history_trades");
    expect(stage(summary({ inSample: { avgR: 0.02 } }))).toBe("history_edge");
    expect(stage(summary({ inSample: { profitFactor: 1.05 } }))).toBe("history_edge");
    expect(stage(summary({ all: { avgBarsHeld: 1.4 } }))).toBe("hold");
    expect(stage(summary({ outSample: { trades: 4 } }))).toBe("unseen_trades");
    expect(stage(summary({ outSample: { avgR: -0.1 } }))).toBe("unseen_edge");
    expect(stage(summary({ outSample: { profitFactor: 1.0 } }))).toBe("unseen_edge");
    expect(stage(summary({ all: { tStat: 1.1 } }))).toBe("luck");
    expect(stage({ ...summary({}), blocks: [{ trades: 20, avgR: 0.9 }, { trades: 20, avgR: -0.1 }, { trades: 20, avgR: -0.2 }, { trades: 20, avgR: 0.3 }] })).toBe("unstable");
    expect(stage({ ...summary({}), blocks: [{ trades: 20, avgR: 0.2 }, { trades: 20, avgR: -0.1 }, { trades: 20, avgR: 0.2 }, { trades: 20, avgR: 0.3 }] })).toBe("passed");
    // A stretch with no trades is not a profitable one.
    expect(stage({ ...summary({}), blocks: [{ trades: 0, avgR: 0 }, { trades: 0, avgR: 0 }, { trades: 20, avgR: 0.2 }, { trades: 20, avgR: 0.3 }] })).toBe("unstable");
    // Every stage has words for the console.
    const keys = EXPERIMENT_STAGES.map((x) => x.key);
    for (const k of ["passed", "history_trades", "history_edge", "hold", "unseen_trades", "unseen_edge", "unstable", "luck", "crowded", "invalid"]) {
      expect(keys).toContain(k as (typeof keys)[number]);
    }
  });

  it("gets stricter after many experiments", () => {
    const borderline = summary({ all: { tStat: 1.7 } });
    expect(j(borderline, 0).pass).toBe(true);
    const later = j(borderline, 2000);
    expect(later.pass).toBe(false);
    expect(later.reason).toContain("after 2000 experiments");
  });
});

// ---------------------------------------------------------------------------

function world(opts: { criteria?: Partial<LabCriteria>; ai?: OpenRouterClient; historyDays?: number } = {}) {
  const clock = new SimClock(NOW);
  const db = openDb(":memory:");
  const journal = new Journal(db, clock);
  const bandit = new Bandit(db, clock);
  const lessons = new Lessons(db, clock);
  const instruments = new Map<string, InstrumentSpec>([["NQ", getInstrument("NQ")]]);

  const lab = new Lab({
    journal,
    bandit,
    lessons,
    analyst: opts.ai ? new Analyst(opts.ai, cfg.ai) : null,
    instruments,
    clock,
    log,
    // Fewer tests a cycle than in production: these tests are about what the
    // lab does, not how many strategies it tries, and 32 a cycle is slow.
    config: { ...cfg.lab, aiIdeas: true, historyDays: opts.historyDays ?? 90, testsPerCycle: 8 },
    minAvgHoldBars: 3,
    backtestOptions: {},
    criteria: opts.criteria,
    aiAvailable: () => opts.ai !== undefined,
  });
  return { clock, journal, bandit, lessons, lab };
}

function loadHistory(journal: Journal, days = 60, seed = 3) {
  const bars = generateBars({
    symbol: "NQ",
    tf: "5m",
    from: NOW - days * 86_400_000,
    to: NOW,
    startPrice: 20000,
    tickSize: 0.25,
    barVol: 0.0006,
    seed,
  });
  // The micro reads its market's record; here the synthetic series stands as the one contract.
  journal.upsertBars("NQ", "5m", bars);
  journal.setRolls("NQ", [{ t: 0, from: null, to: "NQ", offset: 0 }]);
  return bars.length;
}

const seed = (journal: Journal, status: "shadow" | "live" = "shadow") => {
  for (const spec of seedStrategies()) {
    journal.upsertStrategy({ spec, status, origin: "seed" });
  }
};

/** Record forward (shadow) outcomes for a strategy. */
function outcomes(journal: Journal, strategyId: string, rs: number[]) {
  rs.forEach((r, i) => {
    const c: Candidate = {
      t: NOW - (rs.length - i) * 3_600_000,
      symbol: "NQ",
      strategyId,
      strategyName: strategyId,
      side: "long",
      entry: 1,
      stop: 0,
      target: 2,
      riskTicks: 80,
      targetR: 2,
      regime: "ranging",
      session: "rth_open",
      features: {},
      plan: {},
    };
    const id = journal.insertCandidate(c, { stage: "scout", action: "shadow" });
    journal.updateCandidate(id, {
      outcome: r > 0 ? "win" : "loss",
      outcomeR: r,
      outcomeT: c.t + 60_000,
    });
  });
}

describe("Lab.runCycle", () => {
  it("waits when there is not enough history", async () => {
    const { lab, journal } = world();
    seed(journal);
    const r = await lab.runCycle();
    expect(r.skipped).toContain("Not enough price history");
    expect(r.tested).toBe(0);
  });

  it("refreshes backtests for active strategies and records every experiment", async () => {
    const { lab, journal } = world();
    seed(journal);
    const bars = loadHistory(journal);
    expect(bars).toBeGreaterThan(10_000);

    const r = await lab.runCycle();
    expect(r.skipped).toBeNull();
    expect(r.evaluated).toBe(seedStrategies().length);
    expect(r.tested).toBeGreaterThan(0);

    const orb = journal.getStrategy("orb-long");
    const bt = orb?.backtest as BacktestSummary;
    expect(bt.symbols).toEqual(["NQ"]);
    expect(bt.inSample.trades + bt.outSample.trades).toBe(bt.all.trades);

    const experiments = journal.recentExperiments(50);
    expect(experiments.length).toBe(r.tested);
    expect(experiments.every((e) => e.origin === "mutation")).toBe(true);
    expect(experiments.every((e) => typeof e.notes === "string" && e.notes.length > 0)).toBe(true);
  });

  it("finds nothing to trade in random data", async () => {
    // The synthetic series has no exploitable structure. A search that
    // "discovers" strategies in it is fitting noise.
    const { lab, journal } = world();
    seed(journal);
    loadHistory(journal);

    let admitted = 0;
    let tested = 0;
    for (let i = 0; i < 6; i++) {
      const r = await lab.runCycle();
      admitted += r.passed.length;
      tested += r.tested;
    }
    expect(tested).toBeGreaterThan(30);
    expect(admitted / tested).toBeLessThan(0.05);
  }, 60_000);

  it("admits a strategy that passes, as shadow, never straight to live", async () => {
    // With the bar on the floor, mutations pass; what matters is where they land.
    const { lab, journal } = world({
      criteria: {
        minInSampleTrades: 1,
        minInSampleAvgR: -9,
        minInSampleProfitFactor: 0,
        minOutSampleTrades: 1,
        minOutSampleAvgR: -9,
        minOutSampleProfitFactor: 0,
        minTStat: -99, minProfitableBlocks: 0,
      },
    });
    seed(journal);
    loadHistory(journal);
    const r = await lab.runCycle();
    expect(r.passed.length).toBeGreaterThan(0);
    for (const id of r.passed) {
      const rec = journal.getStrategy(id)!;
      expect(rec.status).toBe("shadow");
      expect(rec.origin).toBe("mutation");
      expect(rec.parentId).not.toBeNull();
      expect(rec.backtest).not.toBeNull();
    }
    expect(journal.listStrategies(["live"])).toHaveLength(0);
  });

  it("prunes an overfull shadow pool, but never seeds or new arrivals", async () => {
    const loose = {
      minInSampleTrades: 1, minInSampleAvgR: -9, minInSampleProfitFactor: 0,
      minOutSampleTrades: 1, minOutSampleAvgR: -9, minOutSampleProfitFactor: 0, minTStat: -99, minProfitableBlocks: 0,
    };
    const clock = new SimClock(NOW);
    const db = openDb(":memory:");
    const journal = new Journal(db, clock);
    const lab = new Lab({
      journal,
      bandit: new Bandit(db, clock),
      lessons: new Lessons(db, clock),
      analyst: null,
      instruments: new Map([["NQ", getInstrument("NQ")]]),
      clock,
      log,
      config: { ...cfg.lab, historyDays: 90, maxShadowStrategies: 18 },
      minAvgHoldBars: 3,
      backtestOptions: {},
      criteria: loose,
      aiAvailable: () => false,
    });
    seed(journal);
    loadHistory(journal);
    const mine = await lab.testIdea({ ...seedStrategies()[0]!, cooldownBars: 13 }, 0);
    if (!mine.ok) throw new Error(mine.error);

    // First cycle admits newcomers past the cap; they are inside their grace period.
    const first = await lab.runCycle();
    expect(first.passed.length).toBeGreaterThan(2);
    expect(first.retired).toEqual([]);
    expect(journal.listStrategies(["shadow"]).length).toBeGreaterThan(18);

    // A week later the grace period is over and the pool is cut back to size.
    clock.advance(7 * 86_400_000);
    loadHistory(journal, 60, 4);
    const second = await lab.runCycle();
    expect(second.retired.length).toBeGreaterThan(0);
    for (const id of second.retired) {
      expect(journal.getStrategy(id)!.origin).not.toBe("seed");
      expect(first.passed).toContain(id);
    }
    expect(journal.listStrategies(["shadow"]).filter((r) => r.origin === "seed")).toHaveLength(seedStrategies().length);
    // The owner's idea leaves only on forward evidence, as a seed does.
    expect(journal.getStrategy(mine.value.id)?.status).toBe("shadow");
  }, 60_000); // two full cycles: over Bun's 5 s default on a busy machine

  it("keeps the pool to different ideas, not many copies of one", async () => {
    // With the bar on the floor every variation passes, which is the worst
    // case for crowding.
    const { lab, journal } = world({
      criteria: {
        minInSampleTrades: 1, minInSampleAvgR: -9, minInSampleProfitFactor: 0,
        minOutSampleTrades: 1, minOutSampleAvgR: -9, minOutSampleProfitFactor: 0, minTStat: -99, minProfitableBlocks: 0,
      },
    });
    seed(journal);
    loadHistory(journal);
    for (let i = 0; i < 8; i++) await lab.runCycle();

    const variants = new Map<string, number>();
    for (const s of journal.listStrategies(["shadow", "live"])) {
      // Seeds and fades are ideas in their own right; the cap is on the variations of each.
      if (s.origin === "seed" || s.id === lineageOf(s.id)) continue;
      variants.set(lineageOf(s.id), (variants.get(lineageOf(s.id)) ?? 0) + 1);
    }
    expect(variants.size).toBeGreaterThan(3);
    for (const n of variants.values()) expect(n).toBeLessThanOrEqual(2);

    // Variants that lost their place say why
    const replaced = journal
      .listStrategies(["retired"])
      .filter((s) => (s.notes ?? "").startsWith("Replaced by a stronger variant"));
    const turnedAway = journal
      .recentExperiments(500)
      .filter((e) => (e.notes ?? "").includes("no better than the variants"));
    expect(replaced.length + turnedAway.length).toBeGreaterThan(0);
    for (const e of turnedAway) expect(e.stage).toBe("crowded");
  }, 60_000);

  it("reads a strategy's lineage from its id", () => {
    expect(lineageOf("orb-long")).toBe("orb-long");
    expect(lineageOf("orb-long-v3a9")).toBe("orb-long");
    expect(lineageOf("llm-vwap-reclaim-long-2")).toBe("llm-vwap-reclaim-long-2");
    expect(lineageOf("llm-vwap-reclaim-long-2-vk1")).toBe("llm-vwap-reclaim-long-2");
  });

  it("does not run two cycles at once", async () => {
    // The first cycle is waiting on the LLM when the second one is asked for.
    const slow = new OpenRouterClient({
      apiKey: "k",
      clock: new SimClock(NOW),
      ledger: new MemoryLedger(),
      dailyBudgetUsd: 50,
      monthlyBudgetUsd: 500,
      maxRetries: 0,
      fetchImpl: (async () => {
        await new Promise((r) => setTimeout(r, 20));
        return new Response(
          JSON.stringify({
            model: "m",
            choices: [{ message: { content: '{"strategies":[]}' } }],
            usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.001 },
          })
        );
      }) as unknown as typeof fetch,
    });
    const { lab, journal } = world({ ai: slow });
    seed(journal);
    loadHistory(journal);
    const [a, b] = await Promise.all([lab.runCycle(), lab.runCycle()]);
    expect(a.skipped).toBeNull();
    expect(b.skipped).toBe("A cycle is already running");
    expect(lab.running).toBe(false);
  });
});

describe("Lab promotion and demotion", () => {
  let w: ReturnType<typeof world>;
  beforeEach(() => {
    w = world();
    seed(w.journal);
    loadHistory(w.journal);
  });

  const feed = (id: string, rs: number[]) => {
    outcomes(w.journal, id, rs);
    for (const r of rs) w.bandit.update(id, "ranging", "rth_open", r, 0.5);
  };
  const winning = Array.from({ length: 30 }, (_, i) => (i % 3 === 0 ? -1.05 : 1.9));
  const losing = Array.from({ length: 30 }, (_, i) => (i % 4 === 0 ? 1.9 : -1.05));

  it("promotes a shadow strategy only after it proves itself forward", async () => {
    feed("orb-long", winning);
    const r = await w.lab.runCycle();
    expect(r.promoted).toEqual(["orb-long"]);
    const rec = w.journal.getStrategy("orb-long")!;
    expect(rec.status).toBe("live");
    expect(rec.notes).toContain("Promoted");
  });

  it("does not promote on a handful of good results", async () => {
    feed("orb-long", winning.slice(0, 8));
    const r = await w.lab.runCycle();
    expect(r.promoted).toEqual([]);
    expect(w.journal.getStrategy("orb-long")!.status).toBe("shadow");
  });

  it("does not promote a strategy that is losing forward", async () => {
    feed("orb-long", losing);
    expect((await w.lab.runCycle()).promoted).toEqual([]);
  });

  it("respects the cap on live strategies", async () => {
    const capped = world();
    seed(capped.journal);
    loadHistory(capped.journal);
    const ids = seedStrategies().slice(0, 9).map((s) => s.id);
    for (const id of ids) {
      outcomes(capped.journal, id, winning);
      for (const r of winning) capped.bandit.update(id, "ranging", "rth_open", r, 0.5);
    }
    const r = await capped.lab.runCycle();
    expect(r.promoted).toHaveLength(cfg.lab.maxLiveStrategies);
    expect(capped.journal.listStrategies(["live"])).toHaveLength(cfg.lab.maxLiveStrategies);
  });

  it("demotes a live strategy whose edge has decayed", async () => {
    w.journal.setStrategyStatus("orb-long", "live");
    for (const r of losing) w.bandit.update("orb-long", "ranging", "rth_open", r, 1);
    const r = await w.lab.runCycle();
    expect(r.demoted).toEqual(["orb-long"]);
    expect(w.journal.getStrategy("orb-long")!.status).toBe("shadow");
  });

  it("leaves a live strategy alone through an ordinary losing streak", async () => {
    w.journal.setStrategyStatus("orb-long", "live");
    for (const r of winning) w.bandit.update("orb-long", "ranging", "rth_open", r, 1);
    for (const r of [-1.05, -1.05, -1.05, -1.05]) {
      w.bandit.update("orb-long", "ranging", "rth_open", r, 1);
    }
    expect((await w.lab.runCycle()).demoted).toEqual([]);
  });

  it("retires a shadow strategy that keeps losing", async () => {
    feed("orb-short", losing);
    const r = await w.lab.runCycle();
    expect(r.retired).toContain("orb-short");
    expect(w.journal.getStrategy("orb-short")!.status).toBe("retired");
  });
});

describe("Lab LLM ideation", () => {
  it("is off unless the user turns it on", () => {
    expect(loadConfig({}).lab.aiIdeas).toBe(false);
    expect(loadConfig({ AI_STRATEGY_IDEAS: "true" }).lab.aiIdeas).toBe(true);
  });

  const idea: Partial<StrategySpec> & Record<string, unknown> = {
    name: "VWAP reclaim long",
    description: "Price reclaims VWAP after a flush.",
    side: "long",
    entry: { all: [{ left: "close", op: "crosses_above", right: "vwap" }] },
    stop: { type: "atr", mult: 1.5 },
    target: { type: "r", mult: 2 },
    windows: [{ start: "09:00", end: "13:00" }],
    cooldownBars: 12,
    management: {},
  };

  function ai(strategies: unknown[]) {
    const calls: unknown[] = [];
    const client = new OpenRouterClient({
      apiKey: "k",
      clock: new SimClock(NOW),
      ledger: new MemoryLedger(),
      dailyBudgetUsd: 50,
      monthlyBudgetUsd: 500,
      maxRetries: 0,
      fetchImpl: (async (_url: string, init: RequestInit) => {
        calls.push(JSON.parse(String(init.body)));
        return new Response(
          JSON.stringify({
            model: "m",
            choices: [{ message: { content: JSON.stringify({ strategies }) } }],
            usage: { prompt_tokens: 5000, completion_tokens: 1500, cost: 0.05 },
          })
        );
      }) as unknown as typeof fetch,
    });
    return { client, calls };
  }

  it("tests LLM proposals like any other, and logs the invalid ones", async () => {
    const { client, calls } = ai([
      idea,
      { ...idea, name: "Made-up feature", entry: { left: "dark_pool_flow", op: ">", right: 0 } },
    ]);
    const { lab, journal } = world({ ai: client });
    seed(journal);
    loadHistory(journal);

    const r = await lab.runCycle();
    expect(calls).toHaveLength(1);
    expect(r.llmProposed).toBe(2);
    expect(r.llmRejected).toBe(1);

    const llm = journal.recentExperiments(100).filter((e) => e.origin === "llm");
    expect(llm.map((e) => e.verdict).sort()).toEqual(["fail", "invalid"]);
    expect(llm.find((e) => e.verdict === "invalid")?.notes).toContain("dark_pool_flow");
    // an LLM idea is subject to the same bar as everything else
    expect(journal.listStrategies().some((s) => s.origin === "llm")).toBe(false);

    // It is told how the lab's own experiments fared, so it can aim past them.
    const request = JSON.parse((calls[0] as { messages: { content: string }[] }).messages[1]!.content);
    expect(request.minimum_trades_to_be_judged).toBe(30);
    expect(request.recent_experiments).toBeGreaterThan(0);
    expect(request.where_ideas_stopped.length).toBeGreaterThan(0);
    const shares = request.where_ideas_stopped.map((x: { share: number }) => x.share);
    expect(shares.reduce((a: number, b: number) => a + b, 0)).toBeLessThanOrEqual(1.01);
  });

  it("asks the LLM at most once a day", async () => {
    const { client, calls } = ai([idea]);
    const { lab, journal, clock } = world({ ai: client });
    seed(journal);
    loadHistory(journal);

    await lab.runCycle();
    await lab.runCycle();
    await lab.runCycle();
    expect(calls).toHaveLength(1);

    clock.advance(24 * 3_600_000);
    await lab.runCycle();
    expect(calls).toHaveLength(2);
  }, 60_000);

  it("does not keep calling when the LLM has nothing to offer", async () => {
    // An empty reply must not turn into a paid call on every cycle.
    const { client, calls } = ai([]);
    const { lab, journal, clock } = world({ ai: client });
    seed(journal);
    loadHistory(journal);

    for (let i = 0; i < 5; i++) {
      await lab.runCycle();
      clock.advance(30 * 60_000);
    }
    expect(calls).toHaveLength(1);

    // it does try again, a few hours later
    clock.advance(6 * 3_600_000);
    await lab.runCycle();
    expect(calls).toHaveLength(2);
  }, 60_000); // six full cycles, each breeding fades too; slow when the whole suite runs at once

  it("cannot overwrite an existing strategy by reusing its name", async () => {
    const hijack = { ...idea, id: "orb-long", name: "Opening range breakout long" };
    const { client } = ai([hijack]);
    const { lab, journal } = world({
      ai: client,
      criteria: {
        minInSampleTrades: 1, minInSampleAvgR: -9, minInSampleProfitFactor: 0,
        minOutSampleTrades: 1, minOutSampleAvgR: -9, minOutSampleProfitFactor: 0, minTStat: -99, minProfitableBlocks: 0,
      },
    });
    seed(journal);
    loadHistory(journal);
    const original = journal.getStrategy("orb-long")!.spec;

    await lab.runCycle();
    expect(journal.getStrategy("orb-long")!.spec).toEqual(original);
    const added = journal.listStrategies().filter((s) => s.origin === "llm");
    expect(added).toHaveLength(1);
    expect(added[0]!.id).toStartWith("llm-");
  });

  it("runs without the LLM when it is unavailable", async () => {
    const { lab, journal } = world();
    seed(journal);
    loadHistory(journal);
    const r = await lab.runCycle();
    expect(r.llmProposed).toBe(0);
    expect(r.skipped).toBeNull();
  });
});

describe("Lab.testIdea", () => {
  const idea: StrategySpec = {
    id: "ignored",
    name: "VWAP reclaim after the first hour",
    description: "After the first hour, buy when price takes VWAP back on volume.",
    side: "long",
    entry: { all: [{ left: "close", op: "crosses_above", right: "vwap" }, { left: "rvol", op: ">=", right: 1 }] },
    stop: { type: "atr", mult: 1.5 },
    target: { type: "r", mult: 2 },
    windows: [{ start: "09:30", end: "14:00" }],
    cooldownBars: 12,
    management: {},
  };

  it("waits for price history", async () => {
    const { lab } = world();
    const r = await lab.testIdea(idea);
    expect(r.ok).toBe(false);
  });

  it("holds your idea to the same bar, and forward-tests it whatever the verdict", async () => {
    const { lab, journal } = world();
    loadHistory(journal);
    const r = await lab.testIdea(idea, 6);
    if (!r.ok) throw new Error(r.error);
    const { id, verdict } = r.value;

    // Its own id, never taken for a variant of something else, never a seed's.
    expect(id.startsWith("user-vwap-reclaim-after-the-first-hour-")).toBe(true);
    expect(lineageOf(id)).toBe(id);

    const rec = journal.getStrategy(id)!;
    expect(rec.origin).toBe("user");
    expect(rec.status).toBe("shadow");
    expect(rec.backtest).not.toBeNull();
    expect(rec.notes).toContain(verdict.reason);

    // Recorded as an experiment like any other, so it raises the bar too.
    const own = journal.recentExperiments(100).filter((e) => e.strategyId === id);
    expect(own).toHaveLength(1);
    expect(own[0]!.origin).toBe("user");
    expect(own[0]!.stage).toBe(verdict.stage);

    // Its variations were tried at once, and are counted as its own.
    const v = r.value.variations;
    expect(v.tested).toBeGreaterThan(0);
    expect(journal.variationsOf(id).tested).toBe(v.tested);
    expect(v.best).not.toBeNull();
  });

  it("admits a passing variation as a child of the idea, and only a few", async () => {
    const { lab, journal } = world({
      criteria: {
        minInSampleTrades: 1, minInSampleAvgR: -9, minInSampleProfitFactor: 0,
        minOutSampleTrades: 1, minOutSampleAvgR: -9, minOutSampleProfitFactor: 0, minTStat: -99, minProfitableBlocks: 0,
      },
    });
    loadHistory(journal);
    const r = await lab.testIdea(idea, 8);
    if (!r.ok) throw new Error(r.error);
    expect(r.value.verdict.pass).toBe(true);
    expect(r.value.variations.admitted.length).toBeGreaterThan(0);
    const children = journal.listStrategies(["shadow"]).filter((s) => s.id !== r.value.id && lineageOf(s.id) === r.value.id);
    expect(children.length).toBeGreaterThan(0);
    expect(children.length).toBeLessThanOrEqual(2);
    for (const c of children) {
      expect(c.parentId).toBe(r.value.id);
      expect(c.origin).toBe("mutation");
    }
    expect(journal.listStrategies(["live"])).toHaveLength(0);
  });

  it("withdraws only your own ideas", async () => {
    const { lab, journal } = world();
    seed(journal);
    loadHistory(journal);
    expect(lab.withdrawIdea("orb-long").ok).toBe(false);
    const r = await lab.testIdea(idea, 0);
    if (!r.ok) throw new Error(r.error);
    expect(lab.withdrawIdea(r.value.id).ok).toBe(true);
    expect(journal.getStrategy(r.value.id)?.status).toBe("retired");
    expect(journal.getStrategy("orb-long")?.status).toBe("shadow");
  });
});

describe("Lab repeats", () => {
  it("does not test the same rules twice, or count a repeat as an experiment", async () => {
    const { lab, journal } = world();
    seed(journal);
    loadHistory(journal);
    for (let i = 0; i < 4; i++) await lab.runCycle();

    const keys = journal.recentExperiments(1000).map((e) => e.specKey).filter(Boolean);
    expect(keys.length).toBeGreaterThan(0);
    expect(new Set(keys).size).toBe(keys.length);
  }, 60_000);

  it("still runs a cycle's full quota of different tests", async () => {
    const { lab, journal } = world();
    seed(journal);
    loadHistory(journal);
    const r = await lab.runCycle();
    expect(r.tested).toBe(8);
    // The same ideas on scrambled prices, kept apart from the experiments.
    const noise = journal.noiseTests();
    expect(noise).toHaveLength(8);
    expect(journal.experimentCount()).toBe(8);
    expect(noise.every((x) => Number.isFinite(x.realT) && Number.isFinite(x.noiseT))).toBe(true);
  });

  it("refuses rules that are already being tested under another name", async () => {
    const { lab, journal } = world();
    seed(journal);
    loadHistory(journal);
    const orb = seedStrategies().find((x) => x.id === "orb-long")!;
    const r = await lab.testIdea({ ...orb, id: "x", name: "My opening range breakout", description: "Mine" }, 0);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("Opening range breakout long");
  });
});

describe("Lab and the engine", () => {
  it("lets the engine run between backtests instead of holding it for a whole cycle", async () => {
    const { lab, journal } = world();
    seed(journal);
    loadHistory(journal);
    let beats = 0;
    const timer = setInterval(() => beats++, 0);
    await lab.runCycle();
    clearInterval(timer);
    // One chance for the engine per backtest: 26 refreshed and 8 tried here.
    expect(beats).toBeGreaterThan(20);
  });

  it("tests an idea after a research cycle under way, never alongside it", async () => {
    const { lab, journal } = world();
    seed(journal);
    loadHistory(journal);
    const idea = { ...seedStrategies()[0]!, cooldownBars: 13 };
    const cycle = lab.runCycle();
    const test = lab.testIdea(idea, 2);
    const order: string[] = [];
    await Promise.all([cycle.then(() => order.push("cycle")), test.then(() => order.push("idea"))]);
    expect(order).toEqual(["cycle", "idea"]);
    expect(lab.running).toBe(false);
  });
});

describe("Lab streams the history", () => {
  const open = { minTStat: -99, minProfitableBlocks: 0, minInSampleTrades: 1, minOutSampleTrades: 1, minInSampleAvgR: -9, minOutSampleAvgR: -9, minInSampleProfitFactor: 0, minOutSampleProfitFactor: 0 };

  it("judges a strategy on the whole record a month at a time, the same as holding it all", async () => {
    const { journal, lab } = world({ criteria: open });
    const bars = generateBars({ symbol: "NQ", tf: "5m", from: NOW - 75 * 86_400_000, to: NOW, startPrice: 20000, tickSize: 0.25, barVol: 0.0006, seed: 3 });
    journal.upsertBars("NQ", "5m", bars);
    journal.setRolls("NQ", [{ t: 0, from: null, to: "NQ", offset: 0 }]);

    const spec = seedStrategies()[0]!;
    const streamed = await lab.backtest(spec);
    expect(streamed).not.toBeNull();
    const whole = runBacktest(bars, computeSnapshots(bars, "NQ", "5m"), spec, getInstrument("NQ"), "5m", {});
    expect(streamed?.all.trades).toBe(whole.trades.length);
    expect(streamed?.all.avgR).toBeCloseTo(whole.metrics.avgR, 6);
    expect(streamed?.bars).toBe(bars.length);
    expect([streamed?.from, streamed?.to]).toEqual([bars[0]?.t, bars.at(-1)?.t]);

    // The window it tested is reported per instrument.
    const status = lab.historyStatus();
    expect(status).toHaveLength(1);
    expect(status[0]).toMatchObject({ symbol: "NQ", market: "NQ", bars: bars.length, from: bars[0]?.t });
  });

  it("reports where a pass has got to while it runs, and nothing between passes", async () => {
    const { journal, lab } = world({ criteria: open });
    seed(journal);
    loadHistory(journal, 60);
    expect(lab.progress()).toBeNull();
    const cycle = lab.runCycle();
    // The pass pauses after every strategy and month; by then it has started.
    let seen = null;
    for (let i = 0; i < 200 && !seen; i++) {
      await new Promise((r) => setTimeout(r, 5));
      seen = lab.progress();
    }
    expect(seen).not.toBeNull();
    expect(seen?.phase).toBe("cycle");
    expect(seen?.strategies).toBeGreaterThan(0);
    expect(seen?.markets.total).toBe(1);
    expect(seen?.fraction).toBeGreaterThanOrEqual(0);
    expect(seen?.fraction).toBeLessThanOrEqual(1);
    await cycle;
    expect(lab.progress()).toBeNull();
  }, 60_000);

  it("keeps a record of every strategy in play from its refresh pass, ready without streaming", async () => {
    const { journal, lab } = world({ criteria: open });
    seed(journal);
    loadHistory(journal, 60);
    const first = seedStrategies()[0]!;
    expect(lab.hasRecord(first.id)).toBe(false);
    await lab.runCycle();
    expect(lab.hasRecord(first.id)).toBe(true);
    const record = await lab.project(first);
    const summary = journal.getStrategy(first.id)?.backtest as { all: { trades: number } } | null;
    expect(record.frequency.trades).toBe(summary?.all.trades ?? -1);
    expect(record.markets).toEqual(["NQ"]);
    expect(record.window.tradingDays).toBeGreaterThan(30);
    expect(record.returns.perContract.map((c) => c.symbol)).toEqual(["MNQ", "NQ"]);
  }, 60_000);

  it("tests only the last LAB_HISTORY_DAYS when a window is set", async () => {
    const { journal, lab } = world({ criteria: open, historyDays: 30 });
    loadHistory(journal, 90);
    const spec = seedStrategies()[0]!;
    const s = await lab.backtest(spec);
    expect(s).not.toBeNull();
    expect(s!.from).toBeGreaterThanOrEqual(NOW - 31 * 86_400_000);
    expect(lab.historyStatus()[0]?.from).toBeGreaterThanOrEqual(NOW - 31 * 86_400_000);
  });
});

describe("Lab breeds fades and judges order flow on its own days", () => {
  const open = { minTStat: -99, minProfitableBlocks: 0, minInSampleTrades: 1, minOutSampleTrades: 1, minInSampleAvgR: -9, minOutSampleAvgR: -9, minInSampleProfitFactor: 0, minOutSampleProfitFactor: 0 };

  it("tests the other side of a strategy whose record is well below chance", async () => {
    const { journal, lab } = world({ criteria: open });
    loadHistory(journal, 60);
    const breakout = seedStrategies().find((x) => x.id === "donchian-breakout-long")!;
    // In play with a record that loses steadily: a trigger to trade against.
    journal.upsertStrategy({ spec: breakout, status: "shadow", origin: "seed", backtest: summary({ all: { tStat: -3.2, trades: 400 } }) });
    await lab.runCycle();
    const fades = journal.recentExperiments(100).filter((e) => e.strategyId.endsWith("-fade"));
    expect(fades.length).toBe(1);
    expect(fades[0]?.strategyId).toBe("donchian-breakout-long-fade");
    expect(fades[0]?.notes).toContain("Faded: the other side");
    // Not bred again while the repeat window lasts.
    await lab.runCycle();
    expect(journal.recentExperiments(200).filter((e) => e.strategyId.endsWith("-fade")).length).toBe(1);
  }, 60_000);

  it("judges a strategy that reads order flow from the day flow was first recorded", async () => {
    const { journal, lab } = world({ criteria: open });
    const DAY = 86_400_000;
    const bars = generateBars({ symbol: "NQ", tf: "5m", from: NOW - 60 * DAY, to: NOW, startPrice: 20000, tickSize: 0.25, barVol: 0.0006, seed: 3 });
    const flowFrom = NOW - 12 * DAY;
    // Flow recorded for the last twelve days only: bought at the offer, sold at the bid.
    const withFlow = bars.map((b) => (b.t >= flowFrom ? { ...b, bv: Math.round(b.v * 0.55), sv: b.v - Math.round(b.v * 0.55) } : b));
    journal.upsertBars("NQ", "5m", withFlow);
    journal.setRolls("NQ", [{ t: 0, from: null, to: "NQ", offset: 0 }]);
    expect(journal.flowDays().since).toBe(withFlow.find((b) => b.bv !== undefined)?.t ?? -1);

    const flowSpec = seedStrategies().find((x) => x.id === "flow-orb-long")!;
    const plain = seedStrategies().find((x) => x.id === "donchian-breakout-long")!;
    const judgedFlow = await lab.backtest(flowSpec);
    const judgedPlain = await lab.backtest(plain);
    expect(judgedFlow?.from).toBeGreaterThanOrEqual(flowFrom);
    expect(judgedPlain?.from).toBe(bars[0]?.t ?? -1);
    // The record of a flow strategy counts only the days with flow.
    const record = await lab.project(flowSpec);
    expect(record.window.from).toBeGreaterThanOrEqual(flowFrom);
    expect(record.window.tradingDays).toBeLessThan(15);
  }, 60_000);
});

describe("judging across years", () => {
  const j = (s: BacktestSummary) => judge(s, DEFAULT_CRITERIA, 0, 3);
  const block = (avgR: number, trades = 20) => ({ trades, avgR });

  it("asks for the same share of profitable stretches however many there are", () => {
    // Four stretches: three must be profitable, as before.
    expect(j({ ...summary({}), blocks: [block(0.2), block(-0.1), block(0.2), block(0.3)] }).stage).toBe("passed");
    // Eighteen half-years of nine years: fourteen must be.
    const nine = Array.from({ length: 18 }, (_, i) => block(i % 4 === 0 ? -0.1 : 0.2));
    expect(j({ ...summary({}), blocks: nine }).stage).toBe("unstable");
    expect(j({ ...summary({}), blocks: nine }).reason).toContain("13 of 18");
    const better = Array.from({ length: 18 }, (_, i) => block(i % 5 === 1 ? -0.1 : 0.2));
    expect(j({ ...summary({}), blocks: better }).stage).toBe("passed");
  });

  it("rejects an edge that has gone: the most recent stretch must be profitable", () => {
    const v = j({ ...summary({}), blocks: [block(0.3), block(0.2), block(0.2), block(-0.1)] });
    expect(v.stage).toBe("unstable");
    expect(v.reason).toContain("not in the most recent");
    const relaxed = judge(
      { ...summary({}), blocks: [block(0.3), block(0.2), block(0.2), block(-0.1)] },
      { ...DEFAULT_CRITERIA, requireRecentBlock: false },
      0,
      3
    );
    expect(relaxed.stage).toBe("passed");
  });

  it("judges luck by the t-statistic that weighs recent trades most, when there is one", () => {
    expect(j({ ...summary({ all: { tStat: 3 } }), recentTStat: 0.4 }).stage).toBe("luck");
    expect(j({ ...summary({ all: { tStat: 3 } }), recentTStat: 0.4 }).reason).toContain("recent trades weighing most");
    expect(j({ ...summary({ all: { tStat: 0.4 } }), recentTStat: 3 }).stage).toBe("passed");
    // Turned off, the plain t-statistic decides.
    expect(judge({ ...summary({ all: { tStat: 0.4 } }), recentTStat: 3 }, { ...DEFAULT_CRITERIA, recencyHalfLifeDays: 0 }, 0, 3).stage).toBe("luck");
  });

  it("cuts a long history into half-years, and a short one into four", () => {
    const DAY = 86_400_000;
    expect(blockCount(NOW - 180 * DAY, NOW, DEFAULT_CRITERIA)).toBe(4);
    expect(blockCount(NOW - 730 * DAY, NOW, DEFAULT_CRITERIA)).toBe(4);
    expect(blockCount(NOW - 9 * 365 * DAY, NOW, DEFAULT_CRITERIA)).toBe(18);
  });
});

describe("weightedTStat", () => {
  const DAY = 86_400_000;
  const trades = Array.from({ length: 60 }, (_, i) => ({ entryT: NOW - (60 - i) * 7 * DAY, r: i % 3 === 0 ? -1 : 0.8 }));

  it("is the ordinary t-statistic when every trade weighs the same", () => {
    const plain = computeMetrics(trades).tStat;
    expect(weightedTStat(trades, NOW, 0)).toBeCloseTo(plain, 2);
    expect(weightedTStat(trades, NOW, 1e15)).toBeCloseTo(plain, 2);
  });

  it("follows the recent trades: an edge that faded scores lower, one that grew scores higher", () => {
    const faded = trades.map((t, i) => ({ ...t, r: i < 40 ? 0.8 : -0.6 }));
    const grew = trades.map((t, i) => ({ ...t, r: i < 40 ? -0.2 : 1.2 }));
    const halfLife = 120 * DAY;
    expect(weightedTStat(faded, NOW, halfLife)).toBeLessThan(computeMetrics(faded).tStat);
    expect(weightedTStat(grew, NOW, halfLife)).toBeGreaterThan(computeMetrics(grew).tStat);
    expect(weightedTStat(faded, NOW, halfLife)).toBeLessThan(0);
  });

  it("is zero without enough trades to say anything", () => {
    expect(weightedTStat([{ entryT: NOW, r: 1 }], NOW, 1)).toBe(0);
    expect(weightedTStat([], NOW, 1)).toBe(0);
  });
});

describe("timeBlocks", () => {
  it("cuts trades into stretches of equal time", () => {
    const t = (entryT: number, r: number) => ({ entryT, r }) as unknown as import("../backtest/engine").BacktestTrade;
    const b = timeBlocks([t(0, 1), t(10, -1), t(30, 2), t(99, 1), t(100, 3)], 0, 100, 4);
    expect(b).toEqual([
      { trades: 2, avgR: 0 },
      { trades: 1, avgR: 2 },
      { trades: 0, avgR: 0 },
      { trades: 2, avgR: 2 },
    ]);
  });
});
