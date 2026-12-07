/**
 * Topstep's rules, as numbers.
 *
 * Everything the system knows about what Topstep allows lives in this
 * directory. Nothing outside it hard-codes a Topstep figure.
 *
 * Sources, all at help.topstep.com, read 2026-09-29:
 *   Trading Combine Parameters ............ articles/8284197
 *   Express Funded Account Parameters ..... articles/8284215
 *   Express Funded Account Activation ..... articles/8284217
 *   What is the Maximum Loss Limit ........ articles/8284204
 *   Daily Loss Limit ...................... articles/10490293
 *   Consistency at Topstep ................ articles/8284208
 *   What is the Scaling Plan .............. articles/8284223 (tiers read from its chart)
 *   Topstep Payout Policy ................. articles/8284233
 *   Risk Adjustments: High Risk/Volatility  articles/13613539
 *   When and What Products Can I Trade .... articles/8284206
 *   Live Funded Account Parameters ........ articles/10657969
 *   Prohibited Conduct .................... articles/10296582
 *   Prohibited Trading Strategies ......... articles/10305426
 *   Trading Within 2% of a Price Limit .... articles/8284225
 *
 * Rules change. Treat these as defaults to verify against your own account
 * dashboard, and override with environment variables where they differ.
 */

import type { AccountType } from "../core/config";

export const RULES_READ_ON = "2026-09-29";

export type PayoutPath = "standard" | "consistency";

export interface ScalingTier {
  /** Tier applies while the account balance is above this */
  minBalance: number;
  /** Whether a balance of exactly `minBalance` is in the tier */
  inclusive: boolean;
  maxMini: number;
}

export interface PayoutRules {
  path: PayoutPath;
  /** Standard: days of at least `winningDayUsd` needed for each payout */
  winningDaysRequired: number | null;
  winningDayUsd: number;
  /** Consistency: days with at least one trade needed for each payout */
  tradingDaysRequired: number | null;
  /** Consistency: the largest day as a share of net profit since the last payout */
  consistencyPct: number | null;
  /** The most that can be requested at once */
  cap: number;
  /** A request may not exceed this share of the balance */
  shareOfBalance: number;
  minimum: number;
  /** Share of a payout that is paid to the trader */
  split: number;
}

export interface AccountRules {
  type: AccountType;
  size: number;
  startingBalance: number;
  maxLossLimit: number;
  /** The loss floor trails end-of-day balance upward until it reaches this, then locks */
  floorLockBalance: number;
  /** Optional at Topstep; null when not enabled on the account */
  dailyLossLimit: number | null;
  /** Trading Combine objective; null where there is none */
  profitTarget: number | null;
  /** Trading Combine: it cannot be passed in fewer trading days than this */
  minDaysToPass: number | null;
  /** Position limit in mini-equivalents, before any scaling plan */
  maxMiniEquivalents: number;
  /**
   * Combine: the best day may not exceed this share of the profit target.
   * Express Funded, Consistency path: nor this share of net profit since the
   * last payout. Null where no consistency target applies.
   */
  consistencyPct: number | null;
  /** Express Funded only: position limit by balance, updated between sessions */
  scalingPlan: ScalingTier[] | null;
  /** Temporary ceilings on volatile products, in contracts of that product */
  productLimits: Record<string, number>;
  /** Express Funded only: the scaling plan for those products, in mini-equivalents */
  restrictedScaling: ScalingTier[] | null;
  /** Most contracts of an affected micro that may be opened around a CPI release */
  cpiMicroCap: number;
  /** Express Funded only */
  payout: PayoutRules | null;
  /** The account may be closed after this many days without a trade */
  inactivityDays: number | null;
}

const SIZES = [50_000, 100_000, 150_000] as const;
export type Size = (typeof SIZES)[number];

const MLL: Record<Size, number> = { 50000: 2000, 100000: 3000, 150000: 4500 };
const DLL: Record<Size, number> = { 50000: 1000, 100000: 2000, 150000: 3000 };
const TARGET: Record<Size, number> = { 50000: 3000, 100000: 6000, 150000: 9000 };
const MAX_MINI: Record<Size, number> = { 50000: 5, 100000: 10, 150000: 15 };

export const COMBINE_CONSISTENCY_PCT = 0.55;
export const XFA_CONSISTENCY_PCT = 0.4;
export const COMBINE_MIN_DAYS = 2;
export const WINNING_DAY_USD = 150;
export const MIN_PAYOUT_USD = 125;
export const PROFIT_SPLIT = 0.9;
export const XFA_INACTIVITY_DAYS = 30;
/** One-time fee to activate an Express Funded Account, unless the Combine was bought without one */
export const XFA_ACTIVATION_FEE_USD = 149;
export const MAX_ACTIVE_XFAS = 5;

/**
 * The trading day. Positions must be flat by `flatBy`; Topstep's risk
 * managers start flattening at `noNewPositionsAfter`. A day's result counts
 * toward a payout once it locks at `dayLocks`. All Central Time.
 */
export const SESSION = {
  opens: "17:00",
  noNewPositionsAfter: "15:08",
  flatBy: "15:10",
  dayLocks: "16:00",
} as const;

const above = (minBalance: number, maxMini: number): ScalingTier => ({
  minBalance,
  inclusive: false,
  maxMini,
});
const from = (minBalance: number, maxMini: number): ScalingTier => ({
  minBalance,
  inclusive: true,
  maxMini,
});

/**
 * Express Funded scaling plan, read from the chart in "What is the Scaling
 * Plan?". The chart's bands are "Below $1,500", "$1,500 - $2,000" and "Above
 * $2,000", so a balance of exactly $2,000 is in the middle band.
 */
const SCALING: Record<Size, ScalingTier[]> = {
  50000: [above(2000, 5), from(1500, 3), from(-Infinity, 2)],
  100000: [above(3000, 10), above(2000, 5), from(1500, 4), from(-Infinity, 3)],
  150000: [
    above(4500, 15),
    above(3000, 10),
    above(2000, 5),
    from(1500, 4),
    from(-Infinity, 3),
  ],
};

/**
 * Temporary ceilings on volatile products for the Trading Combine and
 * Express Funded Account, in contracts of that product. Topstep lifts and
 * changes these without notice; TOPSTEP_PRODUCT_LIMITS overrides them.
 */
const RESTRICTED: Record<string, Record<Size, number>> = {
  CL: { 50000: 3, 100000: 6, 150000: 9 },
  QM: { 50000: 3, 100000: 6, 150000: 9 },
  MCL: { 50000: 30, 100000: 60, 150000: 90 },
  RB: { 50000: 3, 100000: 6, 150000: 9 },
  HO: { 50000: 3, 100000: 6, 150000: 9 },
  GC: { 50000: 3, 100000: 6, 150000: 9 },
  MGC: { 50000: 30, 100000: 60, 150000: 90 },
  SI: { 50000: 0, 100000: 0, 150000: 0 },
  SIL: { 50000: 2, 100000: 4, 150000: 6 },
  HG: { 50000: 0, 100000: 0, 150000: 0 },
  MHG: { 50000: 2, 100000: 4, 150000: 6 },
  PL: { 50000: 0, 100000: 0, 150000: 0 },
};

/**
 * Express Funded: restricted products follow their own scaling plan, stated
 * in contracts of the full-size product ("$2,000 balance = 3 contracts").
 */
const RESTRICTED_SCALING: Record<Size, ScalingTier[]> = {
  50000: [from(2000, 3), from(-Infinity, 1)],
  100000: [from(3000, 6), from(2000, 3), from(1500, 2), from(-Infinity, 1)],
  150000: [from(4500, 9), from(3000, 6), from(2000, 3), from(1500, 2), from(-Infinity, 1)],
};

const PAYOUT_CAP: Record<PayoutPath, Record<Size, number>> = {
  standard: { 50000: 2000, 100000: 3000, 150000: 5000 },
  consistency: { 50000: 3000, 100000: 4000, 150000: 6000 },
};

/**
 * Around a CPI release, from five minutes before to five minutes after, new
 * positions in minis are blocked and in these micros are capped.
 */
export const CPI = {
  beforeMin: 5,
  afterMin: 5,
  microCap: { 50000: 3, 100000: 6, 150000: 9 } as Record<Size, number>,
  micros: ["MES", "M2K", "MYM", "MNQ", "MGC", "SIL", "MHG"],
  blockedMinis: ["ES", "RTY", "YM", "NQ", "NKD", "GC", "SI", "HG", "PL"],
} as const;

export function isCpi(eventTitle: string | undefined): boolean {
  return eventTitle !== undefined && /\bCPI\b|consumer price/i.test(eventTitle);
}

/**
 * Most contracts of a product that may be held into a CPI release. Null when
 * the release does not restrict the product.
 */
export function cpiContractCap(rules: AccountRules, symbol: string): number | null {
  const s = symbol.toUpperCase();
  if ((CPI.blockedMinis as readonly string[]).includes(s)) return 0;
  if ((CPI.micros as readonly string[]).includes(s)) return rules.cpiMicroCap;
  return null;
}

function nearestSize(size: number): Size {
  return SIZES.reduce((best, s) =>
    Math.abs(s - size) < Math.abs(best - size) ? s : best
  );
}

export interface RuleOptions {
  /** Whether the optional Daily Loss Limit is enabled on the account */
  dailyLossLimitEnabled?: boolean;
  /** Express Funded: the payout path chosen at activation. It cannot be changed. */
  payoutPath?: PayoutPath;
  /**
   * Whether the payout cap is doubled. Topstep does this for a Trading
   * Combine bought with a Daily Loss Limit from 2 June 2026.
   */
  payoutCapDoubled?: boolean;
  /** Replaces the temporary product ceilings. An empty object removes them all. */
  productLimits?: Record<string, number>;
}

export function payoutRulesFor(
  size: number,
  path: PayoutPath,
  capDoubled = false
): PayoutRules {
  const s = nearestSize(size);
  const standard = path === "standard";
  return {
    path,
    winningDaysRequired: standard ? 5 : null,
    winningDayUsd: WINNING_DAY_USD,
    tradingDaysRequired: standard ? null : 3,
    consistencyPct: standard ? null : XFA_CONSISTENCY_PCT,
    cap: PAYOUT_CAP[path][s] * (capDoubled ? 2 : 1),
    shareOfBalance: 0.5,
    minimum: MIN_PAYOUT_USD,
    split: PROFIT_SPLIT,
  };
}

export function rulesFor(
  type: AccountType,
  size: number,
  options: RuleOptions = {}
): AccountRules {
  const s = nearestSize(size);
  const dll = options.dailyLossLimitEnabled ? DLL[s] : null;
  const productLimits =
    options.productLimits ??
    Object.fromEntries(Object.entries(RESTRICTED).map(([k, v]) => [k, v[s]]));
  const shared = {
    type,
    size: s,
    maxLossLimit: MLL[s],
    dailyLossLimit: dll,
    maxMiniEquivalents: MAX_MINI[s],
    productLimits,
    cpiMicroCap: CPI.microCap[s],
  };

  if (type === "xfa") {
    const payout = payoutRulesFor(s, options.payoutPath ?? "standard", options.payoutCapDoubled);
    return {
      ...shared,
      startingBalance: 0,
      floorLockBalance: 0,
      profitTarget: null,
      minDaysToPass: null,
      consistencyPct: payout.consistencyPct,
      scalingPlan: SCALING[s],
      restrictedScaling: RESTRICTED_SCALING[s],
      payout,
      inactivityDays: XFA_INACTIVITY_DAYS,
    };
  }

  const combine = type === "combine";
  return {
    ...shared,
    startingBalance: s,
    floorLockBalance: s,
    profitTarget: combine ? TARGET[s] : null,
    minDaysToPass: combine ? COMBINE_MIN_DAYS : null,
    consistencyPct: combine ? COMBINE_CONSISTENCY_PCT : null,
    scalingPlan: null,
    restrictedScaling: null,
    payout: null,
    inactivityDays: null,
  };
}

function tierFor(tiers: ScalingTier[], balance: number): ScalingTier | undefined {
  return tiers.find((t) => (t.inclusive ? balance >= t.minBalance : balance > t.minBalance));
}

/** Position limit in mini-equivalents at the given balance, honoring the scaling plan. */
export function venueMaxMini(rules: AccountRules, balance: number): number {
  if (!rules.scalingPlan) return rules.maxMiniEquivalents;
  return tierFor(rules.scalingPlan, balance)?.maxMini ?? rules.maxMiniEquivalents;
}

/**
 * Most contracts of one product that may be held, from the limits that apply
 * to that product alone. Infinity when the product is not restricted. The
 * account-wide limit from `venueMaxMini` applies as well.
 *
 * `weight` is what one contract counts for against a limit stated in minis.
 */
export function productMaxContracts(
  rules: AccountRules,
  symbol: string,
  weight: number,
  balance: number
): number {
  const ceiling = rules.productLimits[symbol.toUpperCase()];
  if (ceiling === undefined) return Infinity;
  if (!rules.restrictedScaling || weight <= 0) return ceiling;
  const minis = tierFor(rules.restrictedScaling, balance)?.maxMini ?? 0;
  return Math.min(ceiling, Math.floor(minis / weight + 1e-9));
}

export interface DetectedAccount {
  type?: AccountType;
  size?: number;
  /** Live Funded accounts may not be traded through the API */
  liveFunded: boolean;
  /** Whether the name says a Daily Loss Limit was bought with the account */
  dailyLossLimit?: boolean;
}

/**
 * Best-effort read of account type and size from a TopstepX account name,
 * e.g. "50KTC-SKU-V2-DLL-1234-12345678" or "EXPRESS-V2-...". What is set on
 * the dashboard always wins over this.
 */
export function detectAccount(name: string): DetectedAccount {
  const n = name.toUpperCase();
  const sizeMatch = /(\d{2,3})K/.exec(n);
  const size = sizeMatch ? Number(sizeMatch[1]) * 1000 : undefined;

  let type: AccountType | undefined;
  if (/PRAC/.test(n)) type = "practice";
  else if (/XFA|EXPRESS|EXP/.test(n)) type = "xfa";
  else if (/TC|COMBINE/.test(n)) type = "combine";

  const liveFunded = /LIVE|LFA/.test(n) && type === undefined;
  // Seen on accounts bought with the limit: 50KTC-SKU-V2-DLL-1234-12345678
  const dailyLossLimit = /(^|-)DLL(-|$)/.test(n) ? true : undefined;
  return { type, size, liveFunded, dailyLossLimit };
}

/** Parse "MCL:30,MGC:30" into product ceilings. "none" removes them all. */
export function parseProductLimits(raw: string | undefined): Record<string, number> | undefined {
  const text = raw?.trim();
  if (!text) return undefined;
  if (/^none$/i.test(text)) return {};
  const out: Record<string, number> = {};
  for (const part of text.split(",")) {
    const [symbol, value] = part.split(":").map((x) => x.trim());
    const n = Number(value);
    if (!symbol || !Number.isInteger(n) || n < 0) {
      throw new Error(
        `TOPSTEP_PRODUCT_LIMITS: "${part.trim()}" is not SYMBOL:CONTRACTS, for example MCL:30`
      );
    }
    out[symbol.toUpperCase()] = n;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Hedging across accounts
// ---------------------------------------------------------------------------

/**
 * Topstep prohibits "simultaneously going long and short the same or
 * correlated instrument across multiple accounts — such as MES/ES, MNQ/NQ",
 * "even if the overlap is brief or unintentional". Accounts closed for it
 * lose their payouts. Practice accounts are not counted.
 *
 * Products are grouped here by what moves together, from Topstep's list of
 * permitted products. Topstep does not publish which pairs it treats as
 * correlated beyond its two examples, so the grouping is deliberately wide.
 */
const FAMILIES: Record<string, string[]> = {
  stock_indexes: ["ES", "MES", "NQ", "MNQ", "RTY", "M2K", "YM", "MYM", "NKD"],
  // "BTC" and "ETH" are the markets' names here; their micros are what trades.
  crypto: ["MBT", "MET", "BTC", "ETH"],
  precious_metals: ["GC", "MGC", "SI", "SIL", "PL"],
  copper: ["HG", "MHG"],
  crude_oil: ["CL", "MCL", "QM", "RB", "HO"],
  natural_gas: ["NG", "QG", "MNG"],
  treasuries: ["ZT", "ZF", "ZN", "TN", "ZB", "UB"],
  currencies: ["6A", "6B", "6C", "6E", "6J", "6S", "E7", "M6E", "M6A", "6M", "6N", "M6B"],
  grains: ["ZC", "ZW", "ZS", "ZM", "ZL"],
  livestock: ["HE", "LE"],
};

/** Markets that are the same thing in two sizes. */
const UNDERLYINGS: Record<string, string[]> = {
  ES: ["ES", "MES"],
  NQ: ["NQ", "MNQ"],
  RTY: ["RTY", "M2K"],
  YM: ["YM", "MYM"],
  GC: ["GC", "MGC"],
  SI: ["SI", "SIL"],
  HG: ["HG", "MHG"],
  CL: ["CL", "MCL", "QM"],
  NG: ["NG", "QG", "MNG"],
  "6E": ["6E", "E7", "M6E"],
  "6A": ["6A", "M6A"],
  "6B": ["6B", "M6B"],
  BTC: ["BTC", "MBT"],
  ETH: ["ETH", "MET"],
};

const lookup = (table: Record<string, string[]>): Map<string, string> =>
  new Map(Object.entries(table).flatMap(([key, roots]) => roots.map((r) => [r, key] as const)));
const FAMILY_OF = lookup(FAMILIES);
const UNDERLYING_OF = lookup(UNDERLYINGS);

export type HedgeScope = "family" | "underlying";

/**
 * What a product is grouped with when looking for opposite positions. A
 * product that is not recognized is grouped only with itself.
 */
export function hedgeKey(root: string, scope: HedgeScope): string {
  const r = root.toUpperCase();
  return (scope === "family" ? FAMILY_OF.get(r) : UNDERLYING_OF.get(r)) ?? r;
}

export interface HeldElsewhere {
  accountName: string;
  /** Product root, such as "MNQ" */
  root: string;
  side: "long" | "short";
  size: number;
}

/**
 * The position in another account that a trade would be opposite to, or
 * null when there is none.
 */
export function oppositeElsewhere(
  root: string,
  side: "long" | "short",
  elsewhere: HeldElsewhere[],
  scope: HedgeScope
): HeldElsewhere | null {
  const key = hedgeKey(root, scope);
  return (
    elsewhere.find((p) => p.side !== side && p.size > 0 && hedgeKey(p.root, scope) === key) ??
    null
  );
}
