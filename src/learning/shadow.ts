/**
 * Shadow tracker.
 *
 * Every opportunity the scouts find is followed to its conclusion, whether or
 * not it was traded. Tracking what would have happened to the trades the
 * system skipped is what makes fast learning possible: the classifier gets
 * graded on everything it scored, not just the handful of trades taken.
 *
 * Outcomes are for one contract with the same pessimistic fill assumptions as
 * the backtester.
 */

import {
  marketExitPrice,
  openSimPosition,
  settle,
  stepPosition,
  type FillModel,
  type SimPosition,
} from "../backtest/simPosition";
import { roundToTick } from "../core/instruments";
import { minutesToHardClose, type SessionRules, sessionFor } from "../core/time";
import type { Bar, ExitReason, InstrumentSpec } from "../core/types";
import type { CandidateRow, Journal, Outcome } from "../storage/journal";

interface Tracked {
  id: number;
  symbol: string;
  strategyId: string;
  regime: string;
  session: string;
  wasTraded: boolean;
  pos: SimPosition;
  /** First bar at or after this time is the entry bar */
  activeFrom: number;
}

export interface ShadowResult {
  candidateId: number;
  symbol: string;
  strategyId: string;
  regime: string;
  session: string;
  wasTraded: boolean;
  outcome: Outcome;
  r: number;
  reason: ExitReason;
}

export interface ShadowOptions {
  slippageTicks: number;
  flattenMinutesBeforeClose: number;
  /** Give up on a candidate that has not resolved after this long */
  maxAgeMs: number;
}

const DEFAULTS: ShadowOptions = {
  slippageTicks: 1,
  flattenMinutesBeforeClose: 10,
  maxAgeMs: 24 * 3_600_000,
};

export class ShadowTracker {
  private tracked = new Map<number, Tracked>();
  private opts: ShadowOptions;

  constructor(
    private journal: Journal,
    private instruments: Map<string, InstrumentSpec>,
    private session: SessionRules,
    opts: Partial<ShadowOptions> = {}
  ) {
    this.opts = { ...DEFAULTS, ...opts };
  }

  get size(): number {
    return this.tracked.size;
  }

  /** Reload unresolved candidates after a restart. */
  restore(now: number): void {
    this.journal.expireCandidatesBefore(now - this.opts.maxAgeMs);
    for (const row of this.journal.unresolvedCandidates(now - this.opts.maxAgeMs)) {
      this.track(row);
    }
  }

  track(row: CandidateRow): void {
    const instrument = this.instruments.get(row.symbol);
    if (!instrument || this.tracked.has(row.id)) return;

    const dir = row.side === "long" ? 1 : -1;
    const entry = roundToTick(
      row.entry + dir * this.opts.slippageTicks * instrument.tickSize,
      instrument.tickSize
    );
    // A level that slippage has already crossed makes the trade meaningless.
    if ((entry - row.stop) * dir <= 0 || (row.target - entry) * dir <= 0) {
      this.journal.updateCandidate(row.id, { outcome: "expired" });
      return;
    }

    this.tracked.set(row.id, {
      id: row.id,
      symbol: row.symbol,
      strategyId: row.strategyId,
      regime: row.regime ?? "unknown",
      session: row.session ?? "unknown",
      wasTraded: row.action === "traded",
      pos: openSimPosition({
        side: row.side,
        entry,
        stop: row.stop,
        target: row.target,
        entryT: row.t,
        plan: row.plan,
      }),
      activeFrom: row.t,
    });
  }

  /** Note that a tracked candidate became a real trade. */
  markTraded(candidateId: number): void {
    const t = this.tracked.get(candidateId);
    if (t) t.wasTraded = true;
  }

  /**
   * Advance every tracked candidate for `symbol` through a closed bar.
   * Returns the candidates that resolved on this bar.
   */
  onBar(symbol: string, bar: Bar, barMs: number, atr: number): ShadowResult[] {
    const instrument = this.instruments.get(symbol);
    if (!instrument) return [];

    const fill: FillModel = {
      tickSize: instrument.tickSize,
      slippageTicks: this.opts.slippageTicks,
      limitNeedsTradeThrough: true,
    };
    const closeT = bar.t + barMs;
    const results: ShadowResult[] = [];

    for (const t of [...this.tracked.values()]) {
      if (t.symbol !== symbol || bar.t < t.activeFrom) continue;

      let exit = stepPosition(t.pos, bar, barMs, atr, fill);
      if (!exit) {
        const flatten =
          minutesToHardClose(closeT, sessionFor(this.session, this.instruments.get(symbol)?.hours)) <=
          this.opts.flattenMinutesBeforeClose;
        const stale = closeT - t.activeFrom > this.opts.maxAgeMs;
        if (flatten || stale) {
          exit = {
            price: marketExitPrice(t.pos, bar.c, fill),
            reason: flatten ? "flatten" : "time_stop",
            t: closeT,
          };
        }
      }
      if (!exit) continue;

      const out = settle(
        t.pos,
        exit.price,
        instrument.tickSize,
        instrument.tickValue,
        instrument.feeRoundTurn
      );
      // A stop that was trailed past entry closes a winner, so judge stops by result.
      const outcome: Outcome =
        exit.reason === "target"
          ? "win"
          : exit.reason === "stop"
            ? out.r > 0
              ? "win"
              : "loss"
            : "timeout";

      this.journal.updateCandidate(t.id, {
        outcome,
        outcomeR: Number(out.r.toFixed(4)),
        outcomeT: exit.t,
        maeR: Number(out.maeR.toFixed(3)),
        mfeR: Number(out.mfeR.toFixed(3)),
        barsHeld: t.pos.barsHeld,
      });
      this.tracked.delete(t.id);
      results.push({
        candidateId: t.id,
        symbol,
        strategyId: t.strategyId,
        regime: t.regime,
        session: t.session,
        wasTraded: t.wasTraded,
        outcome,
        r: out.r,
        reason: exit.reason,
      });
    }
    return results;
  }
}
