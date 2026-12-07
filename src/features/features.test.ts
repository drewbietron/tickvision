import { describe, expect, it } from "bun:test";
import { ctParts, tradingDay } from "../core/time";
import type { Bar } from "../core/types";
import { generateBars } from "../market/synthetic";
import { FEATURE_NAMES, FeatureEngine, VolumeProfile } from "./featureEngine";
import { Adx, Atr, Ema, RollingWindow, Rsi, Vwap } from "./indicators";
import { classifyRegime } from "./regime";

describe("Ema", () => {
  it("seeds with a simple average then smooths", () => {
    const ema = new Ema(3);
    ema.update(1);
    ema.update(2);
    expect(ema.update(3)).toBeCloseTo(2, 10); // SMA(1,2,3)
    // k = 0.5 -> 4*0.5 + 2*0.5
    expect(ema.update(4)).toBeCloseTo(3, 10);
    expect(ema.ready).toBe(true);
  });

  it("converges to a constant input", () => {
    const ema = new Ema(10);
    let v = 0;
    for (let i = 0; i < 200; i++) v = ema.update(42);
    expect(v).toBeCloseTo(42, 8);
  });
});

describe("Atr", () => {
  it("equals the bar range when bars do not gap", () => {
    const atr = new Atr(5);
    let v = 0;
    for (let i = 0; i < 50; i++) v = atr.update(102, 100, 101);
    expect(v).toBeCloseTo(2, 8);
  });

  it("uses true range when a bar gaps away from the prior close", () => {
    const atr = new Atr(1);
    atr.update(101, 100, 100);
    // gap up: high 111, low 110, prev close 100 -> TR = 11
    expect(atr.update(111, 110, 110)).toBeCloseTo(11, 8);
  });
});

describe("Rsi", () => {
  it("is 100 for a series that only rises and 0 for one that only falls", () => {
    const up = new Rsi(14);
    const down = new Rsi(14);
    let u = 0;
    let d = 0;
    for (let i = 0; i < 60; i++) {
      u = up.update(100 + i);
      d = down.update(100 - i);
    }
    expect(u).toBeCloseTo(100, 5);
    expect(d).toBeCloseTo(0, 5);
  });

  it("sits near 50 for alternating equal moves", () => {
    const rsi = new Rsi(14);
    let v = 0;
    for (let i = 0; i < 200; i++) v = rsi.update(100 + (i % 2));
    expect(v).toBeGreaterThan(45);
    expect(v).toBeLessThan(55);
  });
});

describe("Adx", () => {
  it("is high in a steady trend with +DI above -DI", () => {
    const adx = new Adx(14);
    let v = { adx: 0, plusDi: 0, minusDi: 0 };
    for (let i = 0; i < 120; i++) v = adx.update(101 + i, 99 + i, 100 + i);
    expect(v.adx).toBeGreaterThan(60);
    expect(v.plusDi).toBeGreaterThan(v.minusDi);
  });

  it("is low when price oscillates without direction", () => {
    const adx = new Adx(14);
    let v = { adx: 0, plusDi: 0, minusDi: 0 };
    for (let i = 0; i < 200; i++) {
      const base = 100 + (i % 2 === 0 ? 1 : -1);
      v = adx.update(base + 1, base - 1, base);
    }
    expect(v.adx).toBeLessThan(20);
  });
});

describe("RollingWindow", () => {
  it("keeps only the most recent values", () => {
    const w = new RollingWindow(3);
    [1, 2, 3, 4, 5].forEach((x) => w.push(x));
    expect([...w.values()]).toEqual([3, 4, 5]);
    expect(w.mean()).toBe(4);
    expect(w.max()).toBe(5);
    expect(w.min()).toBe(3);
    expect(w.ago(0)).toBe(5);
    expect(w.ago(2)).toBe(3);
    expect(w.ago(3)).toBeUndefined();
  });

  it("computes percentile rank and standard deviation", () => {
    const w = new RollingWindow(4);
    [2, 4, 4, 6].forEach((x) => w.push(x));
    expect(w.percentileRank(4)).toBe(0.75);
    expect(w.stdev()).toBeCloseTo(Math.sqrt(2), 10);
  });
});

describe("Vwap", () => {
  it("weights price by volume and resets", () => {
    const v = new Vwap();
    v.update(10, 10, 10, 100);
    v.update(20, 20, 20, 300);
    expect(v.value).toBeCloseTo(17.5, 10);
    v.reset();
    v.update(30, 30, 30, 50);
    expect(v.value).toBeCloseTo(30, 10);
  });
});

const BARS = generateBars({
  symbol: "NQ",
  tf: "5m",
  from: Date.parse("2026-08-03T00:00:00Z"),
  to: Date.parse("2026-08-21T00:00:00Z"),
  startPrice: 20000,
  tickSize: 0.25,
  barVol: 0.0006,
  seed: 7,
});

describe("FeatureEngine", () => {
  it("emits nothing during warmup, then a snapshot per bar", () => {
    const fe = new FeatureEngine("NQ", "5m", { warmupBars: 50 });
    const out = BARS.slice(0, 60).map((b) => fe.update(b));
    expect(out.slice(0, 49).every((s) => s === null)).toBe(true);
    expect(out[49]).not.toBeNull();
    expect(out[59]?.closeT).toBe((BARS[59] as Bar).t + 300_000);
  });

  const FLOW = ["delta_ratio", "delta_ratio_3", "cvd_session", "cvd_rth"];
  // Order flow as the trade stream would record it: more bought on up bars.
  const withFlow = (b: Bar): Bar => {
    const buyShare = b.c >= b.o ? 0.6 : 0.4;
    return { ...b, bv: Math.round(b.v * buyShare), sv: b.v - Math.round(b.v * buyShare) };
  };

  it("produces every documented feature as a finite number when bars carry order flow", () => {
    const fe = new FeatureEngine("NQ", "5m");
    // End in regular hours, where every feature has a value.
    const bars = BARS.map(withFlow);
    const end = bars.findLastIndex((b) => ctParts(b.t).minuteOfDay >= 11 * 60 && ctParts(b.t).minuteOfDay < 14 * 60);
    const last = bars.slice(0, end + 1).map((b) => fe.update(b)).at(-1);
    expect(last).toBeTruthy();
    for (const name of FEATURE_NAMES) {
      const v = last!.f[name];
      expect(v).toBeDefined();
      expect(Number.isFinite(v as number)).toBe(true);
    }
  });

  it("leaves order flow features out where there is no flow, and only those", () => {
    const fe = new FeatureEngine("NQ", "5m");
    const last = BARS.map((b) => fe.update(b)).at(-1);
    for (const name of FEATURE_NAMES) {
      if (FLOW.includes(name)) expect(last!.f[name]).toBeUndefined();
      else expect(Number.isFinite(last!.f[name] as number)).toBe(true);
    }
  });

  it("reads delta from the flow, and needs flow for the whole session to sum it", () => {
    const fe = new FeatureEngine("NQ", "5m");
    const bars = BARS.map(withFlow);
    // A gap in the flow midway through the data.
    const gap = Math.floor(bars.length / 2);
    const { bv: _b, sv: _s, ...bare } = bars[gap] as Bar;
    bars[gap] = bare;
    const snaps = bars.map((b) => fe.update(b));
    const up = snaps.findLast((x) => x && x.f.bar_dir === 1 && x.f.delta_ratio !== undefined);
    expect(up!.f.delta_ratio).toBeCloseTo(0.2, 1);
    // The session with the gap has no cumulative delta after it.
    const afterGap = snaps[gap + 1];
    expect(afterGap?.f.delta_ratio).toBeDefined();
    expect(afterGap?.f.delta_ratio_3).toBeUndefined();
    if (tradingDay((bars[gap + 1] as Bar).t) === tradingDay((bars[gap] as Bar).t)) {
      expect(afterGap?.f.cvd_session).toBeUndefined();
    }
  });

  it("has no look-ahead: features at bar i do not depend on later bars", () => {
    const a = new FeatureEngine("NQ", "5m");
    const b = new FeatureEngine("NQ", "5m");
    const cut = 400;
    const first = BARS.slice(0, cut).map((bar) => a.update(bar));
    const full = BARS.map((bar) => b.update(bar));
    const expected = first[cut - 1] ?? null;
    expect(expected).not.toBeNull();
    expect(full[cut - 1] ?? null).toEqual(expected);
  });

  it("excludes the current bar from the Donchian channel", () => {
    const fe = new FeatureEngine("X", "5m", { warmupBars: 1 });
    const t0 = Date.parse("2026-09-29T14:00:00Z");
    const flat = (i: number, h: number): Bar => ({
      t: t0 + i * 300_000,
      o: 100,
      h,
      l: 99,
      c: 100,
      v: 10,
    });
    for (let i = 0; i < 25; i++) fe.update(flat(i, 101));
    const snap = fe.update(flat(25, 150));
    expect(snap!.f.donchian_high).toBe(101);
    expect(snap!.f.high).toBe(150);
  });

  it("builds the opening range from the first 30 minutes of regular hours", () => {
    const fe = new FeatureEngine("X", "5m", { warmupBars: 1 });
    // 08:00 CT on 2026-09-29 is 13:00Z
    const t0 = Date.parse("2026-09-29T13:00:00Z");
    const mk = (i: number, h: number, l: number): Bar => ({
      t: t0 + i * 300_000,
      o: (h + l) / 2,
      h,
      l,
      c: (h + l) / 2,
      v: 100,
    });
    const snaps = [];
    // bars 0-5 are pre-market (08:00-08:30), 6-11 are the opening range
    for (let i = 0; i < 6; i++) snaps.push(fe.update(mk(i, 500, 400)));
    const orBars: [number, number][] = [
      [110, 100],
      [112, 101],
      [111, 99],
      [115, 105],
      [113, 104],
      [114, 106],
    ];
    orBars.forEach(([h, l], k) => snaps.push(fe.update(mk(6 + k, h, l))));
    const after = fe.update(mk(12, 130, 120));

    // Pre-market extremes must not leak into the opening range
    expect(after!.f.or_high).toBe(115);
    expect(after!.f.or_low).toBe(99);
    expect(after!.f.or_complete).toBe(1);
    // Mid-range (bar closing at 08:50) is not yet complete
    expect(snaps[9]!.f.or_complete).toBe(0);
    // The bar that closes exactly at 09:00 completes it
    expect(snaps[11]!.f.or_complete).toBe(1);
    expect(after!.f.on_high).toBe(500);
  });

  it("rolls prior-day levels at the 17:00 CT session open", () => {
    const fe = new FeatureEngine("X", "1h", { warmupBars: 1 });
    // Tuesday 2026-09-29 10:00 CT and 14:00 CT, then the 17:00 CT reopen
    fe.update({ t: Date.parse("2026-09-29T15:00:00Z"), o: 100, h: 120, l: 90, c: 110, v: 1 });
    fe.update({ t: Date.parse("2026-09-29T19:00:00Z"), o: 110, h: 115, l: 95, c: 105, v: 1 });
    const next = fe.update({ t: Date.parse("2026-09-29T22:00:00Z"), o: 105, h: 108, l: 104, c: 106, v: 1 });
    expect(next!.f.prior_high).toBe(120);
    expect(next!.f.prior_low).toBe(90);
    expect(next!.f.prior_close).toBe(105);
    expect(next!.f.day_high).toBe(108);
  });
});

describe("classifyRegime", () => {
  const base = { close: 100, ema20: 100, ema50: 100, adx: 15, atr_pctile: 0.5 };

  it("labels trends by ADX and moving average alignment", () => {
    expect(classifyRegime({ ...base, adx: 30, ema20: 99, ema50: 98, close: 100 })).toBe("trending_up");
    expect(classifyRegime({ ...base, adx: 30, ema20: 101, ema50: 102, close: 100 })).toBe("trending_down");
  });

  it("labels low-trend markets by volatility", () => {
    expect(classifyRegime({ ...base, atr_pctile: 0.9 })).toBe("volatile");
    expect(classifyRegime({ ...base, atr_pctile: 0.1 })).toBe("quiet");
    expect(classifyRegime(base)).toBe("ranging");
  });
});

describe("market profile", () => {
  const DAY = 86_400_000;
  // Monday 2026-09-28, 08:30 CT: the regular-hours open
  const RTH_OPEN = Date.parse("2026-09-28T13:30:00Z");
  const bar = (t: number, price: number, v: number, range = 1): Bar => ({
    t,
    o: price,
    h: price + range / 2,
    l: price - range / 2,
    c: price,
    v,
  });

  it("finds the point of control and a 70% value area", () => {
    const p = new VolumeProfile();
    p.reset(1);
    // Volume piles up at 100, tails off either side; each bar trades at one price
    for (const [price, v] of [[96, 10], [97, 20], [98, 60], [99, 100], [100, 200], [101, 90], [102, 40], [103, 15]] as const) {
      p.add({ t: 0, o: price, h: price, l: price, c: price, v });
    }
    const r = p.read()!;
    expect(r.poc).toBeCloseTo(100.5, 6); // the middle of the bucket [100, 101)
    // 200 + 100 + 90 = 390 of 535 is 73%: the area is [99, 102)
    expect(r.val).toBeCloseTo(99, 6);
    expect(r.vah).toBeCloseTo(102, 6);
    expect(p.read()).toEqual(r);
    expect(new VolumeProfile().read()).toBeNull();
  });

  it("carries yesterday's profile into today, and builds today's as it goes", () => {
    const fe = new FeatureEngine("NQ", "5m", { warmupBars: 5 });
    // Yesterday: an evening session, then a regular session that traded most at 200
    const yesterday = RTH_OPEN - DAY;
    let t = yesterday - 15 * 3_600_000; // 17:30 CT the evening before
    for (let i = 0; i < 100; i++, t += 300_000) fe.update(bar(t, 195 + (i % 7), 50));
    t = yesterday;
    for (let i = 0; i < 78; i++, t += 300_000) fe.update(bar(t, i % 5 === 0 ? 205 : 200, i % 5 === 0 ? 100 : 400));
    // Today, first bar of regular hours opens below yesterday's value
    const snap = fe.update(bar(RTH_OPEN, 190, 300))!;
    // Bars spread their volume over their range, so the point lands within a bar's width
    expect(Math.abs((snap.f.poc as number) - 200)).toBeLessThan(1);
    expect(snap.f.val as number).toBeLessThan(snap.f.poc as number);
    expect(snap.f.vah as number).toBeGreaterThan(snap.f.poc as number);
    expect(snap.f.value_pos).toBe(-1);
    expect(snap.f.open_vs_value).toBe(-1);
    expect(snap.f.accept_below).toBe(1);
    expect(snap.f.accept_above).toBe(0);
    expect(snap.f.ib_complete).toBe(0);
    // Today's own profile starts fresh at today's prices
    expect(Math.abs((snap.f.dev_poc as number) - 190)).toBeLessThan(1);
  });

  it("forms the initial balance over the first hour and measures extension beyond it", () => {
    const fe = new FeatureEngine("NQ", "5m", { warmupBars: 5 });
    let t = RTH_OPEN - 3 * 3_600_000;
    for (let i = 0; i < 36; i++, t += 300_000) fe.update(bar(t, 100, 50));
    // First hour: 12 bars between 98 and 102
    let last = fe.update(bar(RTH_OPEN, 100, 100, 4))!;
    for (let i = 1; i < 12; i++) last = fe.update(bar(RTH_OPEN + i * 300_000, 100, 100, 4))!;
    expect(last.f.ib_complete).toBe(1);
    expect(last.f.ib_high).toBeCloseTo(102, 6);
    expect(last.f.ib_low).toBeCloseTo(98, 6);
    expect(last.f.ib_ext_up).toBe(0);
    // Then a push to 104: half an initial-balance width above it
    last = fe.update(bar(RTH_OPEN + 12 * 300_000, 103.5, 200, 1))!;
    expect(last.f.ib_ext_up).toBeCloseTo(0.5, 6);
    expect(last.f.ib_ext_down).toBe(0);
    // An earlier bar, before the hour was up, did not have the balance complete
    const early = fe.update(bar(RTH_OPEN + DAY, 100, 100))!;
    expect(early.f.ib_complete).toBe(0);
  });

  it("draws 30-minute periods and hands over the prior period's range and half-back", () => {
    const fe = new FeatureEngine("NQ", "5m", { warmupBars: 5 });
    let t = RTH_OPEN - 3 * 3_600_000;
    let last = fe.update(bar(t, 100, 50))!;
    for (let i = 0; i < 36; i++, t += 300_000) last = fe.update(bar(t, 100, 50))!;
    expect(last.f.period_index).toBe(-1);
    // Period A: six bars between 98 and 102
    for (let i = 0; i < 6; i++) last = fe.update(bar(RTH_OPEN + i * 300_000, 100, 100, 4))!;
    expect(last.f.period_index).toBe(0);
    expect(last.f.period_high).toBe(100); // nothing has completed yet: the bar's own close
    expect(last.f.one_timeframing).toBe(0);
    // The first bar of B completes A
    last = fe.update(bar(RTH_OPEN + 6 * 300_000, 101, 100, 2))!;
    expect(last.f.period_index).toBe(1);
    expect(last.f.period_high).toBeCloseTo(102, 6);
    expect(last.f.period_low).toBeCloseTo(98, 6);
    expect(last.f.period_half_back).toBeCloseTo(100, 6);
    expect(last.f.day_half_back).toBeCloseTo(100, 6);
    // Outside regular hours the index is -1. The bar after the close
    // completes the last period, here B's single bar from 100 to 102.
    last = fe.update(bar(RTH_OPEN + 6.5 * 3_600_000, 101, 100, 2))!;
    expect(last.f.period_index).toBe(-1);
    expect(last.f.period_half_back).toBeCloseTo(101, 6);
  });

  it("counts one-timeframing as periods that hold above (or below) the period before", () => {
    const fe = new FeatureEngine("NQ", "5m", { warmupBars: 5 });
    let t = RTH_OPEN - 3 * 3_600_000;
    for (let i = 0; i < 36; i++, t += 300_000) fe.update(bar(t, 100, 50));
    const period = (index: number, price: number, range: number) => {
      let last = null as ReturnType<FeatureEngine["update"]>;
      for (let i = 0; i < 6; i++) last = fe.update(bar(RTH_OPEN + (index * 6 + i) * 300_000, price, 100, range));
      return last!;
    };
    // A period is complete once a bar of the next one has arrived, so each
    // period's bars see the count as of the period before it.
    period(0, 100, 4); // A: 98 to 102
    expect(period(1, 101, 2).f.one_timeframing).toBe(0); // B: 100 to 102; only A is complete
    expect(period(2, 103, 2).f.one_timeframing).toBe(0); // C: 102 to 104; B was inside A
    expect(period(3, 105, 2).f.one_timeframing).toBe(1); // D: 104 to 106; C held above B
    let last = period(4, 100, 2); // E: 99 to 101; D held above C
    expect(last.f.one_timeframing).toBe(2);
    expect(last.f.day_half_back).toBeCloseTo(102, 6); // 98 to 106 so far
    expect(period(5, 98, 2).f.one_timeframing).toBe(-1); // F: 97 to 99; E went through D's low and stayed under its high
    expect(period(6, 110, 2).f.one_timeframing).toBe(-2); // G: 109 to 111; F held below E
    expect(period(7, 110, 2).f.one_timeframing).toBe(1); // H; G went back above F
    // A new day starts the count and the levels afresh
    const next = fe.update(bar(RTH_OPEN + DAY, 100, 100))!;
    expect(next.f.one_timeframing).toBe(0);
    expect(next.f.period_index).toBe(0);
    expect(next.f.period_high).toBe(100);
  });

  it("counts acceptance as consecutive closes outside value, and resets on a close back inside", () => {
    const fe = new FeatureEngine("NQ", "5m", { warmupBars: 5 });
    const yesterday = RTH_OPEN - DAY;
    let t = yesterday;
    for (let i = 0; i < 78; i++, t += 300_000) fe.update(bar(t, 200, 400));
    t = RTH_OPEN;
    const closes = [210, 211, 212, 200, 213];
    const seen = closes.map((c, i) => fe.update(bar(t + i * 300_000, c, 100))!.f.accept_above);
    expect(seen).toEqual([1, 2, 3, 0, 1]);
  });
});

describe("VolumeProfile on a bar spanning far too many buckets", () => {
  it("finishes in milliseconds and still reads a profile", () => {
    const p = new VolumeProfile();
    p.reset(0.0001);
    const t0 = performance.now();
    // A bar whose range is fifty million buckets wide, as crude's scrambled bars once were.
    p.add({ t: 0, o: 1, h: 5000, l: 0.001, c: 2, v: 1000 });
    p.add({ t: 1, o: 2, h: 2.01, l: 1.99, c: 2, v: 500 });
    expect(performance.now() - t0).toBeLessThan(200);
    const read = p.read();
    expect(read).not.toBeNull();
    expect(p.volume).toBe(1500);
  });
});
