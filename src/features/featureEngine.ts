/**
 * Feature engine: turns a stream of bars for one instrument into a flat map of
 * numeric features at each bar close. Strategies, the classifier and the LLM
 * all read from this single snapshot.
 */

import {
  ctParts,
  RTH_CLOSE_MIN,
  RTH_OPEN_MIN,
  SESSION_OPEN_MIN,
  tradingDay,
} from "../core/time";
import {
  TIMEFRAME_MS,
  type Bar,
  type FeatureSnapshot,
  type Features,
  type Timeframe,
} from "../core/types";
import { Adx, Atr, Ema, RollingWindow, Rsi, Vwap } from "./indicators";

/** Every feature a strategy may reference, with a description the LLM is shown. */
export const FEATURE_DOCS: Record<string, string> = {
  open: "Bar open price",
  high: "Bar high price",
  low: "Bar low price",
  close: "Bar close price",
  volume: "Bar volume",
  ema9: "9-bar exponential moving average",
  ema20: "20-bar exponential moving average",
  ema50: "50-bar exponential moving average",
  ema60: "60-bar EMA (approximates the 20 EMA on a 3x higher timeframe)",
  ema200: "200-bar exponential moving average",
  ema240: "240-bar EMA (approximates the 20 EMA on a 12x higher timeframe)",
  ema20_slope: "Change in ema20 over 5 bars, in ATRs",
  atr: "14-bar average true range, in price units",
  atr_pctile: "Rank of current ATR within the last 100 bars (0..1)",
  rsi: "14-bar RSI (0..100)",
  adx: "14-bar ADX trend strength (0..100)",
  plus_di: "+DI directional indicator",
  minus_di: "-DI directional indicator",
  sma20: "20-bar simple moving average",
  bb_upper: "Upper Bollinger band (20, 2)",
  bb_lower: "Lower Bollinger band (20, 2)",
  bb_width_atr: "Bollinger band width in ATRs",
  zscore: "Close relative to sma20, in standard deviations",
  donchian_high: "Highest high of the prior 20 bars (excludes current bar)",
  donchian_low: "Lowest low of the prior 20 bars (excludes current bar)",
  rvol: "Bar volume relative to the 20-bar average volume",
  vwap: "Session VWAP, anchored at the 17:00 CT open",
  vwap_dist_atr: "Close minus session VWAP, in ATRs",
  vwap_upper: "Session VWAP plus 2 standard deviations",
  vwap_lower: "Session VWAP minus 2 standard deviations",
  rth_vwap: "VWAP anchored at the 08:30 CT regular-hours open",
  or_high: "Opening range high (first 30 min of regular hours)",
  or_low: "Opening range low (first 30 min of regular hours)",
  or_width_atr: "Opening range width in ATRs",
  or_complete: "1 once today's opening range has formed, else 0",
  prior_high: "Prior trading day high",
  prior_low: "Prior trading day low",
  prior_close: "Prior trading day close",
  day_high: "Current trading day high so far",
  day_low: "Current trading day low so far",
  on_high: "Overnight high (17:00 to 08:30 CT)",
  on_low: "Overnight low (17:00 to 08:30 CT)",
  range_atr: "Bar range (high minus low) in ATRs",
  body_pct: "Bar body as a fraction of its range (0..1)",
  upper_wick_pct: "Upper wick as a fraction of bar range (0..1)",
  lower_wick_pct: "Lower wick as a fraction of bar range (0..1)",
  bar_dir: "1 for an up bar, -1 for a down bar, 0 for a doji",
  streak: "Consecutive up closes (positive) or down closes (negative)",
  ret5_atr: "5-bar price change in ATRs",
  ret20_atr: "20-bar price change in ATRs",
  // Market profile and auction structure. Volume is spread over each bar's
  // range into price buckets an eighth of an ATR wide; the value area holds
  // 70% of the day's volume around the point of control.
  poc: "Prior trading day's point of control: the price that traded the most volume",
  vah: "Prior trading day's value area high (70% of volume around the point of control)",
  val: "Prior trading day's value area low",
  dev_poc: "Today's developing point of control so far",
  dev_vah: "Today's developing value area high so far",
  dev_val: "Today's developing value area low so far",
  poc_dist_atr: "Close minus the prior day's point of control, in ATRs",
  dev_poc_dist_atr: "Close minus today's developing point of control, in ATRs",
  value_pos: "Close against the prior day's value area: 1 above it, 0 inside, -1 below",
  open_vs_value: "Where the regular-hours open sat against prior value: 1 above, 0 inside, -1 below; 0 before the open",
  accept_above: "Consecutive closes above the prior day's value area high (acceptance above value)",
  accept_below: "Consecutive closes below the prior day's value area low (acceptance below value)",
  ib_high: "Initial balance high: the first 60 minutes of regular hours",
  ib_low: "Initial balance low",
  ib_width_atr: "Initial balance width in ATRs",
  ib_complete: "1 once today's initial balance has formed, else 0",
  ib_ext_up: "How far the day has extended above the initial balance, in initial-balance widths",
  ib_ext_down: "How far the day has extended below the initial balance, in initial-balance widths",
  period_index: "Which 30-minute regular-hours period the bar is in: 0 for A (08:30 CT), 1 for B (09:00) ... 12 for M (14:30); -1 outside regular hours",
  period_high: "High of the prior completed 30-minute period (the bar's close until one has completed today)",
  period_low: "Low of the prior completed 30-minute period",
  period_half_back: "Half-back of the prior completed 30-minute period: the middle of its range",
  day_half_back: "Half-back of the regular-hours day so far: the middle of its range (the bar's close before the open)",
  one_timeframing: "Consecutive completed 30-minute periods that held above the period before (positive) or below it (negative); 0 once a period trades through the other side",
  minute_of_day: "Minutes since midnight, Central Time",
  minutes_since_rth_open: "Minutes since 08:30 CT (negative before the open)",
  is_rth: "1 during regular trading hours (08:30 to 15:00 CT), else 0",
  day_of_week: "0 Sunday through 6 Saturday, Central Time",
  // Order flow, from the trade stream: volume bought at the offer against
  // volume sold at the bid. Recorded only from when the engine began
  // watching the stream, so it is absent (and any condition on it false)
  // for older history.
  delta_ratio: "This bar's (buy volume - sell volume) / total volume, -1 to 1 (order flow; absent before recording began)",
  delta_ratio_3: "The same over the last 3 bars (order flow; absent before recording began)",
  cvd_session: "Cumulative delta since the 17:00 CT open, in average bars of volume (order flow; absent before recording began)",
  cvd_rth: "Cumulative delta since the 08:30 CT open, in average bars of volume (order flow; absent before recording began)",
};

export const FEATURE_NAMES = Object.keys(FEATURE_DOCS);

/**
 * Features that come from the trade stream and so exist only for the days
 * it was recorded; a strategy that reads one can be judged on those days
 * alone. See src/market/flow.ts.
 */
export const FLOW_FEATURES = ["delta_ratio", "delta_ratio_3", "cvd_session", "cvd_rth"] as const;

export interface FeatureEngineOptions {
  /** Bars required before snapshots are emitted */
  warmupBars?: number;
  openingRangeMinutes?: number;
}

/** Most price buckets one bar's volume is spread over; a day's whole range is a few hundred */
const MAX_BUCKETS_PER_BAR = 4096;

/** A day's volume by price, from which the point of control and value area are read. */
export class VolumeProfile {
  private buckets = new Map<number, number>();
  private total = 0;
  private step = 0;

  reset(step: number): void {
    this.buckets.clear();
    this.total = 0;
    this.step = step > 0 ? step : 1e-9;
  }

  get volume(): number {
    return this.total;
  }

  /**
   * Spread a bar's volume evenly over the prices it covered. A bar spanning
   * more buckets than a day could reasonably have is bad data or a bucket
   * far too fine for it; its volume goes to a bounded number of buckets
   * across its range rather than to millions one at a time.
   */
  add(bar: Bar): void {
    if (this.step <= 0) this.step = 1e-9;
    if (!(bar.v > 0) || !Number.isFinite(bar.l) || !Number.isFinite(bar.h)) return;
    const lo = Math.floor(bar.l / this.step);
    const hi = Math.floor(bar.h / this.step);
    const n = hi - lo + 1;
    if (!(n >= 1)) return;
    const stride = Math.max(1, Math.ceil(n / MAX_BUCKETS_PER_BAR));
    const touched = Math.ceil(n / stride);
    const each = bar.v / touched;
    for (let k = lo; k <= hi; k += stride) this.buckets.set(k, (this.buckets.get(k) ?? 0) + each);
    this.total += bar.v;
  }

  /** Point of control and the 70% value area. Null until any volume has traded. */
  read(share = 0.7): { poc: number; vah: number; val: number } | null {
    if (this.total <= 0 || this.buckets.size === 0) return null;
    let pocKey = 0;
    let most = -1;
    for (const [k, v] of this.buckets) {
      if (v > most || (v === most && k < pocKey)) {
        most = v;
        pocKey = k;
      }
    }
    // Widen from the point of control, taking the heavier neighbor each
    // time, until the value area holds its share of the day's volume.
    let lo = pocKey;
    let hi = pocKey;
    let held = most;
    const need = this.total * share;
    while (held < need) {
      const below = this.buckets.get(lo - 1) ?? 0;
      const above = this.buckets.get(hi + 1) ?? 0;
      if (below === 0 && above === 0) break;
      if (above >= below) {
        hi++;
        held += above;
      } else {
        lo--;
        held += below;
      }
    }
    const price = (k: number) => (k + 0.5) * this.step;
    return { poc: price(pocKey), vah: (hi + 1) * this.step, val: lo * this.step };
  }
}

export class FeatureEngine {
  private readonly warmupBars: number;
  private readonly orMinutes: number;

  private ema9 = new Ema(9);
  private ema20 = new Ema(20);
  private ema50 = new Ema(50);
  private ema60 = new Ema(60);
  private ema200 = new Ema(200);
  private ema240 = new Ema(240);
  private atr = new Atr(14);
  private rsi = new Rsi(14);
  private adx = new Adx(14);

  private closes = new RollingWindow(21);
  private highs = new RollingWindow(20);
  private lows = new RollingWindow(20);
  private volumes = new RollingWindow(20);
  private atrHistory = new RollingWindow(100);
  private ema20History = new RollingWindow(6);

  private sessionVwap = new Vwap();
  /** Delta and volume of recent bars; NaN where a bar had no order flow */
  private flowDelta = new RollingWindow(3);
  private flowVolume = new RollingWindow(3);
  private cvdSession = 0;
  private cvdRth = 0;
  /** Whether every bar since the session's (and regular hours') open carried flow */
  private sessionFlowWhole = false;
  private rthFlowWhole = false;
  private rthVwap = new Vwap();

  private count = 0;
  private prevFeatures: Features | null = null;
  private prevClose: number | null = null;
  private streak = 0;

  private currentDay = "";
  private dayHigh = NaN;
  private dayLow = NaN;
  private dayClose = NaN;
  private priorHigh = NaN;
  private priorLow = NaN;
  private priorClose = NaN;
  private onHigh = NaN;
  private onLow = NaN;
  private orHigh = NaN;
  private orLow = NaN;
  private rthStarted = false;

  private readonly ibMinutes = 60;
  private ibHigh = NaN;
  private ibLow = NaN;
  private profile = new VolumeProfile();
  private prior: { poc: number; vah: number; val: number } | null = null;
  private rthOpen = NaN;
  private rthHigh = NaN;
  private rthLow = NaN;
  private readonly periodMinutes = 30;
  private periodIndex = -1;
  private curPeriodHigh = NaN;
  private curPeriodLow = NaN;
  private periodHigh = NaN;
  private periodLow = NaN;
  private oneTimeframing = 0;
  private acceptAbove = 0;
  private acceptBelow = 0;
  private lastAtr = 0;

  constructor(
    readonly symbol: string,
    readonly tf: Timeframe,
    opts: FeatureEngineOptions = {}
  ) {
    this.warmupBars = opts.warmupBars ?? 100;
    this.orMinutes = opts.openingRangeMinutes ?? 30;
  }

  get barsSeen(): number {
    return this.count;
  }

  /**
   * Thirty-minute periods of regular hours, A through M, as a market profile
   * draws them. A bar in a new period completes the one before it: that
   * period becomes the prior period, and the one-timeframing count moves
   * on whether it held above the period before it (up) or below it (down).
   * An inside period keeps the count; a period that traded through the
   * other side ends it.
   */
  private trackPeriod(bar: Bar, index: number): void {
    if (index !== this.periodIndex) {
      if (this.periodIndex >= 0 && Number.isFinite(this.curPeriodHigh)) {
        const h = this.curPeriodHigh;
        const l = this.curPeriodLow;
        if (Number.isFinite(this.periodHigh)) {
          const heldUp = l >= this.periodLow;
          const heldDown = h <= this.periodHigh;
          if (this.oneTimeframing > 0) this.oneTimeframing = heldUp ? this.oneTimeframing + 1 : heldDown ? -1 : 0;
          else if (this.oneTimeframing < 0) this.oneTimeframing = heldDown ? this.oneTimeframing - 1 : heldUp ? 1 : 0;
          else this.oneTimeframing = heldUp && !heldDown ? 1 : heldDown && !heldUp ? -1 : 0;
        }
        this.periodHigh = h;
        this.periodLow = l;
      }
      this.periodIndex = index;
      this.curPeriodHigh = NaN;
      this.curPeriodLow = NaN;
    }
    if (index < 0) return;
    this.curPeriodHigh = Number.isNaN(this.curPeriodHigh) ? bar.h : Math.max(this.curPeriodHigh, bar.h);
    this.curPeriodLow = Number.isNaN(this.curPeriodLow) ? bar.l : Math.min(this.curPeriodLow, bar.l);
  }

  /** Feed the next closed bar. Returns null until warmup completes. */
  update(bar: Bar): FeatureSnapshot | null {
    const p = ctParts(bar.t);
    const day = tradingDay(bar.t);
    const m = p.minuteOfDay;

    if (day !== this.currentDay) {
      if (this.currentDay !== "" && Number.isFinite(this.dayHigh)) {
        this.priorHigh = this.dayHigh;
        this.priorLow = this.dayLow;
        this.priorClose = this.dayClose;
        this.prior = this.profile.read() ?? this.prior;
      }
      this.currentDay = day;
      this.dayHigh = bar.h;
      this.dayLow = bar.l;
      this.onHigh = NaN;
      this.onLow = NaN;
      this.orHigh = NaN;
      this.orLow = NaN;
      this.ibHigh = NaN;
      this.ibLow = NaN;
      this.rthOpen = NaN;
      this.rthHigh = NaN;
      this.rthLow = NaN;
      this.periodIndex = -1;
      this.curPeriodHigh = NaN;
      this.curPeriodLow = NaN;
      this.periodHigh = NaN;
      this.periodLow = NaN;
      this.oneTimeframing = 0;
      this.acceptAbove = 0;
      this.acceptBelow = 0;
      this.rthStarted = false;
      this.cvdSession = 0;
      this.sessionFlowWhole = true;
      this.sessionVwap.reset();
      // Buckets an eighth of an ATR wide, fixed for the day so its profile
      // stays comparable from bar to bar.
      this.profile.reset(this.lastAtr > 0 ? this.lastAtr / 8 : Math.abs(bar.c) * 0.0005);
    }
    this.profile.add(bar);

    this.dayHigh = Math.max(this.dayHigh, bar.h);
    this.dayLow = Math.min(this.dayLow, bar.l);
    this.dayClose = bar.c;

    const inRth = m >= RTH_OPEN_MIN && m < RTH_CLOSE_MIN;
    const isOvernight = m >= SESSION_OPEN_MIN || m < RTH_OPEN_MIN;

    if (isOvernight) {
      this.onHigh = Number.isNaN(this.onHigh)
        ? bar.h
        : Math.max(this.onHigh, bar.h);
      this.onLow = Number.isNaN(this.onLow)
        ? bar.l
        : Math.min(this.onLow, bar.l);
    }

    if (inRth && !this.rthStarted) {
      this.rthStarted = true;
      this.rthVwap.reset();
      this.rthOpen = bar.o;
      this.cvdRth = 0;
      this.rthFlowWhole = true;
    }

    if (inRth) {
      this.rthHigh = Number.isNaN(this.rthHigh) ? bar.h : Math.max(this.rthHigh, bar.h);
      this.rthLow = Number.isNaN(this.rthLow) ? bar.l : Math.min(this.rthLow, bar.l);
    }
    this.trackPeriod(bar, inRth ? Math.floor((m - RTH_OPEN_MIN) / this.periodMinutes) : -1);

    const hasFlow = bar.bv !== undefined && bar.sv !== undefined;
    const delta = hasFlow ? (bar.bv as number) - (bar.sv as number) : NaN;
    this.flowDelta.push(delta);
    this.flowVolume.push(hasFlow ? (bar.bv as number) + (bar.sv as number) : NaN);
    if (hasFlow) {
      this.cvdSession += delta;
      if (inRth) this.cvdRth += delta;
    } else {
      this.sessionFlowWhole = false;
      if (inRth) this.rthFlowWhole = false;
    }
    const inInitialBalance = inRth && m < RTH_OPEN_MIN + this.ibMinutes && this.rthStarted;
    if (inInitialBalance) {
      this.ibHigh = Number.isNaN(this.ibHigh) ? bar.h : Math.max(this.ibHigh, bar.h);
      this.ibLow = Number.isNaN(this.ibLow) ? bar.l : Math.min(this.ibLow, bar.l);
    }

    const inOpeningRange =
      inRth && m < RTH_OPEN_MIN + this.orMinutes && this.rthStarted;
    if (inOpeningRange) {
      this.orHigh = Number.isNaN(this.orHigh)
        ? bar.h
        : Math.max(this.orHigh, bar.h);
      this.orLow = Number.isNaN(this.orLow)
        ? bar.l
        : Math.min(this.orLow, bar.l);
    }
    // The range is complete once a bar has closed at or past its end.
    const barCloseMin = m + TIMEFRAME_MS[this.tf] / 60_000;
    const orComplete =
      this.rthStarted &&
      Number.isFinite(this.orHigh) &&
      barCloseMin >= RTH_OPEN_MIN + this.orMinutes &&
      m < RTH_CLOSE_MIN
        ? 1
        : 0;

    // Donchian must exclude the current bar, so read before pushing.
    const donchianHigh = this.highs.length > 0 ? this.highs.max() : bar.h;
    const donchianLow = this.lows.length > 0 ? this.lows.min() : bar.l;
    const avgVolume = this.volumes.length > 0 ? this.volumes.mean() : bar.v;

    const ema9 = this.ema9.update(bar.c);
    const ema20 = this.ema20.update(bar.c);
    const ema50 = this.ema50.update(bar.c);
    const ema60 = this.ema60.update(bar.c);
    const ema200 = this.ema200.update(bar.c);
    const ema240 = this.ema240.update(bar.c);
    const atr = this.atr.update(bar.h, bar.l, bar.c);
    this.lastAtr = atr;
    const rsi = this.rsi.update(bar.c);
    const adx = this.adx.update(bar.h, bar.l, bar.c);

    this.sessionVwap.update(bar.h, bar.l, bar.c, bar.v);
    if (this.rthStarted) this.rthVwap.update(bar.h, bar.l, bar.c, bar.v);

    const close5 = this.closes.ago(4);
    const close20 = this.closes.ago(19);

    this.closes.push(bar.c);
    this.highs.push(bar.h);
    this.lows.push(bar.l);
    this.volumes.push(bar.v);
    this.atrHistory.push(atr);
    this.ema20History.push(ema20);

    if (this.prevClose !== null) {
      if (bar.c > this.prevClose) this.streak = this.streak > 0 ? this.streak + 1 : 1;
      else if (bar.c < this.prevClose)
        this.streak = this.streak < 0 ? this.streak - 1 : -1;
      else this.streak = 0;
    }
    this.prevClose = bar.c;

    // sma/stdev use the most recent 20 closes, including this bar
    const last20 = this.closes.values().slice(-20);
    const sma20 = last20.reduce((a, b) => a + b, 0) / last20.length;
    const sd20 = Math.sqrt(
      last20.reduce((a, b) => a + (b - sma20) * (b - sma20), 0) / last20.length
    );

    const safeAtr = atr > 0 ? atr : 1e-9;
    const range = bar.h - bar.l;
    const safeRange = range > 0 ? range : 1e-9;
    const vwap = this.sessionVwap.value;
    const vwapSd = this.sessionVwap.stdev;
    const ema20Ago = this.ema20History.ago(5);

    // Levels that do not exist yet fall back to the close so comparisons against
    // them are false rather than NaN-poisoned.
    const orElse = (x: number, fallback: number) =>
      Number.isFinite(x) ? x : fallback;

    // Auction structure: where price sits against yesterday's value, and
    // whether it is being accepted outside it.
    const prior = this.prior;
    const valuePos = prior ? (bar.c > prior.vah ? 1 : bar.c < prior.val ? -1 : 0) : 0;
    this.acceptAbove = valuePos > 0 ? this.acceptAbove + 1 : 0;
    this.acceptBelow = valuePos < 0 ? this.acceptBelow + 1 : 0;
    const developing = this.profile.read();
    const ibComplete =
      this.rthStarted && Number.isFinite(this.ibHigh) && barCloseMin >= RTH_OPEN_MIN + this.ibMinutes && m < RTH_CLOSE_MIN;
    const ibWidth = Number.isFinite(this.ibHigh) ? this.ibHigh - this.ibLow : 0;
    const openVsValue =
      prior && Number.isFinite(this.rthOpen)
        ? this.rthOpen > prior.vah ? 1 : this.rthOpen < prior.val ? -1 : 0
        : 0;

    const f: Features = {
      open: bar.o,
      high: bar.h,
      low: bar.l,
      close: bar.c,
      volume: bar.v,
      ema9,
      ema20,
      ema50,
      ema60,
      ema200,
      ema240,
      ema20_slope: ema20Ago === undefined ? 0 : (ema20 - ema20Ago) / safeAtr,
      atr,
      atr_pctile: this.atrHistory.percentileRank(atr),
      rsi,
      adx: adx.adx,
      plus_di: adx.plusDi,
      minus_di: adx.minusDi,
      sma20,
      bb_upper: sma20 + 2 * sd20,
      bb_lower: sma20 - 2 * sd20,
      bb_width_atr: (4 * sd20) / safeAtr,
      zscore: sd20 > 0 ? (bar.c - sma20) / sd20 : 0,
      donchian_high: donchianHigh,
      donchian_low: donchianLow,
      rvol: avgVolume > 0 ? bar.v / avgVolume : 1,
      vwap,
      vwap_dist_atr: (bar.c - vwap) / safeAtr,
      vwap_upper: vwap + 2 * vwapSd,
      vwap_lower: vwap - 2 * vwapSd,
      rth_vwap: this.rthStarted ? this.rthVwap.value : vwap,
      or_high: orElse(this.orHigh, bar.c),
      or_low: orElse(this.orLow, bar.c),
      or_width_atr: Number.isFinite(this.orHigh)
        ? (this.orHigh - this.orLow) / safeAtr
        : 0,
      or_complete: orComplete,
      prior_high: orElse(this.priorHigh, bar.c),
      prior_low: orElse(this.priorLow, bar.c),
      prior_close: orElse(this.priorClose, bar.c),
      day_high: this.dayHigh,
      day_low: this.dayLow,
      on_high: orElse(this.onHigh, bar.c),
      on_low: orElse(this.onLow, bar.c),
      range_atr: range / safeAtr,
      body_pct: Math.abs(bar.c - bar.o) / safeRange,
      upper_wick_pct: (bar.h - Math.max(bar.o, bar.c)) / safeRange,
      lower_wick_pct: (Math.min(bar.o, bar.c) - bar.l) / safeRange,
      bar_dir: bar.c > bar.o ? 1 : bar.c < bar.o ? -1 : 0,
      streak: this.streak,
      ret5_atr: close5 === undefined ? 0 : (bar.c - close5) / safeAtr,
      ret20_atr: close20 === undefined ? 0 : (bar.c - close20) / safeAtr,
      poc: prior ? prior.poc : bar.c,
      vah: prior ? prior.vah : bar.c,
      val: prior ? prior.val : bar.c,
      dev_poc: developing ? developing.poc : bar.c,
      dev_vah: developing ? developing.vah : bar.c,
      dev_val: developing ? developing.val : bar.c,
      poc_dist_atr: prior ? (bar.c - prior.poc) / safeAtr : 0,
      dev_poc_dist_atr: developing ? (bar.c - developing.poc) / safeAtr : 0,
      value_pos: valuePos,
      open_vs_value: openVsValue,
      accept_above: this.acceptAbove,
      accept_below: this.acceptBelow,
      ib_high: orElse(this.ibHigh, bar.c),
      ib_low: orElse(this.ibLow, bar.c),
      ib_width_atr: ibWidth / safeAtr,
      ib_complete: ibComplete ? 1 : 0,
      ib_ext_up: ibComplete && ibWidth > 0 ? Math.max(this.dayHigh - this.ibHigh, 0) / ibWidth : 0,
      ib_ext_down: ibComplete && ibWidth > 0 ? Math.max(this.ibLow - this.dayLow, 0) / ibWidth : 0,
      period_index: this.periodIndex,
      period_high: orElse(this.periodHigh, bar.c),
      period_low: orElse(this.periodLow, bar.c),
      period_half_back: Number.isFinite(this.periodHigh) ? (this.periodHigh + this.periodLow) / 2 : bar.c,
      day_half_back: Number.isFinite(this.rthHigh) ? (this.rthHigh + this.rthLow) / 2 : bar.c,
      one_timeframing: this.oneTimeframing,
      minute_of_day: m,
      minutes_since_rth_open: m - RTH_OPEN_MIN,
      is_rth: inRth ? 1 : 0,
      day_of_week: p.weekday,
    };

    if (hasFlow) {
      const total = (bar.bv as number) + (bar.sv as number);
      f.delta_ratio = total > 0 ? delta / total : 0;
      const deltas = this.flowDelta.values();
      if (this.flowDelta.full && deltas.every(Number.isFinite)) {
        const vol = this.flowVolume.values().reduce((a, b) => a + b, 0);
        f.delta_ratio_3 = vol > 0 ? deltas.reduce((a, b) => a + b, 0) / vol : 0;
      }
      if (avgVolume > 0 && this.sessionFlowWhole) f.cvd_session = this.cvdSession / avgVolume;
      if (avgVolume > 0 && inRth && this.rthStarted && this.rthFlowWhole) f.cvd_rth = this.cvdRth / avgVolume;
    }

    this.count++;
    const prev = this.prevFeatures;
    this.prevFeatures = f;

    if (this.count < this.warmupBars) return null;

    return {
      symbol: this.symbol,
      tf: this.tf,
      t: bar.t,
      closeT: bar.t + TIMEFRAME_MS[this.tf],
      f,
      prev,
    };
  }
}
