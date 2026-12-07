/**
 * Which payout path pays more, measured rather than assumed.
 *
 * The path is chosen once, when an Express Funded Account is activated, and
 * cannot be changed. This replays the account's own daily results through
 * both paths many times over and reports what each would have paid.
 *
 * It resamples whole days, so it keeps each day's size but not the order of
 * days, and it cannot see inside a day: a day that dipped through the loss
 * limit and recovered counts as survived.
 *
 * The engine risks a share of whatever stands between the balance and the
 * loss limit, so a day's result is scaled to the room the account has that
 * day. Taking money out leaves less room, and so smaller days afterwards.
 * That is the cost a payout has to be weighed against.
 */

import type { Rng } from "../core/random";
import { payoutRulesFor, rulesFor, type PayoutPath, type PayoutRules } from "../topstep/rules";

export interface PathOutcome {
  path: PayoutPath;
  /**
   * Share of runs that ended early: the account hit its loss limit and was
   * closed, or was left with so little room that the engine stopped trading
   */
  closedRate: number;
  /** Paid to the trader over the horizon, after the split, averaged over runs */
  meanPaid: number;
  medianPaid: number;
  meanPayouts: number;
  /** Trading days to the first payout, among runs that reached one */
  medianDaysToFirst: number | null;
  /** Share of runs that were paid at least once */
  paidRate: number;
}

export interface PathAdvice {
  ready: boolean;
  /** Days of results the advice rests on */
  sample: number;
  needed: number;
  horizonDays: number;
  outcomes: PathOutcome[];
  better: PayoutPath | null;
  note: string;
}

export interface SimulateOptions {
  size: number;
  /** Trading days simulated in each run */
  horizonDays?: number;
  runs?: number;
  /** Balance left in the account after each payout */
  reserve: number;
  capDoubled?: boolean;
  minSample?: number;
  /**
   * How the engine sizes a trade: a share of the room above the loss limit,
   * up to a most, and not at all once the room falls to `haltBelow`. Left
   * out, days are replayed at the size they happened.
   */
  sizing?: { pctOfCushion: number; maxUsd: number; haltBelow?: number };
}

const median = (xs: number[]): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};

interface Run {
  paid: number;
  payouts: number;
  firstDay: number | null;
  closed: boolean;
}

function run(
  sample: number[],
  payout: PayoutRules,
  maxLossLimit: number,
  horizon: number,
  reserve: number,
  sizing: SimulateOptions["sizing"],
  rng: Rng
): Run {
  let balance = 0;
  let floor = -maxLossLimit;
  let cycle: number[] = [];
  let afterLast: number | null = null;
  const out: Run = { paid: 0, payouts: 0, firstDay: null, closed: false };

  // The results being replayed were made with the full loss limit as room.
  const riskAt = (cushion: number) =>
    sizing ? Math.min(sizing.pctOfCushion * Math.max(cushion, 0), sizing.maxUsd) : 1;
  const usual = riskAt(maxLossLimit);

  for (let day = 1; day <= horizon; day++) {
    // The engine stops itself short of the loss limit, and stays stopped.
    if (sizing?.haltBelow !== undefined && balance - floor <= sizing.haltBelow) {
      out.closed = true;
      return out;
    }
    const drawn = sample[Math.floor(rng() * sample.length)] as number;
    const pnl = usual > 0 ? drawn * (riskAt(balance - floor) / usual) : drawn;
    balance += pnl;
    if (balance <= floor) {
      out.closed = true;
      return out;
    }
    floor = Math.max(floor, Math.min(balance - maxLossLimit, 0));
    cycle.push(pnl);

    const net = cycle.reduce((a, b) => a + b, 0);
    const best = Math.max(0, ...cycle);
    const met =
      payout.path === "standard"
        ? cycle.filter((d) => d >= payout.winningDayUsd).length >= (payout.winningDaysRequired ?? 0)
        : cycle.length >= (payout.tradingDaysRequired ?? 0) &&
          net > 0 &&
          best / net <= (payout.consistencyPct ?? 1);
    const profitable = afterLast === null || balance > afterLast;
    if (!met || !profitable) continue;

    const amount = Math.floor(
      Math.min(payout.shareOfBalance * balance, payout.cap, balance - reserve)
    );
    if (amount < payout.minimum) continue;

    balance -= amount;
    floor = Math.max(floor, 0);
    afterLast = balance;
    cycle = [];
    out.paid += amount * payout.split;
    out.payouts++;
    out.firstDay ??= day;
  }
  return out;
}

export function simulatePath(
  sample: number[],
  path: PayoutPath,
  opts: SimulateOptions,
  rng: Rng
): PathOutcome {
  const runs = opts.runs ?? 2000;
  const horizon = opts.horizonDays ?? 60;
  const payout = payoutRulesFor(opts.size, path, opts.capDoubled);
  const mll = rulesFor("xfa", opts.size).maxLossLimit;

  const results: Run[] = [];
  for (let i = 0; i < runs; i++) {
    results.push(run(sample, payout, mll, horizon, opts.reserve, opts.sizing, rng));
  }
  const paid = results.map((r) => r.paid);
  const firsts = results.filter((r) => r.firstDay !== null).map((r) => r.firstDay as number);
  return {
    path,
    closedRate: results.filter((r) => r.closed).length / runs,
    meanPaid: paid.reduce((a, b) => a + b, 0) / runs,
    medianPaid: median(paid),
    meanPayouts: results.reduce((a, r) => a + r.payouts, 0) / runs,
    medianDaysToFirst: firsts.length ? median(firsts) : null,
    paidRate: firsts.length / runs,
  };
}

/**
 * Compare the two paths on the account's own daily results. `days` are net
 * daily results on days that had a trade.
 */
export function advisePath(days: number[], opts: SimulateOptions, rng: Rng): PathAdvice {
  const needed = opts.minSample ?? 20;
  const horizonDays = opts.horizonDays ?? 60;
  if (days.length < needed) {
    return {
      ready: false,
      sample: days.length,
      needed,
      horizonDays,
      outcomes: [],
      better: null,
      note: `${days.length} of the ${needed} trading days needed to compare the payout paths are on record.`,
    };
  }

  const outcomes = (["standard", "consistency"] as const).map((path) =>
    simulatePath(days, path, opts, rng)
  );
  const [standard, consistency] = outcomes as [PathOutcome, PathOutcome];
  const gap = Math.abs(standard.meanPaid - consistency.meanPaid);
  const top = Math.max(standard.meanPaid, consistency.meanPaid);
  // Resampling noise alone moves the mean by a few percent.
  const close = top <= 0 || gap / top < 0.05;
  const better = close ? null : standard.meanPaid > consistency.meanPaid ? "standard" : "consistency";

  // A path cannot be called better on payouts that mostly never happen.
  const reach = Math.max(standard.paidRate, consistency.paidRate);
  if (reach < 0.5) {
    const closed = Math.min(standard.closedRate, consistency.closedRate);
    return {
      ready: true,
      sample: days.length,
      needed,
      horizonDays,
      outcomes,
      better: null,
      note: `On these results a payout is reached ${Math.round(reach * 100)} times in 100 within ${horizonDays} trading days, and the account is closed ${Math.round(closed * 100)} times in 100. The results have to improve before the choice of path matters.`,
    };
  }

  const usd = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;
  const note =
    top <= 0
      ? "On these results neither path reaches a payout. The results have to improve before the choice matters."
      : better === null
        ? `On these results the two paths pay about the same over ${horizonDays} trading days: ${usd(standard.meanPaid)} on Standard and ${usd(consistency.meanPaid)} on Consistency.`
        : `On these results the ${better === "standard" ? "Standard" : "Consistency"} path pays more over ${horizonDays} trading days: ${usd(Math.max(standard.meanPaid, consistency.meanPaid))} against ${usd(Math.min(standard.meanPaid, consistency.meanPaid))}.`;

  return { ready: true, sample: days.length, needed, horizonDays, outcomes, better, note };
}

export interface ReserveOutcome {
  reserve: number;
  closedRate: number;
  meanPaid: number;
  meanPayouts: number;
  medianDaysToFirst: number | null;
}

export interface ReserveAdvice {
  ready: boolean;
  sample: number;
  needed: number;
  horizonDays: number;
  outcomes: ReserveOutcome[];
  /** The reserve that paid most; null when none reaches a payout often enough */
  best: number | null;
  note: string;
}

/**
 * How much to leave in the account after each payout. Less means money out
 * sooner and an account more easily lost; more means the reverse. Each
 * candidate is tried on the account's own results over a horizon long enough
 * for losing the account to cost what it costs.
 */
export function adviseReserve(
  days: number[],
  path: PayoutPath,
  opts: Omit<SimulateOptions, "reserve"> & { candidates?: number[] },
  rng: Rng
): ReserveAdvice {
  const needed = opts.minSample ?? 20;
  const horizonDays = opts.horizonDays ?? 120;
  const mll = rulesFor("xfa", opts.size).maxLossLimit;
  const candidates = opts.candidates ?? [0.25, 0.5, 0.75, 1, 1.5, 2].map((k) => k * mll);
  if (days.length < needed) {
    return {
      ready: false,
      sample: days.length,
      needed,
      horizonDays,
      outcomes: [],
      best: null,
      note: `${days.length} of the ${needed} trading days needed to compare reserves are on record.`,
    };
  }

  const outcomes = candidates.map((reserve) => {
    const o = simulatePath(days, path, { ...opts, reserve, horizonDays }, rng);
    return {
      reserve,
      closedRate: o.closedRate,
      meanPaid: o.meanPaid,
      meanPayouts: o.meanPayouts,
      medianDaysToFirst: o.medianDaysToFirst,
    };
  });
  const top = outcomes.reduce((a, b) => (b.meanPaid > a.meanPaid ? b : a));
  const usd = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;
  if (top.meanPaid < payoutRulesFor(opts.size, path).minimum) {
    return {
      ready: true,
      sample: days.length,
      needed,
      horizonDays,
      outcomes,
      best: null,
      note: "On these results no reserve leads to payouts worth the name. The results have to improve first.",
    };
  }
  // Among reserves that pay within 5% of the most, the largest is the safest.
  const close = outcomes.filter((o) => o.meanPaid >= top.meanPaid * 0.95);
  const best = close.reduce((a, b) => (b.reserve > a.reserve ? b : a));
  return {
    ready: true,
    sample: days.length,
    needed,
    horizonDays,
    outcomes,
    best: best.reserve,
    note: `On these results, leaving ${usd(best.reserve)} in the account after each payout paid most over ${horizonDays} trading days: ${usd(best.meanPaid)}, with the account closed ${Math.round(best.closedRate * 100)} times in 100.`,
  };
}
