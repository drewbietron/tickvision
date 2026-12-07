import { describe, expect, it } from "bun:test";
import type { Bar } from "../core/types";
import { contractId, parseContractId, previousContracts, stitch } from "./continuous";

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

describe("contract ids", () => {
  it("reads and writes the gateway's form", () => {
    const p = parseContractId("CON.F.US.MCLE.X26");
    expect(p).toEqual({ prefix: "CON.F.US", root: "MCLE", month: "X", year: 26 });
    expect(contractId(p!)).toBe("CON.F.US.MCLE.X26");
    expect(parseContractId("nonsense")).toBeNull();
  });

  it("steps back through the calendar months, across a year end", () => {
    expect(previousContracts("CON.F.US.MBT.V26", 3)).toEqual([
      "CON.F.US.MBT.U26",
      "CON.F.US.MBT.Q26",
      "CON.F.US.MBT.N26",
    ]);
    expect(previousContracts("CON.F.US.MNQ.H27", 4)).toEqual([
      "CON.F.US.MNQ.G27",
      "CON.F.US.MNQ.F27",
      "CON.F.US.MNQ.Z26",
      "CON.F.US.MNQ.X26",
    ]);
  });
});

describe("joining contracts", () => {
  // The old contract trades heavily for five days, then fades; the new one
  // trades lightly at first and takes over on day 5. The new contract is
  // priced 10 higher throughout (the carry).
  const old = {
    contractId: "CON.F.US.MBT.U26",
    bars: series(T0, 8, (d, i) => 100 + d * 2 + i * 0.1, (d) => (d < 5 ? 1000 : 50)),
  };
  const current = {
    contractId: "CON.F.US.MBT.V26",
    bars: series(T0, 10, (d, i) => 110 + d * 2 + i * 0.1, (d) => (d < 5 ? 100 : 1500)),
  };

  it("takes each day from the contract that traded most", () => {
    const s = stitch([current, old]);
    expect(s.segments.map((x) => [x.contractId, x.bars])).toEqual([
      ["CON.F.US.MBT.U26", 60],
      ["CON.F.US.MBT.V26", 60],
    ]);
    expect(s.bars).toHaveLength(120);
  });

  it("shifts the older contract so the series does not jump at the roll", () => {
    const s = stitch([current, old]);
    expect(s.rolls).toHaveLength(1);
    expect(s.rolls[0]).toMatchObject({ from: "CON.F.US.MBT.U26", to: "CON.F.US.MBT.V26", offset: 10 });
    // Day 4 is the old contract shifted up by 10; day 5 is the new contract as it was.
    const day4 = s.bars.filter((b) => b.t >= T0 + 4 * DAY && b.t < T0 + 5 * DAY);
    const day5 = s.bars.filter((b) => b.t >= T0 + 5 * DAY && b.t < T0 + 6 * DAY);
    expect(day4[0]?.c).toBeCloseTo(118, 9);
    expect(day5[0]?.c).toBeCloseTo(120, 9);
    // A price series with a steady drift and no gap at the join
    const closes = s.bars.map((b) => b.c);
    const jumps = closes.slice(1).map((c, i) => c - (closes[i] as number)).filter((j) => Math.abs(j) > 1);
    expect(jumps).toEqual([]);
  });

  it("keeps the older contract's prices when the two agree", () => {
    const same = { ...current, bars: series(T0, 10, (d, i) => 100 + d * 2 + i * 0.1, (d) => (d < 5 ? 100 : 1500)) };
    const s = stitch([same, old]);
    expect(s.rolls[0]?.offset).toBe(0);
    expect(s.bars[0]).toEqual(old.bars[0] as Bar);
  });

  it("never goes back to an older contract once a newer one has taken over", () => {
    // The old contract has a burst of volume after the roll, as an expiring
    // contract can. It must not become the front again.
    const burst = {
      ...old,
      bars: series(T0, 8, (d, i) => 100 + d * 2 + i * 0.1, (d) => (d < 5 || d === 7 ? 1000 : 50)),
    };
    const s = stitch([current, burst]);
    expect(s.segments.map((x) => x.contractId)).toEqual(["CON.F.US.MBT.U26", "CON.F.US.MBT.V26"]);
    expect(s.rolls).toHaveLength(1);
  });

  it("does not take one day's burst in a far month for a roll", () => {
    // The front trades every day. A far month out-trades it on day 3 alone,
    // then is not heard from until it takes over on day 8.
    const near = {
      contractId: "CON.F.US.NGE.Z21",
      bars: series(T0, 10, (d, i) => 5 + d * 0.01 + i * 0.001, (d) => (d < 8 ? 1000 : 50)),
    };
    const far = {
      contractId: "CON.F.US.NGE.K22",
      bars: [
        ...series(T0 + 3 * DAY, 1, (_d, i) => 4 + i * 0.001, () => 5000),
        ...series(T0 + 8 * DAY, 2, (d, i) => 4.1 + d * 0.01 + i * 0.001, () => 2000),
      ],
    };
    const s = stitch([far, near]);
    expect(s.segments.map((x) => [x.contractId.slice(-3), x.bars])).toEqual([
      ["Z21", 96],
      ["K22", 24],
    ]);
    expect(s.rolls).toHaveLength(1);
    // No day is lost where the burst was.
    expect(new Set(s.bars.map((b) => Math.floor((b.t - T0) / DAY))).size).toBe(10);
  });

  it("rolls at once when the front has stopped trading, however little the next one trades", () => {
    const ended = { contractId: "CON.F.US.MBT.U26", bars: series(T0, 4, (d, i) => 100 + d + i * 0.1, () => 1000) };
    const next = { contractId: "CON.F.US.MBT.V26", bars: series(T0 + 4 * DAY, 3, (d, i) => 110 + d + i * 0.1, () => 10) };
    const s = stitch([next, ended]);
    expect(s.segments.map((x) => [x.contractId.slice(-3), x.bars])).toEqual([
      ["U26", 48],
      ["V26", 36],
    ]);
  });

  it("measures the shift on an earlier day when the two did not trade side by side at the roll", () => {
    // Side by side on days 0 to 2; the old one alone on days 3 and 4; the new one alone from day 5.
    const first = { contractId: "CON.F.US.CPE.N26", bars: series(T0, 5, (d, i) => 100 + d * 2 + i * 0.1, () => 1000) };
    const second = {
      contractId: "CON.F.US.CPE.U26",
      bars: [
        ...series(T0, 3, (d, i) => 110 + d * 2 + i * 0.1, () => 100),
        ...series(T0 + 5 * DAY, 3, (d, i) => 120 + d * 2 + i * 0.1, () => 1500),
      ],
    };
    const s = stitch([second, first]);
    expect(s.rolls).toHaveLength(1);
    expect(s.rolls[0]?.offset).toBeCloseTo(10, 9);
    expect(s.rolls[0]?.ratio).not.toBeNull();
  });

  it("accumulates the shift across two rolls", () => {
    const oldest = {
      contractId: "CON.F.US.MBT.Q26",
      bars: series(T0 - 4 * DAY, 6, (d, i) => 90 + d * 2 + i * 0.1, (d) => (d < 4 ? 1000 : 10)),
    };
    // The middle contract: priced 5 above the oldest; the newest 10 above the middle.
    const middle = {
      contractId: "CON.F.US.MBT.U26",
      bars: series(T0 - 4 * DAY, 12, (d, i) => 95 + d * 2 + i * 0.1, (d) => (d < 4 ? 100 : d < 9 ? 1000 : 50)),
    };
    const newest = {
      contractId: "CON.F.US.MBT.V26",
      bars: series(T0 - 4 * DAY, 14, (d, i) => 105 + d * 2 + i * 0.1, (d) => (d < 9 ? 100 : 1500)),
    };
    const s = stitch([newest, middle, oldest]);
    expect(s.rolls.map((r) => [r.from.slice(-3), r.to.slice(-3), r.offset])).toEqual([
      ["Q26", "U26", 5],
      ["U26", "V26", 10],
    ]);
    // The oldest contract is shifted by both rolls
    expect(s.bars[0]?.c).toBeCloseTo(90 + 15, 9);
    const closes = s.bars.map((b) => b.c);
    const jumps = closes.slice(1).map((c, i) => c - (closes[i] as number)).filter((j) => Math.abs(j) > 1);
    expect(jumps).toEqual([]);
  });

  it("rounds the shift to the tick, so shifted prices stay on the grid", () => {
    const off = { ...current, bars: series(T0, 10, (d, i) => 110.3 + d * 2 + i * 0.25, (d) => (d < 5 ? 100 : 1500)) };
    const onGrid = { ...old, bars: series(T0, 8, (d, i) => 100 + d * 2 + i * 0.25, (d) => (d < 5 ? 1000 : 50)) };
    const s = stitch([off, onGrid], 0.25);
    expect(s.rolls[0]?.offset).toBe(10.25);
    const shifted = s.bars.filter((b) => b.t < T0 + 5 * DAY);
    expect(shifted.length).toBe(60);
    for (const b of shifted) expect(Math.abs(b.c / 0.25 - Math.round(b.c / 0.25))).toBeLessThan(1e-9);
  });

  it("uses no shift when the contracts never overlap", () => {
    const apart = { ...old, bars: old.bars.filter((b) => b.t < T0 + 3 * DAY) };
    const later = { ...current, bars: current.bars.filter((b) => b.t >= T0 + 5 * DAY) };
    const s = stitch([later, apart]);
    expect(s.rolls[0]?.offset).toBe(0);
    expect(s.bars).toHaveLength(36 + 60);
  });

  it("copes with a contract that has no bars", () => {
    const s = stitch([current, { contractId: "CON.F.US.MBT.X26", bars: [] }, old]);
    expect(s.segments).toHaveLength(2);
    expect(stitch([]).bars).toEqual([]);
  });
});
