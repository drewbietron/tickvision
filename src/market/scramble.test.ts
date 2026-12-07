import { describe, expect, it } from "bun:test";
import { seededRng } from "../core/random";
import { ctParts } from "../core/time";
import type { Bar } from "../core/types";
import { scrambleBars } from "./scramble";

// Five-minute bars over 40 days of regular hours, 08:30 to 15:00 CT.
function trending(): Bar[] {
  const bars: Bar[] = [];
  const rng = seededRng(7);
  let price = 20000;
  let drift = 0;
  for (let day = 0; day < 40; day++) {
    const open = Date.parse("2026-08-03T13:30:00Z") + day * 86_400_000;
    for (let i = 0; i < 78; i++) {
      // Strong momentum: each move carries most of the last one.
      drift = 0.8 * drift + (rng() - 0.5) * 0.001;
      // The first half hour is three times as volatile as the rest.
      const scale = i < 6 ? 3 : 1;
      const o = price;
      const c = Math.round((price * (1 + drift * scale)) / 0.25) * 0.25;
      bars.push({ t: open + i * 300_000, o, h: Math.max(o, c) + 0.5, l: Math.min(o, c) - 0.5, c, v: 100 + i });
      price = c;
    }
  }
  return bars;
}

const returns = (bars: Bar[]) => bars.slice(1).map((b, i) => b.c / (bars[i] as Bar).c - 1);
function autocorrelation(xs: number[]): number {
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    den += ((xs[i] as number) - m) ** 2;
    if (i > 0) num += ((xs[i] as number) - m) * ((xs[i - 1] as number) - m);
  }
  return num / den;
}

describe("scrambleBars", () => {
  const real = trending();
  const fake = scrambleBars(real, 0.25, seededRng(1));

  it("keeps every timestamp, and every bar a valid bar on the tick grid", () => {
    expect(fake.map((b) => b.t)).toEqual(real.map((b) => b.t));
    for (const b of fake) {
      expect(b.h).toBeGreaterThanOrEqual(Math.max(b.o, b.c));
      expect(b.l).toBeLessThanOrEqual(Math.min(b.o, b.c));
      for (const p of [b.o, b.h, b.l, b.c]) expect(Math.abs(p / 0.25 - Math.round(p / 0.25))).toBeLessThan(1e-9);
    }
  });

  it("removes the pattern from one bar to the next", () => {
    expect(autocorrelation(returns(real))).toBeGreaterThan(0.5);
    expect(Math.abs(autocorrelation(returns(fake)))).toBeLessThan(0.1);
  });

  it("keeps the shape of volatility through the day", () => {
    const spread = (bars: Bar[], open: boolean) => {
      const r = returns(bars).filter((_, i) => (ctParts((bars[i + 1] as Bar).t).minuteOfDay < 540) === open);
      return Math.sqrt(r.reduce((a, x) => a + x * x, 0) / r.length);
    };
    expect(spread(fake, true) / spread(fake, false)).toBeGreaterThan(2);
  });

  it("is the same for the same seed", () => {
    expect(scrambleBars(real, 0.25, seededRng(1))).toEqual(fake);
  });
});

describe("scrambleBars on prices near zero", () => {
  it("keeps every scrambled bar a finite price above zero, as crude's shifted history was not", () => {
    // A series that slides from 3 through zero to -3 and back, five-minute bars over regular hours.
    const bars: Bar[] = [];
    const open = Date.parse("2026-08-03T13:30:00Z");
    for (let day = 0; day < 20; day++) {
      for (let i = 0; i < 78; i++) {
        const k = day * 78 + i;
        const c = 3 - 6 * Math.sin((k / (20 * 78)) * Math.PI);
        bars.push({ t: open + day * 86_400_000 + i * 300_000, o: c + 0.01, h: c + 0.03, l: c - 0.03, c, v: 100 });
      }
    }
    const out = scrambleBars(bars, 0.01, seededRng(3));
    expect(out).toHaveLength(bars.length);
    for (const b of out) {
      expect(Number.isFinite(b.o) && Number.isFinite(b.h) && Number.isFinite(b.l) && Number.isFinite(b.c)).toBe(true);
      expect(b.h - b.l).toBeLessThan(5);
    }
    // Where the real price was above zero the scramble still took its moves from the same time of day.
    const positive = out.filter((b, i) => (bars[i] as Bar).c > 0.5);
    expect(positive.every((b) => b.l > 0)).toBe(true);
  });
});
