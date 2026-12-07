/**
 * Seed strategies. These are well-known intraday futures setups expressed in
 * the DSL. They are starting hypotheses, not proven edges: every one starts in
 * "shadow" status and must earn promotion through backtest and forward
 * results like anything the lab discovers.
 */

import type { StrategySpec } from "./dsl";
import { mirrorSpec } from "./mirror";

const RTH_MORNING = [{ start: "09:00", end: "11:30" }];
const RTH_ALL = [{ start: "08:45", end: "14:30" }];
const EXTENDED = [
  { start: "02:00", end: "14:30" },
  { start: "18:00", end: "23:00" },
];

const LONG_SEEDS: StrategySpec[] = [
  // ---- Auction and market profile ------------------------------------
  {
    id: "value-reclaim-long",
    name: "Value area reclaim long",
    description:
      "The day opened below yesterday's value area and price has climbed back into it, closing above the value area low on volume. The auction is rotating back to the point of control, which is the target.",
    side: "long",
    entry: {
      all: [
        { left: "is_rth", op: ">=", right: 1 },
        { left: "open_vs_value", op: "<=", right: -1 },
        { left: "close", op: "crosses_above", right: "val" },
        { left: "rvol", op: ">=", right: 1 },
        { left: "bar_dir", op: ">=", right: 1 },
      ],
    },
    stop: { type: "atr", mult: 1.25 },
    target: { type: "level", feature: "poc" },
    windows: RTH_ALL,
    cooldownBars: 12,
    management: { breakevenAtR: 1, timeStopBars: 36 },
    minTargetR: 1.2,
  },
  {
    id: "poc-rotation-long",
    name: "Point of control rotation long",
    description:
      "Inside yesterday's value area, in a balanced market, price dips to the point of control and closes back above it. The auction is rotating within value; the target is the value area high.",
    side: "long",
    entry: {
      all: [
        { left: "is_rth", op: ">=", right: 1 },
        { left: "value_pos", op: ">=", right: 0 },
        { left: "low", op: "<=", right: "poc" },
        { left: "close", op: ">", right: "poc" },
        { left: "bar_dir", op: ">=", right: 1 },
        { left: "adx", op: "<", right: 25 },
      ],
    },
    stop: { type: "atr", mult: 1.25 },
    target: { type: "level", feature: "vah" },
    windows: RTH_ALL,
    cooldownBars: 10,
    management: { timeStopBars: 36 },
    minTargetR: 1.2,
  },
  {
    id: "acceptance-above-value-long",
    name: "Acceptance above value long",
    description:
      "Price has been accepted above yesterday's value area for several bars, with today's point of control below price and the trend rising: a trend day out of balance, traded in its direction.",
    side: "long",
    entry: {
      all: [
        { left: "is_rth", op: ">=", right: 1 },
        { left: "accept_above", op: ">=", right: 3 },
        { left: "close", op: ">", right: "dev_poc" },
        { left: "ema20_slope", op: ">", right: 0.1 },
        { left: "low", op: "<=", right: "ema20" },
        { left: "close", op: ">", right: "ema20" },
      ],
    },
    stop: { type: "atr", mult: 1.5 },
    target: { type: "r", mult: 2 },
    windows: RTH_ALL,
    cooldownBars: 8,
    management: { breakevenAtR: 1, trailAtrMult: 2.5, trailAfterR: 1.5, timeStopBars: 48 },
  },
  {
    id: "ib-extension-long",
    name: "Initial balance extension long",
    description:
      "After the first hour of regular hours, price closes above the initial balance high on volume with the session VWAP below. The day is extending out of its initial balance.",
    side: "long",
    entry: {
      all: [
        { left: "ib_complete", op: ">=", right: 1 },
        { left: "close", op: "crosses_above", right: "ib_high" },
        { left: "rvol", op: ">=", right: 1.2 },
        { left: "close", op: ">", right: "vwap" },
        { left: "ib_width_atr", op: "<=", right: 8 },
      ],
    },
    stop: { type: "atr", mult: 1.5 },
    target: { type: "r", mult: 2 },
    windows: [{ start: "09:30", end: "13:00" }],
    cooldownBars: 12,
    management: { breakevenAtR: 1, timeStopBars: 36 },
  },
  {
    id: "half-back-continuation-long",
    name: "Half-back continuation long",
    description:
      "A trend day up, once it has shown itself: the day has extended above its initial balance and the last two 30-minute periods each held above the one before. Price pulls back to the half-back of the prior period, where traders waiting for a continuation entry step in, and closes back above it. The stop is below the prior period's low.",
    side: "long",
    entry: {
      all: [
        { left: "ib_complete", op: ">=", right: 1 },
        { left: "ib_ext_up", op: ">=", right: 0.25 },
        { left: "one_timeframing", op: ">=", right: 2 },
        { left: "close", op: ">", right: "day_half_back" },
        { left: "low", op: "<=", right: "period_half_back" },
        { left: "close", op: ">", right: "period_half_back" },
      ],
    },
    stop: { type: "level", feature: "period_low", bufferAtr: 0.1 },
    target: { type: "r", mult: 3 },
    windows: [{ start: "09:30", end: "14:00" }],
    cooldownBars: 6,
    management: { breakevenAtR: 1.5, trailAtrMult: 2, trailAfterR: 2, timeStopBars: 66 },
  },
  {
    id: "failed-auction-low-long",
    name: "Failed auction below the prior low",
    description:
      "Price probes below yesterday's low and is rejected, closing back above it with a long lower wick: buyers refused the lower prices. The target is yesterday's point of control.",
    side: "long",
    entry: {
      all: [
        { left: "is_rth", op: ">=", right: 1 },
        { left: "low", op: "<", right: "prior_low" },
        { left: "close", op: ">", right: "prior_low" },
        { left: "lower_wick_pct", op: ">=", right: 0.4 },
        { left: "bar_dir", op: ">=", right: 1 },
      ],
    },
    stop: { type: "atr", mult: 1.25 },
    target: { type: "level", feature: "poc" },
    windows: RTH_ALL,
    cooldownBars: 12,
    management: { breakevenAtR: 1, timeStopBars: 36 },
    minTargetR: 1.2,
  },

  // ---- Order flow ------------------------------------------------------
  // These read the trade stream, recorded only from when the engine began
  // watching it, so they cannot fire on older history: they are judged on
  // forward results first, and their backtests fill in as flow accumulates.
  {
    id: "flow-orb-long",
    name: "Opening range breakout with buyers behind it",
    description:
      "Price breaks above the opening range while the last few bars were bought at the offer and regular hours have been net buying. A breakout the order flow confirms, rather than one that drifts up on thin selling.",
    side: "long",
    entry: {
      all: [
        { left: "or_complete", op: ">=", right: 1 },
        { left: "close", op: "crosses_above", right: "or_high" },
        { left: "delta_ratio_3", op: ">=", right: 0.15 },
        { left: "cvd_rth", op: ">", right: 0 },
      ],
    },
    stop: { type: "atr", mult: 1.5 },
    target: { type: "r", mult: 2 },
    windows: RTH_MORNING,
    cooldownBars: 12,
    management: { breakevenAtR: 1, timeStopBars: 36 },
  },
  {
    id: "flow-absorption-val-long",
    name: "Buyers absorbing below value",
    description:
      "During regular hours price probes below yesterday's value area low and closes back inside it on a bar bought at the offer: the selling below value was absorbed. The auction should rotate back toward the point of control.",
    side: "long",
    entry: {
      all: [
        { left: "is_rth", op: ">=", right: 1 },
        { left: "low", op: "<", right: "val" },
        { left: "close", op: "crosses_above", right: "val" },
        { left: "delta_ratio", op: ">=", right: 0.2 },
      ],
    },
    stop: { type: "atr", mult: 1.25 },
    target: { type: "level", feature: "poc" },
    windows: RTH_ALL,
    cooldownBars: 12,
    management: { timeStopBars: 36 },
    minTargetR: 1.2,
  },

  // ---- Momentum, trend and range -------------------------------------
  {
    id: "orb-long",
    name: "Opening range breakout long",
    description:
      "Close breaks above the first 30 minutes' high on expanding volume, with the higher timeframe trend up.",
    side: "long",
    entry: {
      all: [
        { left: "or_complete", op: ">=", right: 1 },
        { left: "close", op: "crosses_above", right: "or_high" },
        { left: "rvol", op: ">=", right: 1.2 },
        { left: "close", op: ">", right: "vwap" },
        { left: "or_width_atr", op: "<=", right: 6 },
      ],
    },
    stop: { type: "atr", mult: 1.5 },
    target: { type: "r", mult: 2 },
    windows: RTH_MORNING,
    cooldownBars: 12,
    management: { breakevenAtR: 1, timeStopBars: 36 },
  },
  {
    id: "trend-pullback-long",
    name: "Trend pullback long",
    description:
      "In an established uptrend, price pulls back to the 20 EMA and closes back above it with an up bar.",
    side: "long",
    entry: {
      all: [
        { left: "ema20", op: ">", right: "ema50" },
        { left: "ema60", op: ">", right: "ema240" },
        { left: "adx", op: ">=", right: 20 },
        { left: "low", op: "<=", right: "ema20" },
        { left: "close", op: ">", right: "ema20" },
        { left: "bar_dir", op: ">=", right: 1 },
        { left: "rsi", op: "<=", right: 65 },
      ],
    },
    stop: { type: "atr", mult: 1.5 },
    target: { type: "r", mult: 2 },
    windows: EXTENDED,
    cooldownBars: 8,
    management: { breakevenAtR: 1, trailAtrMult: 2.5, trailAfterR: 1.5, timeStopBars: 48 },
  },
  {
    id: "vwap-reversion-long",
    name: "VWAP band reversion long",
    description:
      "Price stretches below the lower VWAP band in a non-trending market and prints an up bar; target is a return to VWAP.",
    side: "long",
    entry: {
      all: [
        { left: "low", op: "<=", right: "vwap_lower" },
        { left: "adx", op: "<", right: 25 },
        { left: "rsi", op: "<=", right: 40 },
        { left: "bar_dir", op: ">=", right: 1 },
      ],
    },
    stop: { type: "atr", mult: 1.25 },
    target: { type: "level", feature: "vwap" },
    windows: RTH_ALL,
    cooldownBars: 10,
    management: { timeStopBars: 30 },
    minTargetR: 1.2,
  },
  {
    id: "donchian-breakout-long",
    name: "20-bar breakout long",
    description:
      "Close breaks the prior 20-bar high with strong volume while trend strength and volatility are rising.",
    side: "long",
    entry: {
      all: [
        { left: "close", op: "crosses_above", right: "donchian_high" },
        { left: "rvol", op: ">=", right: 1.5 },
        { left: "adx", op: ">=", right: 18 },
        { left: "atr_pctile", op: ">=", right: 0.35 },
        { left: "ema20_slope", op: ">", right: 0 },
      ],
    },
    stop: { type: "atr", mult: 1.75 },
    target: { type: "r", mult: 2.5 },
    windows: EXTENDED,
    cooldownBars: 12,
    management: { breakevenAtR: 1, trailAtrMult: 3, trailAfterR: 1.5, timeStopBars: 60 },
  },
  {
    id: "prior-day-break-long",
    name: "Prior day high break long",
    description:
      "During regular hours, price closes above the prior day's high with volume and holds above VWAP.",
    side: "long",
    entry: {
      all: [
        { left: "is_rth", op: ">=", right: 1 },
        { left: "close", op: "crosses_above", right: "prior_high" },
        { left: "rvol", op: ">=", right: 1.2 },
        { left: "close", op: ">", right: "rth_vwap" },
      ],
    },
    stop: { type: "atr", mult: 1.5 },
    target: { type: "r", mult: 2 },
    windows: RTH_ALL,
    cooldownBars: 24,
    management: { breakevenAtR: 1, timeStopBars: 48 },
  },
  {
    id: "range-fade-long",
    name: "Bollinger range fade long",
    description:
      "In a quiet, non-trending market, price closes two standard deviations below its mean; target is the mean.",
    side: "long",
    entry: {
      all: [
        { left: "zscore", op: "<=", right: -2 },
        { left: "adx", op: "<", right: 18 },
        { left: "atr_pctile", op: "<=", right: 0.7 },
        { left: "rvol", op: "<=", right: 2 },
      ],
    },
    stop: { type: "atr", mult: 1.5 },
    target: { type: "level", feature: "sma20" },
    windows: RTH_ALL,
    cooldownBars: 10,
    management: { timeStopBars: 24 },
    minTargetR: 1,
  },
  {
    id: "overnight-break-long",
    name: "Overnight high break long",
    description:
      "Shortly after the regular-hours open, price closes above the overnight session high on volume.",
    side: "long",
    entry: {
      all: [
        { left: "is_rth", op: ">=", right: 1 },
        { left: "close", op: "crosses_above", right: "on_high" },
        { left: "rvol", op: ">=", right: 1.3 },
        { left: "ema20_slope", op: ">", right: 0 },
      ],
    },
    stop: { type: "atr", mult: 1.5 },
    target: { type: "r", mult: 2 },
    windows: [{ start: "08:35", end: "10:30" }],
    cooldownBars: 24,
    management: { breakevenAtR: 1, timeStopBars: 36 },
  },
  {
    id: "momentum-continuation-long",
    name: "Momentum continuation long",
    description:
      "A strong multi-bar thrust above VWAP pauses with a small bar, then continuation is expected.",
    side: "long",
    entry: {
      all: [
        { left: "ret20_atr", op: ">=", right: 2.5 },
        { left: "close", op: ">", right: "vwap" },
        { left: "close", op: ">", right: "ema9" },
        { left: "range_atr", op: "<=", right: 0.8 },
        { left: "adx", op: ">=", right: 25 },
        { left: "rsi", op: "<=", right: 75 },
      ],
    },
    stop: { type: "atr", mult: 1.5 },
    target: { type: "r", mult: 2 },
    windows: RTH_ALL,
    cooldownBars: 12,
    management: { breakevenAtR: 1, trailAtrMult: 2.5, trailAfterR: 1, timeStopBars: 36 },
  },
];

export function seedStrategies(): StrategySpec[] {
  return LONG_SEEDS.flatMap((s) => [s, mirrorSpec(s)]);
}
