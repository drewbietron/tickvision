import { describe, expect, it } from "bun:test";
import { EMPTY_METRICS, type Metrics } from "../backtest/metrics";
import { SimClock } from "../core/clock";
import { openDb } from "../storage/db";
import { Journal, type StrategyRecord } from "../storage/journal";
import { seedStrategies } from "../strategies/library";
import { DEFAULT_CRITERIA, type BacktestSummary } from "./lab";
import { DEFAULT_PRODUCTION, forwardByDay, judgeProduction, type ForwardDay } from "./production";

const NOW = Date.parse("2026-10-03T15:00:00Z");
const DAY = 86_400_000;
const metrics = (over: Partial<Metrics>): Metrics => ({ ...EMPTY_METRICS, ...over });

/** A history that passes the lab's test, unless told otherwise. */
const passing = (over: { all?: Partial<Metrics>; inSample?: Partial<Metrics>; outSample?: Partial<Metrics>; at?: number } = {}): BacktestSummary => ({
  at: over.at ?? NOW - DAY,
  symbols: ["NQ"],
  bars: 10_000,
  from: 0,
  to: NOW,
  all: metrics({ trades: 400, avgR: 0.2, tStat: 3.5, avgBarsHeld: 12, ...over.all }),
  inSample: metrics({ trades: 280, avgR: 0.22, profitFactor: 1.4, ...over.inSample }),
  outSample: metrics({ trades: 120, avgR: 0.16, profitFactor: 1.25, ...over.outSample }),
  bySymbol: {},
});

/** The record that started this: −0.155R over 41,283 trades in 9.4 years, all ten years losing. */
const momentumShort = passing({
  all: { trades: 41_283, avgR: -0.155, tStat: -29.1, avgBarsHeld: 12.4 },
  inSample: { trades: 28_981, avgR: -0.143, profitFactor: 0.735 },
  outSample: { trades: 12_302, avgR: -0.184, profitFactor: 0.666 },
});

const record = (over: Partial<StrategyRecord> = {}): StrategyRecord => ({
  id: "s1",
  name: "Test strategy",
  status: "live",
  origin: "seed",
  model: null,
  parentId: null,
  spec: seedStrategies()[0]!,
  backtest: passing(),
  notes: null,
  createdAt: NOW - 30 * DAY,
  updatedAt: NOW,
  ...over,
});

/** `k` trading days of `n` outcomes each, averaging `avg`, with some spread. */
const days = (k: number, n: number, avg: number, spread = 0.4): ForwardDay[] =>
  Array.from({ length: k }, (_, i) => ({
    day: `2026-09-${String(1 + i).padStart(2, "0")}`,
    n,
    sumR: n * (avg + (i % 2 === 0 ? spread : -spread)),
  }));

const ctx = { lab: DEFAULT_CRITERIA, production: DEFAULT_PRODUCTION, experiments: 0, minAvgHoldBars: 3, now: NOW };
const judgeIt = (r: StrategyRecord, d: ForwardDay[]) => judgeProduction(r, d, ctx);

describe("forwardByDay", () => {
  it("counts each trading day once, however many setups it held", () => {
    // Three days: one with thirty results on a single move, two quiet ones.
    const f = forwardByDay([
      { day: "2026-09-30", n: 11, sumR: 5.58 },
      { day: "2026-10-01", n: 6, sumR: -3.13 },
      { day: "2026-10-02", n: 30, sumR: 12.57 },
    ]);
    expect(f.days).toBe(3);
    expect(f.outcomes).toBe(47);
    // The mean of the daily averages, not of the 47 results.
    expect(f.avgR).toBeCloseTo((5.58 / 11 - 3.13 / 6 + 12.57 / 30) / 3, 10);
    expect(f.tStat).toBeLessThan(1);
  });

  it("has nothing to say with no days", () => {
    expect(forwardByDay([])).toEqual({ days: 0, outcomes: 0, avgR: 0, tStat: 0 });
  });
});

describe("judgeProduction", () => {
  it("clears a strategy that passes on its history and on live results counted by day", () => {
    const v = judgeIt(record(), days(12, 3, 0.3));
    expect(v.cleared).toBe(true);
    expect(v.reason).toContain("out of sample");
    expect(v.history?.pass).toBe(true);
  });

  it("does not clear a strategy still in shadow testing", () => {
    const v = judgeIt(record({ status: "shadow" }), days(12, 3, 0.3));
    expect(v.cleared).toBe(false);
    expect(v.reason).toContain("shadow");
  });

  it("does not clear on three good days when nine years of history lose", () => {
    const v = judgeIt(record({ backtest: momentumShort }), [
      { day: "2026-09-30", n: 11, sumR: 5.58 },
      { day: "2026-10-01", n: 6, sumR: -3.13 },
      { day: "2026-10-02", n: 30, sumR: 12.57 },
    ]);
    expect(v.cleared).toBe(false);
    expect(v.reason).toContain("Fails on its history");
    expect(v.history?.pass).toBe(false);
  });

  it("does not clear on a strong history with too few live days", () => {
    const v = judgeIt(record(), days(4, 10, 0.5));
    expect(v.cleared).toBe(false);
    expect(v.reason).toContain("4 trading days");
  });

  it("does not let one busy afternoon stand in for many days", () => {
    // 47 results, but on 3 days: the outcome count is met and the day count is not.
    const v = judgeIt(record(), days(3, 16, 0.5));
    expect(v.forward.outcomes).toBe(48);
    expect(v.cleared).toBe(false);
  });

  it("does not clear when live results lose or could be luck", () => {
    expect(judgeIt(record(), days(12, 3, -0.1)).reason).toContain("average");
    // Positive on average, but too noisy across days to tell from nothing.
    const noisy = judgeIt(record(), days(12, 3, 0.06, 2));
    expect(noisy.cleared).toBe(false);
    expect(noisy.reason).toContain("could be luck");
  });

  it("does not trust a history test that has not been refreshed", () => {
    const v = judgeIt(record({ backtest: passing({ at: NOW - 5 * DAY }) }), days(12, 3, 0.3));
    expect(v.cleared).toBe(false);
    expect(v.reason).toContain("5 days old");
    expect(judgeIt(record({ backtest: null }), days(12, 3, 0.3)).reason).toContain("no test on the full history");
  });

  it("raises the history bar as more experiments are run, as the lab does", () => {
    const marginal = record({ backtest: passing({ all: { tStat: 1.6 } }) });
    expect(judgeProduction(marginal, days(12, 3, 0.3), { ...ctx, experiments: 0 }).cleared).toBe(true);
    expect(judgeProduction(marginal, days(12, 3, 0.3), { ...ctx, experiments: 5000 }).cleared).toBe(false);
  });
});

describe("Journal.forwardDays", () => {
  it("sums graded outcomes by trading day, newest first, leaving out the ungraded", () => {
    const clock = new SimClock(NOW);
    const journal = new Journal(openDb(":memory:"), clock);
    const spec = seedStrategies()[0]!;
    journal.upsertStrategy({ spec, status: "live", origin: "seed" });
    const add = (t: number, r: number | null) => {
      const id = journal.insertCandidate(
        {
          t,
          symbol: "NQ",
          strategyId: spec.id,
          strategyName: spec.name,
          side: "short",
          entry: 100,
          stop: 101,
          target: 98,
          riskTicks: 4,
          targetR: 2,
          regime: "trend",
          session: "rth",
          features: {},
          plan: null,
        } as never,
        { stage: "scout", action: "shadow", reason: "test" }
      );
      if (r !== null) journal.updateCandidate(id, { outcome: r > 0 ? "win" : "loss", outcomeR: r, outcomeT: t + 3_600_000 } as never);
    };
    const d1 = Date.parse("2026-10-01T15:00:00Z");
    const d2 = Date.parse("2026-10-02T15:00:00Z");
    add(d1, 1.5);
    add(d1 + 600_000, -1);
    add(d2, 2);
    add(d2 + 600_000, null);

    const rows = journal.forwardDays(spec.id);
    expect(rows).toEqual([
      { day: "2026-10-02", n: 1, sumR: 2 },
      { day: "2026-10-01", n: 2, sumR: 0.5 },
    ]);
  });
});
