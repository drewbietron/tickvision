/**
 * Clock abstraction. Everything time-dependent takes a Clock so the same code
 * runs live (wall clock) and in replay/backtest (simulated clock).
 */

export interface Clock {
  now(): number;
}

export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }
}

export class SimClock implements Clock {
  private t: number;

  constructor(start: number) {
    this.t = start;
  }

  now(): number {
    return this.t;
  }

  /** Move time forward. Never moves backwards. */
  set(t: number): void {
    if (t > this.t) this.t = t;
  }

  advance(ms: number): void {
    this.t += ms;
  }
}
