/**
 * Deterministic market regime from features. This is the label used as
 * learning context everywhere, because it is available identically in live
 * trading and in backtests. The classifier's own regime read is recorded
 * alongside it for comparison.
 */

import type { Features, Regime } from "../core/types";

export function classifyRegime(f: Features): Regime {
  const adx = f.adx ?? 0;
  const atrPctile = f.atr_pctile ?? 0.5;
  const close = f.close ?? 0;
  const ema20 = f.ema20 ?? close;
  const ema50 = f.ema50 ?? close;

  if (adx >= 25) {
    if (ema20 > ema50 && close > ema20) return "trending_up";
    if (ema20 < ema50 && close < ema20) return "trending_down";
  }
  if (adx < 20 && atrPctile >= 0.85) return "volatile";
  if (adx < 20 && atrPctile <= 0.2) return "quiet";
  return "ranging";
}

/** Short human-readable read of a feature snapshot, for prompts and the dashboard. */
export function describeContext(f: Features): Record<string, string | number> {
  const r = (x: number | undefined, d = 2) =>
    x === undefined || !Number.isFinite(x) ? 0 : Number(x.toFixed(d));
  const close = f.close ?? 0;

  const trend = (fast?: number, slow?: number) =>
    fast === undefined || slow === undefined
      ? "unknown"
      : fast > slow
        ? "up"
        : fast < slow
          ? "down"
          : "flat";

  return {
    regime: classifyRegime(f),
    trend_short: trend(f.ema9, f.ema20),
    trend_medium: trend(f.ema20, f.ema50),
    trend_higher_timeframe: trend(f.ema60, f.ema240),
    price_vs_vwap_atr: r(f.vwap_dist_atr),
    price_vs_ema20_atr: r((close - (f.ema20 ?? close)) / (f.atr || 1)),
    trend_strength_adx: r(f.adx, 1),
    momentum_rsi: r(f.rsi, 1),
    volatility_percentile: r(f.atr_pctile),
    relative_volume: r(f.rvol),
    stretch_zscore: r(f.zscore),
    move_last_5_bars_atr: r(f.ret5_atr),
    move_last_20_bars_atr: r(f.ret20_atr),
    ema20_slope_atr: r(f.ema20_slope),
    consecutive_closes: r(f.streak, 0),
    dist_to_day_high_atr: r(((f.day_high ?? close) - close) / (f.atr || 1)),
    dist_to_day_low_atr: r((close - (f.day_low ?? close)) / (f.atr || 1)),
    dist_to_prior_high_atr: r(((f.prior_high ?? close) - close) / (f.atr || 1)),
    dist_to_prior_low_atr: r((close - (f.prior_low ?? close)) / (f.atr || 1)),
    regular_hours: f.is_rth === 1 ? "yes" : "no",
  };
}
