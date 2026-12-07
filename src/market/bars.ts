/**
 * Bar aggregation: builds higher-timeframe bars from one-minute bars.
 */

import { TIMEFRAME_MS, type Bar, type Timeframe } from "../core/types";

/**
 * Aggregates a stream of smaller bars into one timeframe. A bar is emitted
 * when its period has ended, which is known either because a bar from the
 * next period arrived or because the last expected small bar did.
 */
export class BarAggregator {
  private current: Bar | null = null;
  /** Whether every source bar so far in the current period carried order flow */
  private flowWhole = false;
  private readonly periodMs: number;

  constructor(
    readonly tf: Timeframe,
    private readonly sourceMs = TIMEFRAME_MS["1m"]
  ) {
    this.periodMs = TIMEFRAME_MS[tf];
    if (this.periodMs % sourceMs !== 0) {
      throw new Error(`${tf} is not a multiple of the source timeframe`);
    }
  }

  private bucket(t: number): number {
    return Math.floor(t / this.periodMs) * this.periodMs;
  }

  /** A finished bar, with its order flow only if every source bar had it. */
  private emit(bar: Bar): Bar {
    if (this.flowWhole && bar.bv !== undefined && bar.sv !== undefined) return bar;
    const { bv: _bv, sv: _sv, ...rest } = bar;
    return rest;
  }

  /** Feed the next closed source bar. Returns any bars completed by it. */
  push(bar: Bar): Bar[] {
    const out: Bar[] = [];
    const start = this.bucket(bar.t);

    if (this.current && start < this.current.t) {
      // Out-of-order data would corrupt the bar being built.
      return out;
    }

    if (this.current && start > this.current.t) {
      // A gap in the data: the period ended without its final source bar.
      out.push(this.emit(this.current));
      this.current = null;
    }

    const flow = bar.bv !== undefined && bar.sv !== undefined;
    if (!this.current) {
      this.current = { t: start, o: bar.o, h: bar.h, l: bar.l, c: bar.c, v: bar.v, bv: bar.bv, sv: bar.sv };
      // Flow for a period counts only if it was seen from the period's start.
      this.flowWhole = flow && bar.t === start;
    } else {
      this.current.h = Math.max(this.current.h, bar.h);
      this.current.l = Math.min(this.current.l, bar.l);
      this.current.c = bar.c;
      this.current.v += bar.v;
      this.flowWhole = this.flowWhole && flow;
      if (this.flowWhole) {
        this.current.bv = (this.current.bv ?? 0) + (bar.bv as number);
        this.current.sv = (this.current.sv ?? 0) + (bar.sv as number);
      }
    }

    const isLastOfPeriod = bar.t + this.sourceMs >= start + this.periodMs;
    if (isLastOfPeriod) {
      out.push(this.emit(this.current));
      this.current = null;
    }
    return out;
  }

  /** The bar currently being built, if any. */
  partial(): Bar | null {
    return this.current ? { ...this.current } : null;
  }
}

/** Resample a complete series to a higher timeframe. */
export function resample(bars: Bar[], tf: Timeframe, sourceMs = TIMEFRAME_MS["1m"]): Bar[] {
  const agg = new BarAggregator(tf, sourceMs);
  const out: Bar[] = [];
  for (const b of bars) out.push(...agg.push(b));
  return out;
}
