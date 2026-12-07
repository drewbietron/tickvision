import { describe, expect, it } from "bun:test";
import { SimClock } from "../core/clock";
import type { Bar } from "../core/types";
import { openDb } from "../storage/db";
import { Journal } from "../storage/journal";
import {
  keyFromExchangeSymbol,
  keyFromGatewayId,
  newestFirst,
  parseContractKey,
  rollOffset,
} from "./continuous";
import { ensureCurrentContract, recordHistory } from "./history";

const DAY = 86_400_000;
// Monday 2026-09-07 09:00 CT
const T0 = Date.parse("2026-09-07T14:00:00Z");

/** Bars every 5 minutes on each of `days` days, from `start`, at a price and volume. */
function series(
  start: number,
  days: number,
  price: (day: number, i: number) => number,
  volume: (day: number) => number,
  perDay = 12
): Bar[] {
  const out: Bar[] = [];
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < perDay; i++) {
      const p = price(d, i);
      out.push({ t: start + d * DAY + i * 300_000, o: p, h: p + 1, l: p - 1, c: p, v: volume(d) });
    }
  }
  return out;
}

const journalAt = (t = T0) => new Journal(openDb(":memory:"), new SimClock(t));

describe("contract keys", () => {
  it("names a contract the same whichever way it came", () => {
    expect(keyFromGatewayId("NQ", "CON.F.US.ENQ.Z26")).toBe("NQZ26");
    expect(keyFromGatewayId("NQ", "CON.F.US.MNQ.Z26")).toBe("NQZ26");
    expect(keyFromGatewayId("NQ", "MNQ")).toBeNull();
    expect(keyFromExchangeSymbol("NQ", "NQZ6", Date.parse("2026-09-30"))).toBe("NQZ26");
    expect(parseContractKey("NQZ26")).toEqual({ market: "NQ", month: "Z", year: 2026 });
    expect(parseContractKey("MNQ")).toBeNull();
  });

  it("reads the decade of a one-digit year from when the contract was seen trading", () => {
    expect(keyFromExchangeSymbol("ES", "ESZ6", Date.parse("2016-12-01"))).toBe("ESZ16");
    expect(keyFromExchangeSymbol("ES", "ESZ6", Date.parse("2024-10-01"))).toBe("ESZ26");
    // A print in the month after delivery still belongs to the contract just expired.
    expect(keyFromExchangeSymbol("ES", "ESZ6", Date.parse("2017-01-05"))).toBe("ESZ16");
    expect(keyFromExchangeSymbol("ES", "ESH7", Date.parse("2026-12-15"))).toBe("ESH27");
    expect(keyFromExchangeSymbol("CL", "CLF7", Date.parse("2026-11-25"))).toBe("CLF27");
    expect(keyFromExchangeSymbol("ES", "ESZ26", Date.parse("2016-01-01"))).toBe("ESZ26");
  });

  it("is null for spreads and other markets", () => {
    const t = Date.parse("2026-09-30");
    expect(keyFromExchangeSymbol("ES", "ESZ6-ESH7", t)).toBeNull();
    expect(keyFromExchangeSymbol("ES", "MESZ6", t)).toBeNull();
    expect(keyFromExchangeSymbol("ES", "ES", t)).toBeNull();
  });

  it("orders contracts newest first", () => {
    expect(newestFirst(["NQU26", "NQZ26", "NQM26", "NQH27"])).toEqual(["NQH27", "NQZ26", "NQU26", "NQM26"]);
  });
});

describe("rollOffset", () => {
  it("is the typical difference in close at the same moments, on the tick grid", () => {
    const older = series(T0, 2, (d, i) => 100 + i, () => 1);
    const newer = series(T0, 2, (d, i) => 110.3 + i + (i === 3 ? 5 : 0), () => 1);
    expect(rollOffset(older, newer, 0.25)).toBe(10.25);
    expect(rollOffset(older, newer)).toBe(10.3);
  });

  it("is null when the contracts never traded at the same time", () => {
    const older = series(T0, 2, () => 100, () => 1);
    const newer = series(T0 + 10 * DAY, 2, () => 110, () => 1);
    expect(rollOffset(older, newer)).toBeNull();
  });
});

describe("recordHistory", () => {
  // The old contract trades heavily for five days, then fades; the new one
  // takes over on day 5 and is priced 10 higher throughout (the carry).
  const old = {
    contractId: "MBTU26",
    bars: series(T0, 8, (d, i) => 100 + d * 2 + i * 0.1, (d) => (d < 5 ? 1000 : 50)),
  };
  const current = {
    contractId: "MBTV26",
    bars: series(T0, 10, (d, i) => 110 + d * 2 + i * 0.1, (d) => (d < 5 ? 100 : 1500)),
  };

  it("stores each contract as traded and records the roll between them", () => {
    const journal = journalAt();
    const rec = recordHistory(journal, "BTC", 0.1, "5m", [current, old]);
    expect(rec.bars).toBe(old.bars.length + current.bars.length);
    expect(rec.rolls).toBe(1);

    const rolls = journal.rolls("BTC");
    expect(rolls).toHaveLength(2);
    expect(rolls[0]).toMatchObject({ from: null, to: "MBTU26", offset: 0 });
    expect(rolls[1]).toMatchObject({ from: "MBTU26", to: "MBTV26", offset: 10 });
    expect(journal.currentContract("BTC")).toBe("MBTV26");

    // The contracts' own bars are untouched.
    expect(journal.getBars("MBTU26", "5m")[0]?.c).toBe(100);
    expect(journal.getBars("MBTV26", "5m")[0]?.c).toBe(110);
  });

  it("reads the market as one series, the old stretch brought to the new contract's prices", () => {
    const journal = journalAt();
    recordHistory(journal, "BTC", 0.1, "5m", [current, old]);
    const bars = journal.series("BTC", "5m", 0, Number.MAX_SAFE_INTEGER, 0.1);

    // Five days of the old contract, then five of the new: no day appears twice.
    expect(bars).toHaveLength(10 * 12);
    expect(new Set(bars.map((b) => b.t)).size).toBe(bars.length);
    // In proportion: the old contract's 100 reads as 100 times the ratio the two traded at around the roll.
    const ratio = journal.rolls("BTC")[1]?.ratio as number;
    expect(ratio).toBeGreaterThan(1.08);
    expect(ratio).toBeLessThan(1.1);
    expect(bars[0]?.c).toBeCloseTo(Math.round((100 * ratio) / 0.1) * 0.1, 6);
    expect(bars.at(-1)?.c).toBeCloseTo(110 + 9 * 2 + 11 * 0.1, 6);
    // By offsets instead, it reads 100 shifted by the roll's 10.
    expect(journal.series("BTC", "5m", 0, Number.MAX_SAFE_INTEGER, 0.1, "absolute")[0]?.c).toBe(110);

    // No jump at the roll beyond the day's own rise, as the prices were built.
    const closes = bars.map((b) => b.c);
    for (let i = 1; i < closes.length; i++) {
      expect(Math.abs((closes[i] as number) - (closes[i - 1] as number))).toBeLessThan(1.5);
    }
    expect(journal.seriesFirstTime("BTC", "5m")).toBe(T0);
    expect(journal.seriesLastTime("BTC", "5m")).toBe(current.bars.at(-1)?.t ?? 0);
    expect(journal.lastSeries("BTC", "5m", 3, 0.1).map((b) => b.t)).toEqual(bars.slice(-3).map((b) => b.t));
  });

  it("reads a window across the roll, and the last bars across a stretch boundary", () => {
    const journal = journalAt();
    recordHistory(journal, "BTC", 0.1, "5m", [current, old]);
    const rollT = journal.rolls("BTC")[1]?.t as number;
    const around = journal.series("BTC", "5m", rollT - DAY, rollT + DAY - 1, 0.1);
    expect(around).toHaveLength(24);
    // 13 of the newest bars: twelve from the new contract and one from the old, lifted.
    const last13 = journal.lastSeries("BTC", "5m", 12 * 5 + 1, 0.1, "absolute");
    expect(last13).toHaveLength(61);
    expect(last13[0]?.t).toBe(rollT - DAY + 11 * 300_000);
    expect(last13[0]?.c).toBeCloseTo(100 + 4 * 2 + 11 * 0.1 + 10, 6);
  });

  it("lists the contracts stored for a market, newest first", () => {
    const journal = journalAt();
    recordHistory(journal, "BTC", 0.1, "5m", [current, old]);
    journal.upsertBars("BTCZ26", "5m", series(T0, 1, () => 120, () => 1));
    journal.upsertBars("BTC", "5m", series(T0, 1, () => 1, () => 1)); // a legacy row, not a contract
    expect(journal.contractsOf("BTC")).toEqual(["BTCZ26", "MBTV26", "MBTU26"].filter((k) => k !== "MBTV26" && k !== "MBTU26").concat([]));
  });
});

describe("reading in proportion", () => {
  // A market that rolls downward by a tenth of its price each time, like
  // crude in backwardation: offsets summed over years cross zero, ratios do not.
  const contracts = (levels: number[]) =>
    levels.map((level, i) => ({
      contractId: `CL${"FGHJKMNQUVXZ"[i]}20`,
      bars: series(T0 + i * 5 * DAY, 8, (d, j) => level * (1 + 0.001 * j), (d) => (d < 5 ? 1000 : 50)),
    }));

  it("records a ratio at every roll and reads old stretches scaled rather than shifted", () => {
    const journal = journalAt();
    const cs = contracts([10, 9, 8.1]).reverse(); // newest first
    recordHistory(journal, "CL", 0.01, "5m", cs);
    const rolls = journal.rolls("CL");
    expect(rolls).toHaveLength(3);
    expect(rolls[1]?.ratio).toBeCloseTo(0.9, 3);
    expect(rolls[2]?.ratio).toBeCloseTo(0.9, 3);
    expect(journal.adjustmentFor("CL")).toBe("ratio");

    const bars = journal.series("CL", "5m", 0, Number.MAX_SAFE_INTEGER, 0.01);
    // The oldest stretch traded at 10 and reads at 10 x 0.9 x 0.9 = 8.1, the level of the current contract.
    expect(bars[0]?.c).toBeCloseTo(8.1, 2);
    expect(bars.at(-1)?.c).toBeCloseTo(8.1 * (1 + 0.011), 2);
    // Asked for the offset form, the oldest stretch is shifted by the summed offsets instead.
    const absolute = journal.series("CL", "5m", 0, Number.MAX_SAFE_INTEGER, 0.01, "absolute");
    expect(absolute[0]?.c).toBeCloseTo(10 + (rolls[1]?.offset ?? 0) + (rolls[2]?.offset ?? 0), 2);
    expect(absolute[0]?.c).toBeLessThan(bars[0]?.c ?? 0);
  });

  it("falls back to offsets while any roll lacks a ratio", () => {
    const journal = journalAt();
    journal.upsertBars("CLU20", "5m", series(T0, 2, () => 100, () => 1));
    journal.upsertBars("CLV20", "5m", series(T0 + 2 * DAY, 2, () => 90, () => 1));
    journal.setRolls("CL", [
      { t: 0, from: null, to: "CLU20", offset: 0 },
      { t: T0 + 2 * DAY, from: "CLU20", to: "CLV20", offset: -10 },
    ]);
    expect(journal.adjustmentFor("CL")).toBe("absolute");
    expect(journal.series("CL", "5m", 0, Number.MAX_SAFE_INTEGER, 0.01)[0]?.c).toBe(90);
    expect(journal.lastSeries("CL", "5m", 30, 0.01)[0]?.c).toBe(90);
  });
});

describe("ensureCurrentContract", () => {
  it("joins a contract new since the last run to the one before it", () => {
    const journal = journalAt();
    journal.upsertBars("NQU26", "5m", series(T0, 6, (d, i) => 20000 + d + i, () => 1000));
    journal.setRolls("NQ", [{ t: 0, from: null, to: "NQU26", offset: 0 }]);
    // The new contract has traded alongside for the last two days, 50 higher.
    journal.upsertBars("NQZ26", "5m", series(T0 + 4 * DAY, 2, (d, i) => 20054 + d + i, () => 2000));

    const now = T0 + 5 * DAY + 6 * 300_000;
    const r = ensureCurrentContract(journal, "NQ", "NQZ26", 0.25, now);
    expect(r).toEqual({ rolled: true, from: "NQU26", offset: 50 });
    const rolls = journal.rolls("NQ");
    expect(rolls).toHaveLength(2);
    expect(rolls[1]?.ratio).toBeCloseTo(20054 / 20004, 4);
    // The stretch changes hands at the start of today's trading day.
    expect(rolls[1]?.t).toBe(T0 + 5 * DAY);
    const bars = journal.series("NQ", "5m", 0, Number.MAX_SAFE_INTEGER, 0.25);
    expect(bars).toHaveLength(6 * 12);
    expect(bars[0]?.c).toBe(20050);
    expect(bars.at(-1)?.c).toBe(20054 + 1 + 11);

    // Asking again changes nothing.
    expect(ensureCurrentContract(journal, "NQ", "NQZ26", 0.25, now).rolled).toBe(false);
    expect(journal.rolls("NQ")).toHaveLength(2);
  });

  it("records a step it cannot measure, and says so", () => {
    const journal = journalAt();
    journal.upsertBars("NQM26", "5m", series(T0 - 60 * DAY, 2, () => 19000, () => 1));
    journal.setRolls("NQ", [{ t: 0, from: null, to: "NQM26", offset: 0 }]);
    journal.upsertBars("NQZ26", "5m", series(T0, 1, () => 20000, () => 1));
    const r = ensureCurrentContract(journal, "NQ", "NQZ26", 0.25, T0 + 3_600_000);
    expect(r).toEqual({ rolled: true, from: "NQM26", offset: null });
    expect(journal.rolls("NQ")[1]).toMatchObject({ from: "NQM26", to: "NQZ26", offset: 0 });
  });

  it("starts a market nothing is known about", () => {
    const journal = journalAt();
    expect(ensureCurrentContract(journal, "NQ", "NQZ26", 0.25, T0)).toEqual({ rolled: true, from: null, offset: 0 });
    expect(journal.rolls("NQ")).toEqual([{ t: 0, from: null, to: "NQZ26", offset: 0, ratio: 1 }]);
  });
});
