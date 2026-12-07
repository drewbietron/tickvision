/**
 * The Topstep program, stage by stage.
 *
 *   Trading Combine          Simulated. The aim is to pass: reach the profit
 *                            target without the best day being more than 55%
 *                            of it, and without touching the loss limit.
 *   Express Funded Account   Simulated, paid in real money. Starts at $0.
 *                            The aim is payouts, and never touching the loss
 *                            limit, which closes the account for good.
 *   Live Funded Account      Real capital. Topstep decides when. The API is
 *                            not available there, so the system cannot
 *                            trade it.
 *
 * This file works out where an account stands and what it needs next. It
 * decides nothing about trades; the risk engine does that, from the same
 * rules.
 */

import { ctParts, tradingDay } from "../core/time";
import {
  venueMaxMini,
  type AccountRules,
  type PayoutPath,
} from "../topstep/rules";

export interface DayResult {
  /** Trading day, YYYY-MM-DD */
  day: string;
  /** Net of fees */
  pnl: number;
  trades: number;
}

export interface PayoutRecord {
  id?: number;
  t: number;
  /** Trading day the request belongs to. It does not count toward the next payout. */
  day: string;
  amount: number;
  balanceBefore: number;
  balanceAfter: number;
  /** Entered on the dashboard, or inferred from a drop in the broker's balance */
  source: "recorded" | "detected";
}

export interface CombineStatus {
  baseTarget: number;
  /** The target in force, which rises if the best day is too large */
  target: number;
  targetRaised: boolean;
  profit: number;
  remaining: number;
  bestDay: number;
  /** A best day above this raises the target */
  bestDayLimit: number;
  daysTraded: number;
  minDays: number;
  passed: boolean;
  blockers: string[];
}

export interface PayoutStatus {
  path: PayoutPath;
  /** Results that count toward the next payout */
  days: DayResult[];
  winningDays: number;
  winningDaysRequired: number | null;
  winningDayUsd: number;
  tradingDays: number;
  tradingDaysRequired: number | null;
  /** Net profit over the days that count */
  netProfit: number;
  bestDay: number;
  /** Best day as a share of net profit; null until there is a profit */
  consistency: number | null;
  consistencyLimit: number | null;
  /** Balance gained since the last payout */
  profitSincePayout: number;
  eligible: boolean;
  blockers: string[];
  /** The most Topstep would pay now; 0 until eligible */
  available: number;
  /** What the rules would allow at this balance once eligible */
  ceiling: number;
  cap: number;
  /** The amount that leaves the reserve in the account */
  recommended: number;
  reserve: number;
  /** The trader's share of the recommended amount, before transfer fees */
  youReceive: number;
  split: number;
  /** The account after the recommended payout */
  after: { balance: number; cushion: number; maxMini: number } | null;
  /** Whether the loss limit has reached $0, where it stays */
  floorLocked: boolean;
  payouts: PayoutRecord[];
  totalPaid: number;
}

export interface Inactivity {
  lastTradeDay: string | null;
  days: number;
  limit: number;
  warn: boolean;
}

export type StageKey = "combine" | "xfa" | "payouts" | "live";

export interface ProgramStatus {
  stage: AccountRules["type"];
  stages: { key: StageKey; label: string; state: "done" | "current" | "ahead" | "manual" }[];
  objective: string;
  /** What has to happen next, in order, and who does it */
  next: { who: "engine" | "you" | "topstep"; what: string }[];
  combine: CombineStatus | null;
  payout: PayoutStatus | null;
  inactivity: Inactivity | null;
}

export interface ProgramInput {
  rules: AccountRules;
  now: number;
  balance: number;
  lossFloor: number;
  /** Results by trading day for this account, oldest first */
  days: DayResult[];
  payouts: PayoutRecord[];
  /** Balance to leave in the account after a payout */
  reserve: number;
}

const usd = (x: number) =>
  `${x < 0 ? "-" : ""}$${Math.abs(x).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;

const LOCK_MINUTE = 16 * 60;
const OPEN_MINUTE = 17 * 60;

/** A day's result counts once it locks at 4:00 PM CT. */
export function isLocked(day: string, now: number): boolean {
  const today = tradingDay(now);
  if (day < today) return true;
  if (day > today) return false;
  const m = ctParts(now).minuteOfDay;
  return m >= LOCK_MINUTE && m < OPEN_MINUTE;
}

export function combineStatus(input: ProgramInput): CombineStatus | null {
  const { rules, balance, days, now } = input;
  if (rules.profitTarget === null || rules.consistencyPct === null) return null;

  const traded = days.filter((d) => d.trades > 0);
  const bestDay = Math.max(0, ...traded.map((d) => d.pnl));
  const bestDayLimit = rules.consistencyPct * rules.profitTarget;
  const target = Math.max(rules.profitTarget, bestDay / rules.consistencyPct);
  const profit = balance - rules.startingBalance;
  const minDays = rules.minDaysToPass ?? 1;
  const daysTraded = traded.filter((d) => isLocked(d.day, now) || d.trades > 0).length;

  const blockers: string[] = [];
  if (profit < target) blockers.push(`${usd(target - profit)} short of the profit target`);
  if (daysTraded < minDays) {
    blockers.push(`Traded on ${daysTraded} of the ${minDays} days needed`);
  }

  return {
    baseTarget: rules.profitTarget,
    target,
    targetRaised: target > rules.profitTarget + 0.005,
    profit,
    remaining: Math.max(target - profit, 0),
    bestDay,
    bestDayLimit,
    daysTraded,
    minDays,
    passed: blockers.length === 0,
    blockers,
  };
}

/** The results that count toward the next payout: after the last request, and locked. */
export function cycleDays(days: DayResult[], payouts: PayoutRecord[], now: number): DayResult[] {
  const last = payouts.reduce<PayoutRecord | null>(
    (a, p) => (a === null || p.t > a.t ? p : a),
    null
  );
  return days.filter((d) => (last === null || d.day > last.day) && isLocked(d.day, now));
}

export function payoutStatus(input: ProgramInput): PayoutStatus | null {
  const { rules, balance, lossFloor, payouts, now, reserve } = input;
  const p = rules.payout;
  if (!p) return null;

  const days = cycleDays(input.days, payouts, now);
  const traded = days.filter((d) => d.trades > 0);
  const winningDays = traded.filter((d) => d.pnl >= p.winningDayUsd).length;
  const netProfit = traded.reduce((a, d) => a + d.pnl, 0);
  const bestDay = Math.max(0, ...traded.map((d) => d.pnl));
  const consistency = netProfit > 0 ? bestDay / netProfit : null;

  const last = [...payouts].sort((a, b) => b.t - a.t)[0];
  const profitSincePayout = last ? balance - last.balanceAfter : balance;

  const ceiling = Math.max(Math.floor(Math.min(p.shareOfBalance * balance, p.cap)), 0);

  const blockers: string[] = [];
  if (p.winningDaysRequired !== null && winningDays < p.winningDaysRequired) {
    const need = p.winningDaysRequired - winningDays;
    blockers.push(
      `${need} more winning day${need === 1 ? "" : "s"} of ${usd(p.winningDayUsd)} or more`
    );
  }
  if (p.tradingDaysRequired !== null && traded.length < p.tradingDaysRequired) {
    const need = p.tradingDaysRequired - traded.length;
    blockers.push(`${need} more day${need === 1 ? "" : "s"} with at least one trade`);
  }
  if (p.consistencyPct !== null) {
    if (consistency === null) {
      blockers.push("No net profit yet to measure consistency against");
    } else if (consistency > p.consistencyPct + 1e-9) {
      // best <= pct * (net + more)  =>  more >= best / pct - net
      const more = bestDay / p.consistencyPct - netProfit;
      blockers.push(
        `Best day is ${(consistency * 100).toFixed(0)}% of net profit; ${usd(more)} more on other days brings it to ${(p.consistencyPct * 100).toFixed(0)}%`
      );
    }
  }
  if (last && profitSincePayout <= 0) {
    blockers.push(`Balance is ${usd(-profitSincePayout)} below where the last payout left it`);
  }
  if (ceiling < p.minimum) {
    blockers.push(
      `Half the balance is ${usd(Math.max(p.shareOfBalance * balance, 0))}, under the ${usd(p.minimum)} minimum`
    );
  }

  const eligible = blockers.length === 0;
  const available = eligible ? ceiling : 0;
  const room = Math.floor(balance - reserve);
  const recommended = available > 0 && Math.min(available, room) >= p.minimum
    ? Math.min(available, room)
    : 0;

  return {
    path: p.path,
    days,
    winningDays,
    winningDaysRequired: p.winningDaysRequired,
    winningDayUsd: p.winningDayUsd,
    tradingDays: traded.length,
    tradingDaysRequired: p.tradingDaysRequired,
    netProfit,
    bestDay,
    consistency,
    consistencyLimit: p.consistencyPct,
    profitSincePayout,
    eligible,
    blockers,
    available,
    ceiling,
    cap: p.cap,
    recommended,
    reserve,
    youReceive: recommended * p.split,
    split: p.split,
    after:
      recommended > 0
        ? {
            balance: balance - recommended,
            // After any payout the loss limit sits at $0 for good.
            cushion: balance - recommended - Math.max(lossFloor, 0),
            maxMini: venueMaxMini(rules, balance - recommended),
          }
        : null,
    floorLocked: lossFloor >= rules.floorLockBalance,
    payouts: [...payouts].sort((a, b) => b.t - a.t),
    totalPaid: payouts.reduce((a, x) => a + x.amount, 0),
  };
}

export function inactivity(input: ProgramInput): Inactivity | null {
  const limit = input.rules.inactivityDays;
  if (limit === null) return null;
  const traded = input.days.filter((d) => d.trades > 0);
  const lastTradeDay = traded.length ? (traded[traded.length - 1] as DayResult).day : null;
  const since = lastTradeDay ?? (input.days[0]?.day ?? tradingDay(input.now));
  const days = Math.max(
    Math.round((Date.parse(tradingDay(input.now)) - Date.parse(since)) / 86_400_000),
    0
  );
  return { lastTradeDay, days, limit, warn: days >= limit - 10 };
}

export function programStatus(input: ProgramInput): ProgramStatus {
  const { rules } = input;
  const combine = combineStatus(input);
  const payout = payoutStatus(input);
  const idle = inactivity(input);
  const next: ProgramStatus["next"] = [];

  let objective: string;
  if (rules.type === "combine" && combine) {
    if (combine.passed) {
      objective = "The Trading Combine is passed. The engine has stopped trading it.";
      next.push(
        { who: "topstep", what: "Marks the Combine as passed, which can take 30 minutes, and sends a confirmation email." },
        { who: "you", what: "Activate the Express Funded Account from the Combine's Trade Report in the Topstep dashboard, and choose its payout path. The choice cannot be changed." },
        { who: "you", what: "Set TOPSTEP_ACCOUNT_ID to the new account, TOPSTEP_ACCOUNT_TYPE=xfa and TOPSTEP_PAYOUT_PATH in .env, then restart the engine." }
      );
    } else {
      objective = `Pass the Trading Combine: ${usd(combine.remaining)} more profit, with no day above ${usd(combine.bestDayLimit)}, without touching the loss limit.`;
      next.push({ who: "engine", what: "Trades toward the target and stops the moment it is reached." });
      if (combine.targetRaised) {
        next.push({
          who: "engine",
          what: `The best day of ${usd(combine.bestDay)} was above ${usd(combine.bestDayLimit)}, so the target is now ${usd(combine.target)}.`,
        });
      }
    }
  } else if (rules.type === "xfa" && payout) {
    if (payout.eligible) {
      objective = `A payout of up to ${usd(payout.available)} can be requested now.`;
      if (payout.recommended > 0) {
        next.push({
          who: "you",
          what: `Request ${usd(payout.recommended)} in the Topstep dashboard. That leaves ${usd(payout.after?.balance ?? 0)} in the account. You receive ${usd(payout.youReceive)} before transfer fees.`,
        });
      } else {
        next.push({
          who: "you",
          what: `Taking a payout now would leave less than the ${usd(payout.reserve)} reserve to trade with. Waiting is recommended; the choice is yours.`,
        });
      }
      next.push({ who: "you", what: "Record the payout on this dashboard once requested, so the engine trades to the new balance and loss limit." });
    } else {
      objective = `Earn the next payout: ${payout.blockers[0] ?? "keep trading"}.`;
      next.push({ who: "engine", what: "Trades toward the payout requirements, and never risks the loss limit to get there." });
    }
    if (!payout.floorLocked) {
      next.push({
        who: "engine",
        what: `Builds the balance to ${usd(rules.maxLossLimit)}, where the loss limit reaches $0 and stops following the balance.`,
      });
    }
    next.push({
      who: "topstep",
      what: "May call the account up to a Live Funded Account at any time. It cannot be declined, and the engine cannot trade a live account.",
    });
  } else {
    objective = "Practice account. No objective applies.";
  }

  if (idle?.warn) {
    next.unshift({
      who: "you",
      what: `No trade for ${idle.days} days. Topstep may close an account after ${idle.limit}.`,
    });
  }

  const at = rules.type;
  const stages: ProgramStatus["stages"] = [
    {
      key: "combine",
      label: "Trading Combine",
      state: at === "combine" ? "current" : at === "xfa" ? "done" : "ahead",
    },
    {
      key: "xfa",
      label: "Express Funded",
      state: at === "xfa" ? ((payout?.payouts.length ?? 0) > 0 ? "done" : "current") : "ahead",
    },
    {
      key: "payouts",
      label: "Payouts",
      state: at === "xfa" && (payout?.payouts.length ?? 0) > 0 ? "current" : "ahead",
    },
    { key: "live", label: "Live Funded", state: "manual" },
  ];

  return { stage: at, stages, objective, next, combine, payout, inactivity: idle };
}
