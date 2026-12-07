/**
 * Incremental technical indicators. Each one consumes values one bar at a time
 * and holds only the state it needs, so the live engine and the backtester
 * compute features with exactly the same code and no look-ahead.
 */

export class Ema {
  private value: number | null = null;
  private readonly k: number;
  private seedSum = 0;
  private seedCount = 0;

  constructor(readonly period: number) {
    this.k = 2 / (period + 1);
  }

  /** Seeds with a simple average of the first `period` values, then smooths. */
  update(x: number): number {
    if (this.value === null) {
      this.seedSum += x;
      this.seedCount++;
      const avg = this.seedSum / this.seedCount;
      if (this.seedCount >= this.period) this.value = avg;
      return avg;
    }
    this.value = x * this.k + this.value * (1 - this.k);
    return this.value;
  }

  get ready(): boolean {
    return this.value !== null;
  }
}

/** Wilder smoothing: seeds with a simple average, then avg = (avg*(n-1) + x)/n. */
class WilderAverage {
  private value: number | null = null;
  private seedSum = 0;
  private seedCount = 0;

  constructor(readonly period: number) {}

  update(x: number): number {
    if (this.value === null) {
      this.seedSum += x;
      this.seedCount++;
      const avg = this.seedSum / this.seedCount;
      if (this.seedCount >= this.period) this.value = avg;
      return avg;
    }
    this.value = (this.value * (this.period - 1) + x) / this.period;
    return this.value;
  }

  get ready(): boolean {
    return this.value !== null;
  }
}

export class Atr {
  private avg: WilderAverage;
  private prevClose: number | null = null;

  constructor(readonly period = 14) {
    this.avg = new WilderAverage(period);
  }

  update(h: number, l: number, c: number): number {
    const tr =
      this.prevClose === null
        ? h - l
        : Math.max(
            h - l,
            Math.abs(h - this.prevClose),
            Math.abs(l - this.prevClose)
          );
    this.prevClose = c;
    return this.avg.update(tr);
  }

  get ready(): boolean {
    return this.avg.ready;
  }
}

export class Rsi {
  private gain: WilderAverage;
  private loss: WilderAverage;
  private prev: number | null = null;

  constructor(readonly period = 14) {
    this.gain = new WilderAverage(period);
    this.loss = new WilderAverage(period);
  }

  update(c: number): number {
    if (this.prev === null) {
      this.prev = c;
      return 50;
    }
    const change = c - this.prev;
    this.prev = c;
    const g = this.gain.update(Math.max(change, 0));
    const l = this.loss.update(Math.max(-change, 0));
    if (l === 0) return g === 0 ? 50 : 100;
    return 100 - 100 / (1 + g / l);
  }
}

export interface AdxValue {
  adx: number;
  plusDi: number;
  minusDi: number;
}

export class Adx {
  private tr: WilderAverage;
  private plusDm: WilderAverage;
  private minusDm: WilderAverage;
  private dx: WilderAverage;
  private prev: { h: number; l: number; c: number } | null = null;

  constructor(readonly period = 14) {
    this.tr = new WilderAverage(period);
    this.plusDm = new WilderAverage(period);
    this.minusDm = new WilderAverage(period);
    this.dx = new WilderAverage(period);
  }

  update(h: number, l: number, c: number): AdxValue {
    if (this.prev === null) {
      this.prev = { h, l, c };
      return { adx: 0, plusDi: 0, minusDi: 0 };
    }
    const up = h - this.prev.h;
    const down = this.prev.l - l;
    const plus = up > down && up > 0 ? up : 0;
    const minus = down > up && down > 0 ? down : 0;
    const trueRange = Math.max(
      h - l,
      Math.abs(h - this.prev.c),
      Math.abs(l - this.prev.c)
    );
    this.prev = { h, l, c };

    const atr = this.tr.update(trueRange);
    const p = this.plusDm.update(plus);
    const m = this.minusDm.update(minus);
    if (atr === 0) return { adx: 0, plusDi: 0, minusDi: 0 };

    const plusDi = (100 * p) / atr;
    const minusDi = (100 * m) / atr;
    const sum = plusDi + minusDi;
    const dx = sum === 0 ? 0 : (100 * Math.abs(plusDi - minusDi)) / sum;
    return { adx: this.dx.update(dx), plusDi, minusDi };
  }
}

/** Fixed-size window over the most recent values. */
export class RollingWindow {
  private buf: number[] = [];

  constructor(readonly size: number) {}

  push(x: number): void {
    this.buf.push(x);
    if (this.buf.length > this.size) this.buf.shift();
  }

  get length(): number {
    return this.buf.length;
  }

  get full(): boolean {
    return this.buf.length >= this.size;
  }

  values(): readonly number[] {
    return this.buf;
  }

  /** Value `n` pushes ago; 0 is the most recent. */
  ago(n: number): number | undefined {
    return this.buf[this.buf.length - 1 - n];
  }

  mean(): number {
    if (this.buf.length === 0) return 0;
    let s = 0;
    for (const x of this.buf) s += x;
    return s / this.buf.length;
  }

  /** Population standard deviation. */
  stdev(): number {
    const n = this.buf.length;
    if (n < 2) return 0;
    const m = this.mean();
    let s = 0;
    for (const x of this.buf) s += (x - m) * (x - m);
    return Math.sqrt(s / n);
  }

  max(): number {
    let m = -Infinity;
    for (const x of this.buf) if (x > m) m = x;
    return m;
  }

  min(): number {
    let m = Infinity;
    for (const x of this.buf) if (x < m) m = x;
    return m;
  }

  /** Fraction of window values at or below `x` (0..1). */
  percentileRank(x: number): number {
    if (this.buf.length === 0) return 0.5;
    let count = 0;
    for (const v of this.buf) if (v <= x) count++;
    return count / this.buf.length;
  }
}

/** Volume-weighted average price with standard deviation, resettable per session. */
export class Vwap {
  private pv = 0;
  private pv2 = 0;
  private vol = 0;
  private last = 0;

  reset(): void {
    this.pv = 0;
    this.pv2 = 0;
    this.vol = 0;
  }

  update(h: number, l: number, c: number, v: number): void {
    const typical = (h + l + c) / 3;
    this.last = typical;
    // Zero-volume bars still need to register, or VWAP is undefined in thin sessions.
    const w = v > 0 ? v : 1e-9;
    this.pv += typical * w;
    this.pv2 += typical * typical * w;
    this.vol += w;
  }

  get value(): number {
    return this.vol > 0 ? this.pv / this.vol : this.last;
  }

  get stdev(): number {
    if (this.vol <= 0) return 0;
    const mean = this.pv / this.vol;
    return Math.sqrt(Math.max(this.pv2 / this.vol - mean * mean, 0));
  }
}
