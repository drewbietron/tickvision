import { describe, expect, it } from "bun:test";
import { computeSnapshots, runBacktest, type BacktestResult, type BacktestTrade } from "../backtest/engine";
import { SimClock } from "../core/clock";
import { contractSpec, getInstrument } from "../core/instruments";
import { generateBars } from "../market/synthetic";
import { openDb } from "../storage/db";
import { Journal } from "../storage/journal";
import { seedStrategies } from "../strategies/library";
import { marketWindows } from "./lab";
import { buildProjection, projectStrategy, usdFor } from "./projection";

const NOW = Date.parse("2026-09-29T15:00:00Z");
const DAY = 86_400_000;
const MNQ = getInstrument("NQ");
const SESSION = { hardCloseMin: 15 * 60 + 10, holidays: new Set<string>() };

const trade = (over: Partial<BacktestTrade>): BacktestTrade => ({
  symbol: "NQ",
  strategyId: "s",
  side: "long",
  entryT: NOW,
  exitT: NOW + 3_600_000,
  entry: 20000,
  exit: 20020,
  initialStop: 19980,
  target: 20040,
  riskTicks: 80,
  r: 1,
  pnl: 0,
  reason: "target",
  barsHeld: 12,
  mfeR: 1,
  maeR: 0,
  regime: "ranging",
  session: "rth_open",
  tradingDay: "2026-09-29",
  ...over,
});

describe("dollars per contract", () => {
  it("counts the ticks a trade made at the contract's tick value, less its round turn", () => {
    const t = trade({ entry: 20000, exit: 20020 }); // 80 ticks
    expect(usdFor(t, MNQ)).toBe(80 * 0.5 - 1.22);
    expect(usdFor(t, contractSpec("NQ"))).toBe(80 * 5 - 3.78);
    expect(usdFor(trade({ side: "short", entry: 20000, exit: 20010 }), MNQ)).toBe(-40 * 0.5 - 1.22);
  });
});

describe("buildProjection", () => {
  const result = (trades: BacktestTrade[]): BacktestResult => ({
    strategyId: "s", symbol: "NQ", tf: "5m", from: NOW - 400 * DAY, to: NOW, bars: 100_000, signals: trades.length, trades,
    metrics: { trades: trades.length } as BacktestResult["metrics"],
  });
  const spec = { ...seedStrategies()[0]!, id: "s", symbols: ["NQ"] };
  const window = { from: NOW - 400 * DAY, to: NOW, tradingDays: 280 };
  const noBars = () => [];

  it("says how often, for how much, year by year, with the mini alongside the micro", () => {
    const days = ["2025-09-10", "2025-11-03", "2026-02-14", "2026-05-20", "2026-09-29"];
    const trades = days.flatMap((d, i) => [
      trade({ tradingDay: d, entryT: Date.parse(`${d}T14:00:00Z`), exitT: Date.parse(`${d}T15:00:00Z`), entry: 20000, exit: 20020, r: 1 }),
      ...(i % 2 ? [trade({ tradingDay: d, entryT: Date.parse(`${d}T16:00:00Z`), exitT: Date.parse(`${d}T17:00:00Z`), entry: 20000, exit: 19980, r: -1 })] : []),
    ]);
    const p = buildProjection(spec, new Map([["NQ", MNQ]]), new Map([["NQ", result(trades)]]), window, noBars);
    expect(p.frequency.trades).toBe(7);
    expect(p.frequency.days).toBe(5);
    expect(p.frequency.perTradingDay).toBeCloseTo(7 / 280, 3);
    expect(p.frequency.longestGapDays).toBeGreaterThan(90);
    expect(p.rare).toContain("only 5 days");
    expect(p.returns.totalR).toBe(3);
    expect(p.returns.perContract.map((c) => c.symbol)).toEqual(["MNQ", "NQ"]);
    const [micro, mini] = p.returns.perContract;
    expect(micro?.total).toBeCloseTo(5 * (40 - 1.22) + 2 * (-40 - 1.22), 2);
    expect(mini?.total).toBeCloseTo(5 * (400 - 3.78) + 2 * (-400 - 3.78), 2);
    expect(micro?.worstDay).toBeCloseTo(40 - 1.22 - 40 - 1.22, 2);
    expect(p.byYear.map((y) => [y.year, y.trades, y.days])).toEqual([[2025, 3, 2], [2026, 4, 3]]);
    expect(p.byYear.reduce((a, y) => a + y.totalR, 0)).toBeCloseTo(p.returns.totalR, 6);
    expect(p.byYear.reduce((a, y) => a + y.usd, 0)).toBeCloseTo(micro?.total ?? 0, 2);
    expect(p.equity.at(-1)?.usd).toBeCloseTo(micro?.total ?? 0, 2);
    expect(p.days.best[0]?.day).toBe("2025-09-10");
    expect(p.setups).toHaveLength(7);
    expect(p.setups[0]?.entryT).toBe(trades.at(-1)?.entryT ?? -1);
  });

  it("gives the mini figure for the markets that have one, naming those that do not", () => {
    const both = { ...spec, symbols: ["NQ", "BTC"] };
    const MBT = getInstrument("BTC");
    const nq = [trade({ symbol: "NQ", entry: 20000, exit: 20020 })]; // 80 ticks
    const btc = [trade({ symbol: "BTC", entry: 80000, exit: 80100, initialStop: 79800, target: 80400 })]; // 20 ticks of $5
    const p = buildProjection(both, new Map([["NQ", MNQ], ["BTC", MBT]]), new Map([["NQ", result(nq)], ["BTC", result(btc)]]), window, noBars);
    expect(p.returns.perContract.map((c) => c.symbol)).toEqual(["MNQ+MBT", "NQ"]);
    expect(p.returns.perContract[0]?.total).toBeCloseTo(80 * 0.5 - 1.22 + 20 * 0.5 - 2.82, 2);
    expect(p.returns.perContract[1]?.total).toBeCloseTo(80 * 5 - 3.78, 2);
    expect(p.returns.perContract[1]?.note).toBe("MBT has no permitted mini");
  });

  it("flags a strategy that never fired, and one that fires monthly as rare", () => {
    const none = buildProjection(spec, new Map([["NQ", MNQ]]), new Map([["NQ", result([])]]), window, noBars);
    expect(none.rare).toContain("Never fired");
    expect(none.returns.perContract[0]?.total).toBe(0);
    const monthly = Array.from({ length: 10 }, (_, i) => {
      const d = new Date(NOW - (10 - i) * 40 * DAY).toISOString().slice(0, 10);
      return trade({ tradingDay: d, entryT: Date.parse(`${d}T14:00:00Z`) });
    });
    const p = buildProjection(spec, new Map([["NQ", MNQ]]), new Map([["NQ", result(monthly)]]), window, noBars);
    expect(p.rare).toContain("rare");
    const busy = Array.from({ length: 300 }, (_, i) => {
      const d = new Date(NOW - (300 - i) * DAY).toISOString().slice(0, 10);
      return trade({ tradingDay: d, entryT: Date.parse(`${d}T14:00:00Z`) });
    });
    expect(buildProjection(spec, new Map([["NQ", MNQ]]), new Map([["NQ", result(busy)]]), window, noBars).rare).toBeNull();
  });
});

describe("projectStrategy", () => {
  it("streams the record and agrees with a whole backtest", async () => {
    const journal = new Journal(openDb(":memory:"), new SimClock(NOW));
    const bars = generateBars({ symbol: "NQ", tf: "5m", from: NOW - 75 * DAY, to: NOW, startPrice: 20000, tickSize: 0.25, barVol: 0.0006, seed: 3 });
    journal.upsertBars("NQ", "5m", bars);
    journal.setRolls("NQ", [{ t: 0, from: null, to: "NQ", offset: 0 }]);
    const spec = seedStrategies()[0]!;
    const markets = marketWindows(journal, new Map([["NQ", MNQ]]), 0, NOW);
    const p = await projectStrategy(journal, spec, markets, SESSION, { session: SESSION });
    const whole = runBacktest(bars, computeSnapshots(bars, "NQ", "5m"), spec, MNQ, "5m", { session: SESSION });
    expect(p.frequency.trades).toBe(whole.trades.length);
    expect(p.returns.totalR).toBeCloseTo(whole.metrics.totalR, 3);
    expect(p.window.tradingDays).toBeGreaterThan(40);
    expect(p.window.tradingDays).toBeLessThan(80);
    // Setups carry the bars around them.
    if (p.setups.length > 0) expect(p.setups[0]?.bars.length).toBeGreaterThan(10);
  });
});
