/**
 * When real money could start, and for how much: the console's Real money
 * view. For each strategy in play, what the bar for real money still needs
 * (production.ts), about how many trading days that is at the pace it
 * signals, and what it would be worth on the real-money account at the
 * engine's own sizing, by its history and by its live results.
 *
 * Dollars are expectations from averages, not promises: a strategy's history
 * says what it made on average over years, its live results what it made over
 * a few days. Both are shown because they often disagree.
 */

import type { BacktestSummary } from "./lab";
import type { ProductionVerdict } from "./production";

const TRADING_DAYS_A_MONTH = 21;

export interface MoneyAccount {
  name: string;
  /** Dollars the engine risks on a trade there at the start: a share of the room above the loss limit, capped */
  riskUsd: number;
  /** True when no real-money account is on the allowed list and a fresh 50K Combine is assumed */
  assumed: boolean;
}

export interface Expectation {
  /** Average result of a trade, in R */
  avgR: number;
  tradesPerDay: number;
  perTrade: number;
  perDay: number;
  perMonth: number;
}

export interface Opportunity {
  id: string;
  name: string;
  status: string;
  side: "long" | "short";
  cleared: boolean;
  reason: string;
  checks: ProductionVerdict["checks"];
  /** Trading days until it could clear, if its live results hold; null when only a change of record would do */
  etaDays: number | null;
  etaNote: string;
  byHistory: Expectation | null;
  byLive: Expectation | null;
}

export interface OpportunityInput {
  verdict: ProductionVerdict;
  status: string;
  side: "long" | "short";
  backtest: BacktestSummary | null;
  /** Average R of a live result, each counted alone */
  liveAvgR: number | null;
  /** Trading days watched since it joined, with or without a signal */
  daysWatched: number;
  minDays: number;
  minOutcomes: number;
  account: MoneyAccount;
  maxTradesPerDay: number;
}

function expect(avgR: number, tradesPerDay: number, account: MoneyAccount, cap: number): Expectation {
  const perDay = Math.min(tradesPerDay, cap);
  const perTrade = avgR * account.riskUsd;
  return {
    avgR,
    tradesPerDay: perDay,
    perTrade,
    perDay: perTrade * perDay,
    perMonth: perTrade * perDay * TRADING_DAYS_A_MONTH,
  };
}

export function opportunity(i: OpportunityInput): Opportunity {
  const v = i.verdict;
  const met = (k: string) => v.checks.find((c) => c.key === k)?.met ?? false;
  const f = v.forward;

  // At the pace it has signaled since it joined: days with a result per day watched.
  const dayRate = i.daysWatched > 0 ? f.days / i.daysWatched : 0;
  const perDay = f.days > 0 ? f.outcomes / f.days : 0;

  let etaDays: number | null = null;
  let etaNote: string;
  if (v.cleared) {
    etaDays = 0;
    etaNote = "Cleared: its setups go to the real-money account";
  } else if (!met("history")) {
    etaNote = "Its history has to pass first; more live days will not change that";
  } else if (!met("avg") && f.days >= i.minDays) {
    etaNote = "Its live results have to improve; more days alone will not do it";
  } else if (dayRate === 0) {
    etaNote = "No live results yet to set a pace";
  } else {
    const forDays = Math.max(0, i.minDays - f.days) / dayRate;
    const forOutcomes = perDay > 0 ? Math.max(0, i.minOutcomes - f.outcomes) / (perDay * dayRate) : Infinity;
    etaDays = Math.ceil(Math.max(forDays, forOutcomes));
    const more = !met("promoted") ? " and promotion from shadow testing" : "";
    etaNote = met("avg") && met("luck")
      ? `About ${etaDays} trading day${etaDays === 1 ? "" : "s"} if its live results hold${more}`
      : `About ${etaDays} trading day${etaDays === 1 ? "" : "s"} of results, which must also average better${more}`;
  }

  const bt = i.backtest;
  const byHistory = bt?.outSample && bt.all?.trades > 0
    ? expect(bt.outSample.avgR, bt.all.tradesPerDay ?? 0, i.account, i.maxTradesPerDay)
    : null;
  const byLive = i.liveAvgR !== null && f.outcomes > 0
    ? expect(i.liveAvgR, perDay * dayRate, i.account, i.maxTradesPerDay)
    : null;

  return {
    id: v.id,
    name: v.name,
    status: i.status,
    side: i.side,
    cleared: v.cleared,
    reason: v.reason,
    checks: v.checks,
    etaDays,
    etaNote,
    byHistory,
    byLive,
  };
}

/** The view's one-line answer: trading real money, or what is nearest to it. */
export function headline(list: Opportunity[], experiments: number): { title: string; detail: string } {
  const cleared = list.filter((o) => o.cleared);
  if (cleared.length) {
    return {
      title: `Real money: ${cleared.map((o) => o.name).join(", ")}`,
      detail: "These strategies' setups go to the real-money account as real orders.",
    };
  }
  const near = list.filter((o) => o.etaDays !== null).sort((a, b) => (a.etaDays as number) - (b.etaDays as number))[0];
  if (near) {
    return { title: `Closest: ${near.name}`, detail: near.etaNote };
  }
  return {
    title: "No strategy can clear yet",
    detail: `None of the ${list.length} in play passes on its full history, the first part of the bar. The lab has tested ${experiments.toLocaleString("en-US")} ideas so far; when one passes, it appears here with a date.`,
  };
}
