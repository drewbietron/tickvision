/**
 * Mirror a strategy to the opposite side. A long setup and its short mirror
 * are the same idea, so seeds and lab discoveries are tested in both
 * directions without being written twice.
 */

import {
  mapComparisons,
  type Comparison,
  type CompareOp,
  type StopRule,
  type StrategySpec,
  type TargetRule,
} from "./dsl";

/** Features that swap with a counterpart when direction flips. */
const SWAP: Record<string, string> = {
  high: "low",
  low: "high",
  or_high: "or_low",
  or_low: "or_high",
  prior_high: "prior_low",
  prior_low: "prior_high",
  day_high: "day_low",
  day_low: "day_high",
  on_high: "on_low",
  on_low: "on_high",
  donchian_high: "donchian_low",
  donchian_low: "donchian_high",
  bb_upper: "bb_lower",
  bb_lower: "bb_upper",
  vwap_upper: "vwap_lower",
  vwap_lower: "vwap_upper",
  upper_wick_pct: "lower_wick_pct",
  lower_wick_pct: "upper_wick_pct",
  plus_di: "minus_di",
  minus_di: "plus_di",
  vah: "val",
  val: "vah",
  dev_vah: "dev_val",
  dev_val: "dev_vah",
  ib_high: "ib_low",
  ib_low: "ib_high",
  accept_above: "accept_below",
  accept_below: "accept_above",
  ib_ext_up: "ib_ext_down",
  ib_ext_down: "ib_ext_up",
  period_high: "period_low",
  period_low: "period_high",
};

/** Signed features: the mirror compares against the negated constant. */
const NEGATE = new Set([
  "ema20_slope",
  "zscore",
  "vwap_dist_atr",
  "bar_dir",
  "streak",
  "ret5_atr",
  "ret20_atr",
  "poc_dist_atr",
  "dev_poc_dist_atr",
  "value_pos",
  "open_vs_value",
  "one_timeframing",
  "delta_ratio",
  "delta_ratio_3",
  "cvd_session",
  "cvd_rth",
]);

/** Oscillators centred on 50: the mirror compares against 100 minus the constant. */
const COMPLEMENT = new Set(["rsi"]);

/** Price-like features: comparing two of them flips the operator when mirrored. */
const PRICE = new Set([
  "open",
  "high",
  "low",
  "close",
  "ema9",
  "ema20",
  "ema50",
  "ema60",
  "ema200",
  "ema240",
  "sma20",
  "vwap",
  "rth_vwap",
  "prior_close",
  "poc",
  "dev_poc",
  "period_half_back",
  "day_half_back",
  ...Object.keys(SWAP).filter(
    (k) => !k.endsWith("_pct") && !k.endsWith("_di") && !k.startsWith("accept_") && !k.startsWith("ib_ext_")
  ),
]);

const FLIP: Record<CompareOp, CompareOp> = {
  ">": "<",
  ">=": "<=",
  "<": ">",
  "<=": ">=",
  crosses_above: "crosses_below",
  crosses_below: "crosses_above",
};

const swapName = (name: string) => SWAP[name] ?? name;

function mirrorComparison(c: Comparison): Comparison {
  const out: Comparison = { ...c, left: swapName(c.left) };

  if (typeof c.right === "string") {
    out.right = swapName(c.right);
    const bothPrice = PRICE.has(c.left) && PRICE.has(c.right);
    const bothSigned = NEGATE.has(c.left) && NEGATE.has(c.right);
    if (bothPrice || bothSigned) {
      out.op = FLIP[c.op];
      if (c.offsetAtr !== undefined) out.offsetAtr = -c.offsetAtr;
    }
    return out;
  }

  if (NEGATE.has(c.left)) {
    out.op = FLIP[c.op];
    // Avoid -0, which is not equal to 0 under Object.is
    out.right = c.right === 0 ? 0 : -c.right;
  } else if (COMPLEMENT.has(c.left)) {
    out.op = FLIP[c.op];
    out.right = 100 - c.right;
  }
  // Direction-neutral features (adx, rvol, atr_pctile, time) are unchanged.
  return out;
}

function mirrorStop(stop: StopRule): StopRule {
  return stop.type === "level"
    ? { ...stop, feature: swapName(stop.feature) }
    : { ...stop };
}

function mirrorTarget(target: TargetRule): TargetRule {
  return target.type === "level"
    ? { ...target, feature: swapName(target.feature) }
    : { ...target };
}

/** "A long upper wick" describes a bar, not a side: its "long" stays. */
const NOT_A_SIDE = "(?! (?:upper|lower) wick)";

const swapWord = (s: string, a: string, b: string, guard = "") =>
  s
    .replace(new RegExp(`\\b${a}\\b${guard}`, "g"), "\u0000")
    .replace(new RegExp(`\\b${b}\\b${guard}`, "g"), a)
    .replace(/\u0000/g, b);

function mirrorText(text: string): string {
  let out = text;
  for (const [a, b] of [
    ["long", "short"],
    ["Long", "Short"],
    ["above", "below"],
    ["up", "down"],
    ["high", "low"],
    ["highs", "lows"],
    ["uptrend", "downtrend"],
    ["oversold", "overbought"],
    ["lower", "upper"],
    ["rising", "falling"],
    // Order flow: the other side is doing the work.
    ["buyers", "sellers"],
    ["Buyers", "Sellers"],
    ["buying", "selling"],
    ["bought", "sold"],
    ["offer", "bid"],
  ] as const) {
    out = swapWord(out, a, b, a === "long" || a === "Long" ? NOT_A_SIDE : "");
  }
  return out;
}

export function mirrorSpec(spec: StrategySpec): StrategySpec {
  const side = spec.side === "long" ? "short" : "long";
  const id = spec.id.endsWith(`-${spec.side}`)
    ? `${spec.id.slice(0, -spec.side.length)}${side}`
    : `${spec.id}-${side}`;

  return {
    ...spec,
    id,
    name: mirrorText(spec.name),
    description: mirrorText(spec.description),
    side,
    entry: mapComparisons(spec.entry, mirrorComparison),
    stop: mirrorStop(spec.stop),
    target: mirrorTarget(spec.target),
    windows: spec.windows.map((w) => ({ ...w })),
    management: { ...spec.management },
  };
}
