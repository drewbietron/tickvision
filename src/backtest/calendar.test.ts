import { describe, expect, it } from "bun:test";
import { getInstrument } from "../core/instruments";
import { ctParts, DEFAULT_HOLIDAYS, isTradableTime, minutesToHardClose, sessionAt, sessionFor, tradingDay } from "../core/time";
import { generateBars } from "../market/synthetic";
import { seedStrategies } from "../strategies/library";
import { appendCalendar, BacktestRun, buildCalendar, computeSnapshots, runBacktest, trimCalendar } from "./engine";

const YEAR = 365 * 86_400_000;
const TO = Date.parse("2026-09-25T20:00:00Z");

describe("the session from one reading of the clock", () => {
  it("agrees with the trading day, tradability and minutes to close, across a year of five-minute bars", () => {
    const rules = { hardCloseMin: 15 * 60 + 10, holidays: new Set(DEFAULT_HOLIDAYS) };
    // Every five minutes for a year covers both daylight-saving changes and every holiday.
    for (let t = TO - YEAR; t <= TO; t += 300_000) {
      const s = sessionAt(t, rules);
      expect(s.day).toBe(tradingDay(t));
      expect(s.tradable).toBe(isTradableTime(t, rules));
      expect(s.minutesToClose).toBe(minutesToHardClose(t, rules));
    }
  });
});

describe("bar calendar and streamed runs", () => {
  const bars = generateBars({ symbol: "NQ", tf: "5m", from: TO - YEAR / 4, to: TO, startPrice: 20000, tickSize: 0.25, barVol: 0.0006, seed: 11 });
  const snaps = computeSnapshots(bars, "NQ", "5m");
  const session = { hardCloseMin: 15 * 60 + 10, holidays: new Set<string>() };

  it("gives the same answer fed a month at a time as all at once", () => {
    const cal = buildCalendar(bars, "5m", session);
    for (const spec of seedStrategies().slice(0, 6)) {
      const whole = runBacktest(bars, snaps, spec, getInstrument("NQ"), "5m", { session }, cal);
      const run = new BacktestRun(spec, getInstrument("NQ"), "5m", { session });
      // Uneven stretches, some a single bar, so breaks and fills fall on every kind of boundary.
      let i = 0;
      let n = 1;
      while (i < bars.length) {
        const j = Math.min(bars.length, i + n);
        const part = buildCalendar(bars.slice(i, j), "5m", session);
        run.push(bars.slice(i, j), snaps.slice(i, j), part);
        i = j;
        n = (n * 7) % 1_000 || 1;
      }
      const streamed = run.finish();
      expect(streamed.trades).toEqual(whole.trades);
      expect(streamed.signals).toBe(whole.signals);
      expect(streamed.bars).toBe(whole.bars);
      expect([streamed.from, streamed.to]).toEqual([whole.from, whole.to]);
    }
  });

  it("is the same whether built at once or added to, and can drop its oldest bars", () => {
    const whole = buildCalendar(bars, "5m", session);
    const grown = buildCalendar(bars.slice(0, 1000), "5m", session);
    appendCalendar(grown, bars.slice(1000), "5m", session);
    expect(grown).toEqual(whole);
    trimCalendar(grown, 300);
    expect(grown.day).toEqual(whole.day.slice(300));
    expect(grown.minutesToClose).toEqual(whole.minutesToClose.slice(300));
    expect(grown.tradableOpen.length).toBe(bars.length - 300);
  });

  it("shares one string per trading day", () => {
    const cal = buildCalendar(bars, "5m", session);
    const distinct = new Set(cal.day).size;
    expect(distinct).toBeGreaterThan(50);
    expect(distinct).toBeLessThan(cal.day.length / 50);
  });
});

describe("a market with its own hours, in a backtest", () => {
  const HE = getInstrument("HE");
  const session = { hardCloseMin: 15 * 60 + 10, holidays: new Set<string>() };
  // Six weeks of five-minute bars around the clock, as a record with an overnight session would have.
  const bars = generateBars({
    symbol: "HE",
    tf: "5m",
    from: Date.parse("2026-09-14T05:00:00Z"),
    to: Date.parse("2026-10-24T05:00:00Z"),
    startPrice: 90,
    tickSize: HE.tickSize,
    barVol: 0.0006,
    seed: 7,
  });

  it("marks a bar tradable only inside the market's hours", () => {
    const own = buildCalendar(bars, "5m", sessionFor(session, HE.hours));
    const account = buildCalendar(bars, "5m", session);
    const minute = (i: number) => ctParts((bars[i] as { t: number }).t).minuteOfDay;
    const open = bars.map((_, i) => i).filter((i) => own.tradableOpen[i]);
    expect(open.length).toBeGreaterThan(0);
    // Lean hogs: 08:30 to the 13:00 hard close
    expect(open.every((i) => minute(i) >= 8 * 60 + 30 && minute(i) < 13 * 60)).toBe(true);
    // The account's calendar holds through the night; the market's does not
    expect(account.tradableOpen.filter(Boolean).length).toBeGreaterThan(open.length * 3);
  });

  it("opens and holds trades only inside them", () => {
    const always = {
      id: "always-long",
      name: "Always long",
      description: "Buys whenever it may, to show where the calendar lets it.",
      side: "long" as const,
      entry: { left: "close", op: ">" as const, right: 0 },
      stop: { type: "atr" as const, mult: 1.5 },
      target: { type: "r" as const, mult: 2 },
      windows: [{ start: "00:05", end: "23:55" }],
      cooldownBars: 2,
      management: {},
    };
    const result = runBacktest(bars, computeSnapshots(bars, "HE", "5m"), always, HE, "5m", { session });
    expect(result.trades.length).toBeGreaterThan(0);
    for (const t of result.trades) {
      const entry = ctParts(t.entryT).minuteOfDay;
      const exit = ctParts(t.exitT).minuteOfDay;
      expect(entry).toBeGreaterThanOrEqual(8 * 60 + 30);
      expect(entry).toBeLessThan(13 * 60);
      expect(exit).toBeLessThanOrEqual(13 * 60);
      // Opened and closed on the same day: nothing is carried past the close
      expect(tradingDay(t.exitT)).toBe(tradingDay(t.entryT));
    }
  });
});
