import { describe, expect, it } from "bun:test";
import { EMPTY_METRICS } from "../backtest/metrics";
import type { BacktestSummary } from "./lab";
import { headline, opportunity, type OpportunityInput } from "./opportunity";
import type { ProductionCheck, ProductionVerdict } from "./production";

const checks = (failing: ProductionCheck["key"][]): ProductionCheck[] =>
  (["promoted", "history", "days", "outcomes", "avg", "luck"] as const).map((key) => ({
    key,
    label: key,
    met: !failing.includes(key),
    have: "",
    need: "",
  }));

const verdict = (failing: ProductionCheck["key"][], forward = { days: 4, outcomes: 8, avgR: 0.2, tStat: 1.5 }): ProductionVerdict => ({
  id: "s",
  name: "Test",
  cleared: failing.length === 0,
  reason: failing.length ? `fails ${failing[0]}` : "cleared",
  history: null,
  forward,
  checks: checks(failing),
});

const backtest = (avgR: number, tradesPerDay: number): BacktestSummary => ({
  at: 0,
  symbols: ["NQ"],
  bars: 0,
  from: 0,
  to: 0,
  all: { ...EMPTY_METRICS, trades: 500, tradesPerDay },
  inSample: { ...EMPTY_METRICS },
  outSample: { ...EMPTY_METRICS, avgR },
  bySymbol: {},
});

const input = (over: Partial<OpportunityInput>): OpportunityInput => ({
  verdict: verdict([]),
  status: "live",
  side: "long",
  backtest: backtest(0.2, 2),
  liveAvgR: 0.3,
  daysWatched: 8,
  minDays: 10,
  minOutcomes: 20,
  account: { name: "50KTC", riskUsd: 120, assumed: false },
  maxTradesPerDay: 8,
  ...over,
});

describe("opportunity", () => {
  it("prices a strategy at the engine's risk a trade, by history and by live results", () => {
    const o = opportunity(input({}));
    expect(o.byHistory).toEqual({ avgR: 0.2, tradesPerDay: 2, perTrade: 24, perDay: 48, perMonth: 1008 });
    // 8 results on 4 of 8 days watched: one result a day watched.
    expect(o.byLive?.tradesPerDay).toBe(1);
    expect(o.byLive?.perMonth).toBeCloseTo(0.3 * 120 * 21, 6);
  });

  it("caps the trades a day at the engine's limit", () => {
    expect(opportunity(input({ backtest: backtest(-0.155, 17) })).byHistory?.tradesPerDay).toBe(8);
  });

  it("gives no date when the history fails, however the live days go", () => {
    const o = opportunity(input({ verdict: verdict(["history", "days", "outcomes"]) }));
    expect(o.etaDays).toBeNull();
    expect(o.etaNote).toContain("history has to pass first");
  });

  it("dates a strategy whose history passes by the days and results it still needs", () => {
    // 4 days with results in 8 watched, 2 results a day: 6 more days take 12 watched; 12 more results take 12 watched.
    const o = opportunity(input({ verdict: verdict(["days", "outcomes"]) }));
    expect(o.etaDays).toBe(12);
    expect(o.etaNote).toContain("if its live results hold");
  });

  it("says more days will not help when enough days are in and the average is short", () => {
    const o = opportunity(input({ verdict: verdict(["avg"], { days: 12, outcomes: 30, avgR: 0.01, tStat: 0.2 }) }));
    expect(o.etaDays).toBeNull();
    expect(o.etaNote).toContain("have to improve");
  });

  it("heads the view with what is cleared, else the nearest, else why none can clear", () => {
    const cleared = opportunity(input({}));
    const near = opportunity(input({ verdict: verdict(["days", "outcomes"]) }));
    const far = opportunity(input({ verdict: verdict(["history"]) }));
    expect(headline([cleared, near], 10).title).toBe("Real money: Test");
    expect(headline([far, near], 10).title).toBe("Closest: Test");
    expect(headline([far], 11721).detail).toContain("11,721 ideas");
  });
});
