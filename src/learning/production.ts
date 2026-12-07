/**
 * The bar a strategy clears before its trades may go to a real account.
 *
 * Promotion to live (Lab.review) reads recent outcomes only, so a few good
 * days can carry a strategy that nine years of history say loses. Real money
 * asks for both: the full-history test every new strategy faces (judge), and
 * live results that agree, counted by trading day. A strategy that fires on
 * seventeen markets in one afternoon has seen one afternoon, not seventeen
 * independent chances, so each day it fired counts once.
 */

import type { StrategyRecord } from "../storage/journal";
import { judge, type BacktestSummary, type LabCriteria } from "./lab";

export interface ProductionCriteria {
  /** Trading days with a graded outcome */
  minDays: number;
  /** Graded outcomes in all */
  minOutcomes: number;
  /** Average of each day's average result */
  minAvgR: number;
  /** t-statistic of the daily averages */
  minTStat: number;
  /** A history test older than this is not trusted; the lab refreshes it daily */
  maxBacktestAgeMs: number;
}

export const DEFAULT_PRODUCTION: ProductionCriteria = {
  minDays: 10,
  minOutcomes: 20,
  minAvgR: 0.05,
  minTStat: 1,
  maxBacktestAgeMs: 3 * 86_400_000,
};

export interface ForwardDay {
  day: string;
  n: number;
  sumR: number;
}

export interface ForwardByDay {
  days: number;
  outcomes: number;
  /** Mean of the daily averages, in R */
  avgR: number;
  tStat: number;
}

/** One part of the bar, as the console shows it: met or not, what it has, what it needs. */
export interface ProductionCheck {
  key: "promoted" | "history" | "days" | "outcomes" | "avg" | "luck";
  label: string;
  met: boolean;
  have: string;
  need: string;
}

export interface ProductionVerdict {
  id: string;
  name: string;
  cleared: boolean;
  /** The first test it failed, or what it passed on */
  reason: string;
  history: { pass: boolean; reason: string } | null;
  forward: ForwardByDay;
  /** Every part of the bar, judged whether or not an earlier one failed */
  checks: ProductionCheck[];
}

export function forwardByDay(days: ForwardDay[]): ForwardByDay {
  const means = days.filter((d) => d.n > 0).map((d) => d.sumR / d.n);
  const outcomes = days.reduce((a, d) => a + d.n, 0);
  const k = means.length;
  if (k === 0) return { days: 0, outcomes, avgR: 0, tStat: 0 };
  const avg = means.reduce((a, b) => a + b, 0) / k;
  if (k < 2) return { days: k, outcomes, avgR: avg, tStat: 0 };
  const sd = Math.sqrt(means.reduce((a, m) => a + (m - avg) ** 2, 0) / (k - 1));
  // Identical days have no spread; a large finite figure keeps it readable as JSON.
  const tStat = sd > 0 ? avg / (sd / Math.sqrt(k)) : avg > 0 ? 99 : 0;
  return { days: k, outcomes, avgR: avg, tStat };
}

export interface ProductionContext {
  lab: LabCriteria;
  production: ProductionCriteria;
  /** Experiments run so far, which sets the luck test's bar */
  experiments: number;
  minAvgHoldBars: number;
  now: number;
}

const r2 = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`;

export function judgeProduction(
  record: StrategyRecord,
  days: ForwardDay[],
  ctx: ProductionContext
): ProductionVerdict {
  const forward = forwardByDay(days);
  const p = ctx.production;
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

  // Every part is judged, so the console can show the whole of what is
  // missing; the reason is the first part that fails, in this order.
  const fails: string[] = [];
  const checks: ProductionCheck[] = [];
  const check = (c: ProductionCheck, failure: string) => {
    checks.push(c);
    if (!c.met) fails.push(failure);
  };

  check(
    { key: "promoted", label: "Promoted", met: record.status === "live", have: record.status, need: "promoted from shadow testing" },
    record.status === "shadow" ? "Not yet promoted from shadow testing" : `Status is ${record.status}`
  );

  const bt = record.backtest as BacktestSummary | null;
  let history: ProductionVerdict["history"] = null;
  if (!bt || !bt.all || !bt.inSample || !bt.outSample) {
    check({ key: "history", label: "History", met: false, have: "not tested", need: "pass the lab's test" }, "Has no test on the full history yet");
  } else if (ctx.now - bt.at > p.maxBacktestAgeMs) {
    const daysOld = Math.floor((ctx.now - bt.at) / 86_400_000);
    check(
      { key: "history", label: "History", met: false, have: `${daysOld} days old`, need: "a test from the last 3 days" },
      `Its history test is ${daysOld} days old; the lab refreshes it daily`
    );
  } else {
    const v = judge(bt, ctx.lab, ctx.experiments, ctx.minAvgHoldBars);
    history = { pass: v.pass, reason: v.reason };
    check(
      { key: "history", label: "History", met: v.pass, have: v.pass ? "passes" : v.reason, need: "pass the lab's test" },
      `Fails on its history: ${v.reason}`
    );
  }

  check(
    { key: "days", label: "Live days", met: forward.days >= p.minDays, have: String(forward.days), need: String(p.minDays) },
    `Live results on ${plural(forward.days, "trading day")}; needs ${p.minDays}`
  );
  check(
    { key: "outcomes", label: "Live results", met: forward.outcomes >= p.minOutcomes, have: String(forward.outcomes), need: String(p.minOutcomes) },
    `${forward.outcomes} live results; needs ${p.minOutcomes}`
  );
  check(
    { key: "avg", label: "Average a day", met: forward.days > 0 && forward.avgR >= p.minAvgR, have: r2(forward.avgR), need: r2(p.minAvgR) },
    `Live results average ${r2(forward.avgR)} a day; needs ${r2(p.minAvgR)}`
  );
  check(
    { key: "luck", label: "Not luck", met: forward.tStat >= p.minTStat, have: `t = ${forward.tStat.toFixed(2)}`, need: `t ≥ ${p.minTStat}` },
    `Live results over ${forward.days} days could be luck (t = ${forward.tStat.toFixed(2)}, needs ${p.minTStat})`
  );

  const cleared = fails.length === 0;
  return {
    id: record.id,
    name: record.name,
    forward,
    checks,
    history,
    cleared,
    reason: cleared && bt
      ? `History ${r2(bt.outSample.avgR)} out of sample over ${bt.all.trades} trades; live ${r2(forward.avgR)} a day over ${forward.days} days`
      : (fails[0] as string),
  };
}
