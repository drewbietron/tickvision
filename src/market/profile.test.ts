import { describe, expect, it } from "bun:test";
import type { Bar } from "../core/types";
import {
  SESSION_WINDOWS,
  autoRowTicks,
  buildProfile,
  compositeProfile,
  profileSeries,
  splitSessions,
  type ProfileOptions,
} from "./profile";

// September is daylight time: Central is UTC-5.
const ct = (day: string, hm: string) => Date.parse(`${day}T${hm}:00-05:00`);
const bar = (t: number, l: number, h: number, v = 100, o = l, c = h): Bar => ({ t, o, h, l, c, v });

const RTH: ProfileOptions = {
  tickSize: 1,
  rowTicks: 1,
  periodMin: 30,
  window: SESSION_WINDOWS.rth,
  now: ct("2026-10-01", "00:00"),
};

describe("splitSessions", () => {
  it("keys the Sunday evening session to Monday", () => {
    const bars = [bar(ct("2026-09-27", "17:00"), 1, 2), bar(ct("2026-09-28", "09:00"), 1, 2)];
    const s = splitSessions(bars, SESSION_WINDOWS.eth);
    expect([...s.keys()]).toEqual(["2026-09-28"]);
    expect(s.get("2026-09-28")?.length).toBe(2);
  });

  it("keeps only the bars inside the window", () => {
    const bars = [
      bar(ct("2026-09-28", "08:25"), 1, 2),
      bar(ct("2026-09-28", "08:30"), 1, 2),
      bar(ct("2026-09-28", "14:55"), 1, 2),
      bar(ct("2026-09-28", "15:00"), 1, 2),
    ];
    expect(splitSessions(bars, SESSION_WINDOWS.rth).get("2026-09-28")?.length).toBe(2);
    expect(splitSessions(bars, SESSION_WINDOWS.on).get("2026-09-28")?.length).toBe(1);
  });
});

describe("buildProfile", () => {
  it("prints a letter per period on every row it traded", () => {
    const bars = [
      bar(ct("2026-09-28", "08:30"), 100, 103), // A: 100-103
      bar(ct("2026-09-28", "08:55"), 101, 104), // still A: widens to 104
      bar(ct("2026-09-28", "09:00"), 102, 105), // B: 102-105
    ];
    const p = buildProfile("2026-09-28", bars, RTH);
    expect(p).not.toBeNull();
    const rows = Object.fromEntries(p!.rows.map((r) => [r.price, r.letters]));
    expect(rows).toEqual({ 105: "B", 104: "AB", 103: "AB", 102: "AB", 101: "A", 100: "A" });
    expect(p!.rows[0]?.price).toBe(105);
    expect(p!.tpo).toBe(9);
    expect(p!.periods.map((x) => x.letter)).toEqual(["A", "B"]);
    expect(p!.open).toBe(100);
    expect(p!.close).toBe(105);
  });

  it("finds the point of control and a 70% value area", () => {
    // Letters stack at 104-106; the tails thin out either side.
    const ranges: [number, number][] = [
      [100, 110],
      [103, 107],
      [104, 106],
      [104, 106],
      [104, 105],
      [105, 106],
    ];
    const bars = ranges.map(([l, h], i) => bar(ct("2026-09-28", "08:30") + i * 30 * 60_000, l, h));
    const p = buildProfile("2026-09-28", bars, RTH)!;
    expect(p.value.poc).toBe(105);
    const inside = p.rows.filter((r) => r.price >= p.value.val && r.price <= p.value.vah);
    const held = inside.reduce((a, r) => a + r.tpo, 0);
    expect(held / p.tpo).toBeGreaterThanOrEqual(0.7);
    expect(p.value.vah).toBeLessThan(110);
    expect(p.value.val).toBeGreaterThan(100);
  });

  it("groups prices into rows of several ticks", () => {
    const opts = { ...RTH, tickSize: 0.25, rowTicks: 4 };
    const p = buildProfile("2026-09-28", [bar(ct("2026-09-28", "08:30"), 100.25, 102.75)], opts)!;
    expect(p.rows.map((r) => r.price)).toEqual([102, 101, 100]);
  });

  it("reads the initial balance, its extension and the day's shape", () => {
    // A narrow first hour, then a steady climb that closes on its high.
    const bars = [
      bar(ct("2026-09-28", "08:30"), 100, 104),
      bar(ct("2026-09-28", "09:00"), 101, 105),
      bar(ct("2026-09-28", "09:30"), 104, 108),
      bar(ct("2026-09-28", "10:00"), 107, 111),
      bar(ct("2026-09-28", "10:30"), 110, 114),
      bar(ct("2026-09-28", "11:00"), 112, 116, 100, 112, 116),
    ];
    const p = buildProfile("2026-09-28", bars, { ...RTH, classify: true })!;
    expect(p.ib).toEqual({ high: 105, low: 100 });
    expect(p.extension).toEqual({ up: 11, down: 0 });
    expect(p.dayType).toBe("Trend");
  });

  it("calls a day that extends both ways neutral", () => {
    const bars = [
      bar(ct("2026-09-28", "08:30"), 100, 104),
      bar(ct("2026-09-28", "09:00"), 100, 104),
      bar(ct("2026-09-28", "10:00"), 102, 107),
      bar(ct("2026-09-28", "11:00"), 97, 102, 100, 102, 101),
    ];
    expect(buildProfile("2026-09-28", bars, { ...RTH, classify: true })!.dayType).toBe("Neutral");
  });

  it("names no shape while the session is still trading", () => {
    const bars = [bar(ct("2026-09-28", "08:30"), 100, 104), bar(ct("2026-09-28", "09:00"), 100, 110)];
    const p = buildProfile("2026-09-28", bars, { ...RTH, classify: true, now: ct("2026-09-28", "09:40") })!;
    expect(p.complete).toBe(false);
    expect(p.dayType).toBeNull();
  });

  it("marks tails, single prints and poor extremes", () => {
    const bars = [
      bar(ct("2026-09-28", "08:30"), 100, 103), // A
      bar(ct("2026-09-28", "09:00"), 102, 103), // B
      bar(ct("2026-09-28", "09:30"), 102, 107), // C: 104-107 printed once
      bar(ct("2026-09-28", "10:00"), 107, 109), // D
      bar(ct("2026-09-28", "10:30"), 108, 109), // E
    ];
    const p = buildProfile("2026-09-28", bars, RTH)!;
    // 100-101 only A: a buying tail of two rows.
    expect(p.tails.bottom).toBe(2);
    expect(p.tails.top).toBe(0);
    expect(p.poor.high).toBe(true);
    expect(p.poor.low).toBe(false);
    expect(p.singles).toEqual([{ low: 104, high: 106 }]);
  });

  it("spreads volume evenly over each bar's range", () => {
    const p = buildProfile("2026-09-28", [bar(ct("2026-09-28", "08:30"), 100, 103, 400)], RTH)!;
    expect(p.rows.map((r) => r.volume)).toEqual([100, 100, 100, 100]);
    expect(p.volume).toBe(400);
  });
});

describe("compositeProfile", () => {
  it("adds up letters and volume across sessions", () => {
    const a = buildProfile("2026-09-28", [bar(ct("2026-09-28", "08:30"), 100, 101, 20)], RTH)!;
    const b = buildProfile("2026-09-29", [bar(ct("2026-09-29", "08:30"), 101, 102, 20)], RTH)!;
    const c = compositeProfile([a, b], RTH)!;
    expect(c.key).toBe("2026-09-28..2026-09-29");
    expect(c.rows.map((r) => [r.price, r.tpo])).toEqual([
      [102, 1],
      [101, 2],
      [100, 1],
    ]);
    expect(c.value.poc).toBe(101);
    expect(c.volume).toBe(40);
  });
});

describe("profileSeries", () => {
  const days = ["2026-09-24", "2026-09-25", "2026-09-28", "2026-09-29"];
  const bars = days.flatMap((d, i) => [
    bar(ct(d, "08:30"), 100 + i * 10, 104 + i * 10),
    bar(ct(d, "09:00"), 101 + i * 10, 103 + i * 10),
  ]);

  it("takes the last sessions up to a day", () => {
    const s = profileSeries(bars, { ...RTH, rowTicks: 1, count: 2, to: "2026-09-28" });
    expect(s.sessions.map((p) => p.key)).toEqual(["2026-09-25", "2026-09-28"]);
  });

  it("takes a range of days", () => {
    const s = profileSeries(bars, { ...RTH, rowTicks: 1, from: "2026-09-25", to: "2026-09-29" });
    expect(s.sessions.map((p) => p.key)).toEqual(["2026-09-25", "2026-09-28", "2026-09-29"]);
  });

  it("says where each session opened against the one before", () => {
    const s = profileSeries(bars, { ...RTH, rowTicks: 1, count: 1, to: "2026-09-25" });
    // Opened at 110, above the prior day's 100-104 range and value.
    expect(s.sessions[0]?.openedVs).toEqual({ value: "above", range: "outside" });
  });

  it("marks a point of control naked until later trade reaches it", () => {
    const s = profileSeries(bars, { ...RTH, rowTicks: 1, count: 4 });
    // Each day trades above the one before, so no earlier POC is revisited.
    expect(s.sessions.map((p) => p.naked)).toEqual([true, true, true, true]);
    const back = [...bars, bar(ct("2026-09-30", "08:30"), 90, 140)];
    const t = profileSeries(back, { ...RTH, rowTicks: 1, count: 4, to: "2026-09-29" });
    expect(t.sessions.map((p) => p.naked)).toEqual([false, false, false, false]);
  });

  it("fits the range into about the rows asked for", () => {
    const s = profileSeries(bars, { ...RTH, rowTicks: null, targetRows: 10, count: 4 });
    // 100 to 134 is 34 ticks; 10 rows need 3.4 ticks each, so 4.
    expect(s.rowTicks).toBe(4);
    expect(s.rowSize).toBe(4);
  });

  it("builds a composite when asked", () => {
    const s = profileSeries(bars, { ...RTH, rowTicks: 1, count: 2, composite: true });
    expect(s.composite?.days).toEqual(["2026-09-28", "2026-09-29"]);
  });
});

describe("autoRowTicks", () => {
  it("rounds up to a size that gives round prices", () => {
    expect(autoRowTicks(100, 0.25, 80)).toBe(5);
    expect(autoRowTicks(400, 0.25, 80)).toBe(20);
    expect(autoRowTicks(1, 0.25, 80)).toBe(1);
  });
});
