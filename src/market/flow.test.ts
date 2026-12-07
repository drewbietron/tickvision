import { describe, expect, it } from "bun:test";
import { OrderFlow, parseTrades } from "./flow";
import { BarAggregator } from "./bars";
import { SimClock } from "../core/clock";
import { openDb } from "../storage/db";
import { Journal } from "../storage/journal";

const T0 = Date.parse("2026-10-01T14:30:00Z"); // 09:30 CT, a minute's start

describe("parseTrades", () => {
  it("reads either spelling, one trade or a list, and drops the rest", () => {
    const at = new Date(T0 + 5_000).toISOString();
    expect(parseTrades({ price: 1, size: 3, side: 0, timestamp: at }, 0)).toEqual([{ t: T0 + 5_000, size: 3, side: "buy" }]);
    expect(
      parseTrades(
        [
          { price: 1, volume: 2, type: 1, timestamp: at },
          { price: 1, volume: 0, type: 0 },
          { price: 1, volume: 4, type: 7 },
          "junk",
          { price: 1, volume: 5, type: 0 },
        ],
        T0 + 9_000
      )
    ).toEqual([
      { t: T0 + 5_000, size: 2, side: "sell" },
      { t: T0 + 9_000, size: 5, side: "buy" },
    ]);
  });
});

describe("OrderFlow", () => {
  const trade = (secs: number, size: number, side: "buy" | "sell") => ({ t: T0 + secs * 1000, size, side });

  it("hands over a minute watched whole, when its volume adds up", () => {
    const f = new OrderFlow();
    f.streamUp(T0 - 30_000);
    f.add("MNQ", [trade(1, 6, "buy"), trade(20, 4, "sell"), trade(61, 9, "buy")]);
    expect(f.forBar("MNQ", { t: T0, v: 10 })).toEqual({ bv: 6, sv: 4 });
    expect(f.forBar("MNQ", { t: T0 + 60_000, v: 9 })).toEqual({ bv: 9, sv: 0 });
    // A quiet minute, watched, is zero on both sides.
    expect(f.forBar("MNQ", { t: T0 + 120_000, v: 0 })).toEqual({ bv: 0, sv: 0 });
    expect(f.status()).toEqual({ bars: 3, withFlow: 3, trades: 3 });
  });

  it("gives nothing for a minute not watched from its start, or while down", () => {
    const f = new OrderFlow();
    f.streamUp(T0 + 10_000);
    f.add("MNQ", [trade(20, 5, "buy")]);
    expect(f.forBar("MNQ", { t: T0, v: 5 })).toBeUndefined();
    f.streamDown();
    f.add("MNQ", [trade(70, 5, "buy")]);
    expect(f.forBar("MNQ", { t: T0 + 60_000, v: 5 })).toBeUndefined();
  });

  it("gives nothing when the count and the bar disagree", () => {
    const f = new OrderFlow();
    f.streamUp(T0 - 1);
    f.add("MNQ", [trade(5, 2, "buy")]);
    expect(f.forBar("MNQ", { t: T0, v: 40 })).toBeUndefined();
    // Trades counted where the bar says none traded
    f.add("MNQ", [trade(65, 2, "buy")]);
    expect(f.forBar("MNQ", { t: T0 + 60_000, v: 0 })).toBeUndefined();
  });
});

describe("order flow on longer bars and in storage", () => {
  const bar = (i: number, flow: boolean) => ({
    t: T0 + i * 60_000, o: 10, h: 11, l: 9, c: 10.5, v: 10, ...(flow ? { bv: 6, sv: 4 } : {}),
  });

  it("sums flow into a five-minute bar only when all five minutes had it", () => {
    const agg = new BarAggregator("5m");
    const whole = [0, 1, 2, 3, 4].flatMap((i) => agg.push(bar(i, true)));
    expect(whole).toHaveLength(1);
    expect(whole[0]).toMatchObject({ v: 50, bv: 30, sv: 20 });
    const partial = [5, 6, 7, 8, 9].flatMap((i) => agg.push(bar(i, i !== 7)));
    expect(partial[0]?.bv).toBeUndefined();
    expect(partial[0]?.sv).toBeUndefined();
  });

  it("is stored with the bar, and a rewrite without it does not erase it", () => {
    const j = new Journal(openDb(":memory:"), new SimClock(T0));
    j.upsertBars("MNQ", "1m", [bar(0, true), bar(1, false)]);
    j.upsertBars("MNQ", "1m", [bar(0, false)]);
    const got = j.getBars("MNQ", "1m");
    expect(got[0]).toMatchObject({ bv: 6, sv: 4 });
    expect(got[1]?.bv).toBeUndefined();
    expect(j.flowCoverage("MNQ", "1m")).toEqual({ bars: 1, since: T0 });
  });
});
