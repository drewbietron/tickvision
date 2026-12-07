/**
 * Staying clear of exchange price limits.
 *
 * Topstep prohibits "holding a position within 2% of a product's price lock
 * limit". CME sets limits in two ways:
 *
 *   Equity index futures have fixed limits measured from the prior day's
 *   settlement: 7% either way overnight, and 7%, 13% and 20% down in regular
 *   hours. The first is the one that can be reached, so it is the one used.
 *
 *   Energy, metals and cryptocurrency futures have dynamic circuit breakers:
 *   price may not move more than 10% of the prior settlement within a rolling
 *   60-minute window.
 *
 * Sources, read 2026-09-29: help.topstep.com articles/8284225;
 * cmegroup.com/trading/price-limits.html and its dynamic circuit breaker FAQ.
 * CME changes limits; PRICE_LIMIT_PCT overrides them per product group.
 */

import type { AssetGroup, Bar } from "../core/types";
import { ctParts } from "../core/time";

export const TOPSTEP_LIMIT_BUFFER = 0.02;
export const DYNAMIC_WINDOW_MS = 60 * 60_000;

export interface PriceLimitRule {
  kind: "fixed" | "dynamic";
  /** The limit, as a fraction of the prior settlement */
  pct: number;
}

export const PRICE_LIMITS: Record<AssetGroup, PriceLimitRule> = {
  equity_index: { kind: "fixed", pct: 0.07 },
  energy: { kind: "dynamic", pct: 0.1 },
  metals: { kind: "dynamic", pct: 0.1 },
  crypto: { kind: "dynamic", pct: 0.1 },
  // CME sets no daily limits on Treasuries or currencies. A fixed 7% band
  // is assumed so the rule errs on the careful side.
  rates: { kind: "fixed", pct: 0.07 },
  fx: { kind: "fixed", pct: 0.07 },
  // The tightest of the grains and livestock, for a market with no figure of its own below.
  agriculture: { kind: "fixed", pct: 0.03 },
};

/**
 * Grains and livestock have daily limits set in cents, reset twice a year,
 * which come to very different shares of price from one market to the next.
 * These are each market's limit as a share of its price, set a little under
 * what CME's limits came to in 2026 so the rule errs on the careful side.
 * They need looking at when CME resets its limits (May and November).
 */
export const MARKET_PRICE_LIMITS: Record<string, PriceLimitRule> = {
  ZC: { kind: "fixed", pct: 0.06 },
  ZW: { kind: "fixed", pct: 0.06 },
  ZS: { kind: "fixed", pct: 0.06 },
  ZM: { kind: "fixed", pct: 0.06 },
  ZL: { kind: "fixed", pct: 0.07 },
  LE: { kind: "fixed", pct: 0.03 },
  HE: { kind: "fixed", pct: 0.045 },
};

/** Minute of the day, Central Time, at which each group's daily settlement is struck. */
export const SETTLEMENT_MINUTE: Record<AssetGroup, number> = {
  equity_index: 15 * 60,
  crypto: 15 * 60,
  energy: 13 * 60 + 30,
  metals: 12 * 60 + 30,
  rates: 14 * 60,
  fx: 14 * 60,
  agriculture: 13 * 60 + 15,
};

export interface PriceLimitInput {
  group: AssetGroup;
  price: number;
  /** Prior settlement, or the best available stand-in for it */
  reference: number | null;
  /** Highest and lowest prices of the last 60 minutes */
  high60: number | null;
  low60: number | null;
  /** Extra room kept beyond Topstep's 2%, as a fraction */
  margin: number;
  rule?: PriceLimitRule;
}

export interface PriceLimitStatus {
  ok: boolean;
  /** How far price has moved, as a fraction, on the measure that applies */
  moved: number;
  /** The move at which the system stands aside */
  allowed: number;
  detail: string;
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

/**
 * Whether price is far enough from its limit to hold a position.
 *
 * For a dynamic limit the exchange's reference price within the window is
 * not published in a form the system can read, so the whole range of the
 * last hour is measured. Price is always inside that range, so its distance
 * to the limit is never less than the limit minus the range.
 */
export function checkPriceLimit(input: PriceLimitInput): PriceLimitStatus {
  const rule = input.rule ?? PRICE_LIMITS[input.group];
  const allowed = Math.max(rule.pct - TOPSTEP_LIMIT_BUFFER - input.margin, 0);

  if (rule.kind === "fixed") {
    if (input.reference === null || input.reference <= 0) {
      return {
        ok: true,
        moved: 0,
        allowed,
        detail: "No prior settlement on record to measure from",
      };
    }
    const moved = Math.abs(input.price / input.reference - 1);
    return {
      ok: moved < allowed,
      moved,
      allowed,
      detail:
        moved < allowed
          ? `${pct(moved)} from the prior settlement; stands aside at ${pct(allowed)}`
          : `${pct(moved)} from the prior settlement, within 2% of the ${pct(rule.pct)} price limit`,
    };
  }

  if (input.high60 === null || input.low60 === null) {
    return { ok: true, moved: 0, allowed, detail: "No price history for the last hour" };
  }
  const base = input.reference && input.reference > 0 ? input.reference : input.price;
  const high = Math.max(input.high60, input.price);
  const low = Math.min(input.low60, input.price);
  const moved = base > 0 ? (high - low) / base : 0;
  return {
    ok: moved < allowed,
    moved,
    allowed,
    detail:
      moved < allowed
        ? `${pct(moved)} range in the last hour; stands aside at ${pct(allowed)}`
        : `${pct(moved)} range in the last hour, within 2% of the ${pct(rule.pct)} circuit breaker`,
  };
}

/**
 * The prior settlement, estimated from stored bars as the last price at or
 * before the settlement minute of the most recent session that has settled.
 * Bars must be in time order. Null when none reaches back that far.
 */
export function priorSettlement(bars: Bar[], now: number, group: AssetGroup): number | null {
  const minute = SETTLEMENT_MINUTE[group];
  const t0 = Math.floor(now / 60_000) * 60_000;
  // The most recent time of day at which a settlement is struck...
  const since = (ctParts(t0).minuteOfDay - minute + 1440) % 1440;
  let settleAt = t0 - since * 60_000;
  // ...on a day the market settles.
  for (let i = 0; i < 3; i++) {
    const weekday = ctParts(settleAt).weekday;
    if (weekday !== 0 && weekday !== 6) break;
    settleAt -= 24 * 60 * 60_000;
  }

  let price: number | null = null;
  for (const b of bars) {
    if (b.t > settleAt) break;
    // A bar more than a day older than the settlement is from another session.
    if (settleAt - b.t <= 24 * 60 * 60_000) price = b.c;
  }
  return price;
}

/** Highest and lowest prices in the 60 minutes to `now`. */
export function rangeOfLastHour(
  bars: Bar[],
  now: number
): { high: number; low: number } | null {
  let high = -Infinity;
  let low = Infinity;
  for (let i = bars.length - 1; i >= 0; i--) {
    const b = bars[i] as Bar;
    if (b.t > now) continue;
    if (now - b.t > DYNAMIC_WINDOW_MS) break;
    if (b.h > high) high = b.h;
    if (b.l < low) low = b.l;
  }
  return Number.isFinite(high) && Number.isFinite(low) ? { high, low } : null;
}
