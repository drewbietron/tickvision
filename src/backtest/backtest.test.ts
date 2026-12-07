import { describe, expect, it } from "bun:test";
import { getInstrument } from "../core/instruments";
import type { Bar, FeatureSnapshot } from "../core/types";
import { generateBars } from "../market/synthetic";
import { seedStrategies } from "../strategies/library";
import type { StrategySpec } from "../strategies/dsl";
import { computeSnapshots, computeSnapshotsYielding, runBacktest, splitTime, splitTrades } from "./engine";
import { computeMetrics, metricsBy } from "./metrics";
import {
  applyManagement,
  openSimPosition,
  settle,
  stepPosition,
  type FillModel,
} from "./simPosition";

const MNQ = getInstrument("NQ");
const FILL: FillModel = {
  tickSize: 0.25,
  slippageTicks: 1,
  limitNeedsTradeThrough: true,
};
const BAR_MS = 300_000;
const T0 = Date.parse("2026-09-29T14:30:00Z");

const bar = (o: number, h: number, l: number, c: number, i = 0): Bar => ({
  t: T0 + i * BAR_MS,
  o,
  h,
  l,
  c,
  v: 100,
});

const longPos = (plan = {}) =>
  openSimPosition({
    side: "long",
    entry: 100,
    stop: 95,
    target: 110,
    entryT: T0,
    plan,
  });

const shortPos = () =>
  openSimPosition({
    side: "short",
    entry: 100,
    stop: 105,
    target: 90,
    entryT: T0,
    plan: {},
  });

describe("stepPosition", () => {
  it("holds when neither level is touched and tracks excursions", () => {
    const p = longPos();
    expect(stepPosition(p, bar(100, 103, 98, 102), BAR_MS, 2, FILL)).toBeNull();
    expect(p.mfe).toBe(3);
    expect(p.mae).toBe(2);
    expect(p.barsHeld).toBe(1);
  });

  it("exits at the stop with slippage", () => {
    const e = stepPosition(longPos(), bar(100, 101, 94, 96), BAR_MS, 2, FILL);
    expect(e).toEqual({ price: 94.75, reason: "stop", t: T0 + BAR_MS });
  });

  it("assumes the stop was hit first when a bar spans both levels", () => {
    const e = stepPosition(longPos(), bar(100, 112, 94, 111), BAR_MS, 2, FILL);
    expect(e?.reason).toBe("stop");
  });

  it("fills a target only when price trades through it", () => {
    // touches 110 exactly: a resting limit may not have filled
    expect(stepPosition(longPos(), bar(100, 110, 99, 109), BAR_MS, 2, FILL)).toBeNull();
    const e = stepPosition(longPos(), bar(100, 110.25, 99, 109), BAR_MS, 2, FILL);
    expect(e).toEqual({ price: 110, reason: "target", t: T0 + BAR_MS });
  });

  it("fills a touch when trade-through is not required", () => {
    const e = stepPosition(longPos(), bar(100, 110, 99, 109), BAR_MS, 2, {
      ...FILL,
      limitNeedsTradeThrough: false,
    });
    expect(e?.reason).toBe("target");
  });

  it("fills a gap through the stop at the worse open price", () => {
    const e = stepPosition(longPos(), bar(92, 93, 91, 92), BAR_MS, 2, FILL);
    expect(e).toEqual({ price: 91.75, reason: "stop", t: T0 });
  });

  it("fills a gap through the target at the better open price", () => {
    const e = stepPosition(longPos(), bar(113, 114, 112, 113), BAR_MS, 2, FILL);
    expect(e).toEqual({ price: 113, reason: "target", t: T0 });
  });

  it("mirrors all of this for shorts", () => {
    expect(stepPosition(shortPos(), bar(100, 106, 99, 104), BAR_MS, 2, FILL)).toEqual({
      price: 105.25,
      reason: "stop",
      t: T0 + BAR_MS,
    });
    expect(stepPosition(shortPos(), bar(100, 101, 89.75, 91), BAR_MS, 2, FILL)).toEqual({
      price: 90,
      reason: "target",
      t: T0 + BAR_MS,
    });
    expect(stepPosition(shortPos(), bar(100, 106, 89, 95), BAR_MS, 2, FILL)?.reason).toBe(
      "stop"
    );
  });

  it("exits on the time stop at the close, with slippage", () => {
    const p = longPos({ timeStopBars: 2 });
    expect(stepPosition(p, bar(100, 101, 99, 100, 0), BAR_MS, 2, FILL)).toBeNull();
    const e = stepPosition(p, bar(100, 102, 99, 101, 1), BAR_MS, 2, FILL);
    expect(e).toEqual({ price: 100.75, reason: "time_stop", t: T0 + 2 * BAR_MS });
  });
});

describe("applyManagement", () => {
  it("moves the stop to breakeven once the trigger is reached, not before", () => {
    const p = longPos({ breakevenAtR: 1 });
    p.mfe = 4;
    expect(applyManagement(p, 104, 2, 0.25)).toBe(false);
    expect(p.stop).toBe(95);
    p.mfe = 5;
    expect(applyManagement(p, 105, 2, 0.25)).toBe(true);
    expect(p.stop).toBe(100);
  });

  it("trails behind price and never loosens", () => {
    const p = longPos({ trailAtrMult: 2, trailAfterR: 1 });
    p.mfe = 6;
    applyManagement(p, 106, 2, 0.25);
    expect(p.stop).toBe(102);
    // price pulls back: the stop must not follow it down
    applyManagement(p, 103.5, 2, 0.25);
    expect(p.stop).toBe(102);
    p.mfe = 9;
    applyManagement(p, 109, 2, 0.25);
    expect(p.stop).toBe(105);
  });

  it("never places the stop at or through the market", () => {
    const p = longPos({ trailAtrMult: 0.5, trailAfterR: 1 });
    p.mfe = 6;
    applyManagement(p, 106, 0.1, 0.25);
    expect(p.stop).toBeLessThan(106);
    expect(p.stop).toBe(105.75);
  });

  it("trails shorts downward", () => {
    const p = openSimPosition({
      side: "short",
      entry: 100,
      stop: 105,
      target: 80,
      entryT: T0,
      plan: { breakevenAtR: 1, trailAtrMult: 2, trailAfterR: 1 },
    });
    p.mfe = 8;
    applyManagement(p, 92, 2, 0.25);
    expect(p.stop).toBe(96);
  });
});

describe("settle", () => {
  it("computes net dollars and R after fees", () => {
    // MNQ: 40 ticks of profit on 20 ticks of risk
    const p = openSimPosition({
      side: "long",
      entry: 20000,
      stop: 19995,
      target: 20010,
      entryT: T0,
      plan: {},
    });
    const out = settle(p, 20010, MNQ.tickSize, MNQ.tickValue, MNQ.feeRoundTurn);
    expect(out.grossPnl).toBe(20); // 40 ticks * $0.50
    expect(out.netPnl).toBeCloseTo(18.78, 10);
    expect(out.r).toBeCloseTo(18.78 / 10, 10); // risk = 20 ticks * $0.50
  });

  it("makes a full stop-out cost more than 1R once fees are included", () => {
    const p = openSimPosition({
      side: "short",
      entry: 20000,
      stop: 20005,
      target: 19990,
      entryT: T0,
      plan: {},
    });
    const out = settle(p, 20005, MNQ.tickSize, MNQ.tickValue, MNQ.feeRoundTurn);
    expect(out.r).toBeLessThan(-1);
    expect(out.r).toBeCloseTo(-(10 + 1.22) / 10, 10);
  });
});

describe("computeMetrics", () => {
  it("handles an empty list", () => {
    expect(computeMetrics([]).trades).toBe(0);
  });

  it("computes the headline numbers", () => {
    const m = computeMetrics(
      [2, -1, 2, -1, -1, 2].map((r, i) => ({
        r,
        barsHeld: 10,
        tradingDay: `d${i % 3}`,
      }))
    );
    expect(m.trades).toBe(6);
    expect(m.winRate).toBe(0.5);
    expect(m.totalR).toBe(3);
    expect(m.avgR).toBe(0.5);
    expect(m.profitFactor).toBe(2);
    expect(m.avgWinR).toBe(2);
    expect(m.avgLossR).toBe(-1);
    expect(m.tradingDays).toBe(3);
    expect(m.tradesPerDay).toBe(2);
    // equity 2,1,3,2,1,3: deepest fall is from 3 to 1
    expect(m.maxDrawdownR).toBe(2);
  });

  it("groups by key", () => {
    const by = metricsBy(
      [
        { r: 1, k: "a" },
        { r: -1, k: "b" },
        { r: 3, k: "a" },
      ],
      (t) => t.k
    );
    expect(by.a?.trades).toBe(2);
    expect(by.a?.avgR).toBe(2);
    expect(by.b?.winRate).toBe(0);
  });
});

const BARS = generateBars({
  symbol: "NQ",
  tf: "5m",
  from: Date.parse("2026-06-01T00:00:00Z"),
  to: Date.parse("2026-08-01T00:00:00Z"),
  startPrice: 20000,
  tickSize: 0.25,
  barVol: 0.0006,
  seed: 11,
});
const SNAPS = computeSnapshots(BARS, "NQ", "5m");

describe("runBacktest", () => {
  const always: StrategySpec = {
    id: "always-long",
    name: "Always long",
    description: "",
    side: "long",
    entry: { left: "close", op: ">", right: 0 },
    stop: { type: "atr", mult: 1.5 },
    target: { type: "r", mult: 2 },
    windows: [{ start: "09:00", end: "14:00" }],
    cooldownBars: 6,
    management: { timeStopBars: 24 },
  };

  it("is deterministic", () => {
    const a = runBacktest(BARS, SNAPS, always, MNQ, "5m");
    const b = runBacktest(BARS, SNAPS, always, MNQ, "5m");
    expect(a.trades).toEqual(b.trades);
    expect(a.trades.length).toBeGreaterThan(50);
  });

  it("enters at the open of the bar after the signal, plus slippage", () => {
    const res = runBacktest(BARS, SNAPS, always, MNQ, "5m");
    const byTime = new Map(BARS.map((b) => [b.t, b]));
    for (const t of res.trades.slice(0, 25)) {
      const entryBar = byTime.get(t.entryT);
      expect(entryBar).toBeDefined();
      expect(t.entry).toBe(entryBar!.o + 0.25);
    }
  });

  it("never holds more than one position at a time", () => {
    const res = runBacktest(BARS, SNAPS, always, MNQ, "5m");
    for (let i = 1; i < res.trades.length; i++) {
      expect(res.trades[i]!.entryT).toBeGreaterThanOrEqual(res.trades[i - 1]!.exitT);
    }
  });

  it("only enters inside the strategy window and respects the daily cap", () => {
    const res = runBacktest(BARS, SNAPS, always, MNQ, "5m", { maxTradesPerDay: 2 });
    const perDay = new Map<string, number>();
    for (const t of res.trades) {
      perDay.set(t.tradingDay, (perDay.get(t.tradingDay) ?? 0) + 1);
    }
    expect(Math.max(...perDay.values())).toBeLessThanOrEqual(2);
  });

  it("is flat before the hard close every day", () => {
    const allDay = { ...always, windows: [], management: {} };
    const res = runBacktest(BARS, SNAPS, allDay, MNQ, "5m", { maxTradesPerDay: 50 });
    expect(res.trades.length).toBeGreaterThan(100);
    for (const t of res.trades) {
      const d = new Date(t.exitT);
      // exits must land at or before 15:00 CT (20:00Z in summer) on the exit's own day session,
      // or during the evening/overnight session; never inside 15:10-17:00 CT
      const minutesUtc = d.getUTCHours() * 60 + d.getUTCMinutes();
      const ct = (minutesUtc - 300 + 1440) % 1440;
      const inClosedWindow = ct > 15 * 60 + 10 && ct < 17 * 60;
      expect(inClosedWindow).toBe(false);
    }
    const flattened = res.trades.filter((t) => t.reason === "flatten");
    expect(flattened.length).toBeGreaterThan(0);
  });

  it("charges costs: a coin-flip entry loses money on average", () => {
    // 1R target with symmetric stop on a driftless series is a fair coin before costs
    const coin: StrategySpec = {
      ...always,
      id: "coin",
      target: { type: "r", mult: 1 },
      windows: [],
      management: {},
    };
    const res = runBacktest(BARS, SNAPS, coin, MNQ, "5m", { maxTradesPerDay: 50 });
    expect(res.trades.length).toBeGreaterThan(200);
    expect(res.metrics.avgR).toBeLessThan(0.05);
  });

  it("is harsher with more slippage", () => {
    const low = runBacktest(BARS, SNAPS, always, MNQ, "5m", { slippageTicks: 0 });
    const high = runBacktest(BARS, SNAPS, always, MNQ, "5m", { slippageTicks: 4 });
    expect(high.metrics.totalR).toBeLessThan(low.metrics.totalR);
  });

  it("runs every seed strategy without error", () => {
    for (const s of seedStrategies()) {
      const res = runBacktest(BARS, SNAPS, s, MNQ, "5m");
      expect(res.bars).toBe(BARS.length);
      for (const t of res.trades) {
        expect(Number.isFinite(t.r)).toBe(true);
        expect(t.exitT).toBeGreaterThanOrEqual(t.entryT);
      }
    }
  });

  it("cannot see the future: truncating the data does not change earlier trades", () => {
    const cut = Math.floor(BARS.length * 0.6);
    const partBars = BARS.slice(0, cut);
    const partSnaps = SNAPS.slice(0, cut) as (FeatureSnapshot | null)[];
    const part = runBacktest(partBars, partSnaps, always, MNQ, "5m");
    const full = runBacktest(BARS, SNAPS, always, MNQ, "5m");
    const lastSafe = (partBars.at(-1) as Bar).t - 50 * BAR_MS;
    const early = (ts: typeof full.trades) => ts.filter((t) => t.exitT < lastSafe);
    expect(early(part.trades)).toEqual(early(full.trades));
  });
});

describe("splitTrades", () => {
  it("partitions by entry time", () => {
    const res = runBacktest(BARS, SNAPS, seedStrategies()[2] as StrategySpec, MNQ, "5m");
    const at = splitTime(BARS, 0.7);
    const { inSample, outSample } = splitTrades(res.trades, at);
    expect(inSample.length + outSample.length).toBe(res.trades.length);
    expect(inSample.every((t) => t.entryT < at)).toBe(true);
    expect(outSample.every((t) => t.entryT >= at)).toBe(true);
  });
});

describe("computeSnapshotsYielding", () => {
  it("gives exactly what computing in one pass gives", async () => {
    const bars = generateBars({ symbol: "NQ", tf: "5m", from: Date.parse("2026-08-03T00:00:00Z"), to: Date.parse("2026-08-10T00:00:00Z"), startPrice: 20000, tickSize: 0.25, barVol: 0.0006, seed: 5 });
    let pauses = 0;
    const chunked = await computeSnapshotsYielding(bars, "NQ", "5m", async () => { pauses++; }, 500);
    expect(pauses).toBe(Math.floor(bars.length / 500));
    expect(chunked).toEqual(computeSnapshots(bars, "NQ", "5m"));
  });
});
