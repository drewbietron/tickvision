/**
 * Event-driven backtester.
 *
 * Runs a strategy spec over historical bars using the same feature engine,
 * the same candidate builder and the same exit simulation as the live system.
 * Signals are taken at a bar's close and filled at the next bar's open.
 */

import { roundToTick } from "../core/instruments";
import { sessionAt, type SessionRules, sessionFor } from "../core/time";
import {
  TIMEFRAME_MS,
  type Bar,
  type Candidate,
  type ExitReason,
  type FeatureSnapshot,
  type InstrumentSpec,
  type Regime,
  type Side,
  type Timeframe,
} from "../core/types";
import { FeatureEngine } from "../features/featureEngine";
import { buildCandidate, type StrategySpec } from "../strategies/dsl";
import { computeMetrics, type Metrics } from "./metrics";
import {
  marketExitPrice,
  openSimPosition,
  settle,
  stepPosition,
  type FillModel,
  type SimPosition,
} from "./simPosition";

export interface BacktestOptions {
  slippageTicks: number;
  limitNeedsTradeThrough: boolean;
  session: SessionRules;
  noEntryMinutesBeforeClose: number;
  flattenMinutesBeforeClose: number;
  /** Per-strategy cap on entries per trading day */
  maxTradesPerDay: number;
}

export const DEFAULT_BACKTEST_OPTIONS: BacktestOptions = {
  slippageTicks: 1,
  limitNeedsTradeThrough: true,
  session: { hardCloseMin: 15 * 60 + 10, holidays: new Set() },
  noEntryMinutesBeforeClose: 25,
  flattenMinutesBeforeClose: 10,
  maxTradesPerDay: 4,
};

export interface BacktestTrade {
  symbol: string;
  strategyId: string;
  side: Side;
  entryT: number;
  exitT: number;
  entry: number;
  exit: number;
  initialStop: number;
  target: number;
  riskTicks: number;
  /** Net result in R, after fees and slippage */
  r: number;
  /** Net dollars for one contract */
  pnl: number;
  reason: ExitReason;
  barsHeld: number;
  mfeR: number;
  maeR: number;
  regime: Regime;
  session: string;
  tradingDay: string;
}

export interface BacktestResult {
  strategyId: string;
  symbol: string;
  tf: Timeframe;
  from: number;
  to: number;
  bars: number;
  signals: number;
  trades: BacktestTrade[];
  metrics: Metrics;
}

/** Features for every bar, computed once and reused across many strategy runs. */
export function computeSnapshots(
  bars: Bar[],
  symbol: string,
  tf: Timeframe
): (FeatureSnapshot | null)[] {
  const engine = new FeatureEngine(symbol, tf);
  return bars.map((bar) => engine.update(bar));
}

/**
 * The same, pausing every `chunk` bars so a long history does not hold up
 * whatever else is running. The features are computed in one pass either
 * way, so the result is identical.
 */
export async function computeSnapshotsYielding(
  bars: Bar[],
  symbol: string,
  tf: Timeframe,
  pause: () => Promise<void>,
  chunk = 2000
): Promise<(FeatureSnapshot | null)[]> {
  const engine = new FeatureEngine(symbol, tf);
  const out: (FeatureSnapshot | null)[] = [];
  for (let i = 0; i < bars.length; i++) {
    out.push(engine.update(bars[i] as Bar));
    if (i % chunk === chunk - 1) await pause();
  }
  return out;
}

/**
 * What the session rules say about each bar, worked out once and shared by
 * every strategy tested on the same bars. Most of a backtest's time went on
 * asking the calendar the same questions for every strategy.
 */
export interface BarCalendar {
  /** The trading day each bar belongs to */
  day: string[];
  /** Whether a position may be opened at the bar's open */
  tradableOpen: boolean[];
  /** Whether a signal at the bar's close may be acted on */
  tradableClose: boolean[];
  /** Minutes from the bar's close to the hard close; 0 outside tradable time */
  minutesToClose: number[];
}

/** The calendar of these bars under these session rules. */
export function buildCalendar(bars: Bar[], tf: Timeframe, session: SessionRules): BarCalendar {
  const cal: BarCalendar = { day: [], tradableOpen: [], tradableClose: [], minutesToClose: [] };
  appendCalendar(cal, bars, tf, session);
  return cal;
}

/** Add bars to a calendar, in order. */
export function appendCalendar(cal: BarCalendar, bars: Bar[], tf: Timeframe, session: SessionRules): void {
  const barMs = TIMEFRAME_MS[tf];
  let last = cal.day[cal.day.length - 1] ?? "";
  for (const bar of bars) {
    const open = sessionAt(bar.t, session);
    const close = sessionAt(bar.t + barMs, session);
    // One string per day, not one per bar.
    if (open.day !== last) last = open.day;
    cal.day.push(last);
    cal.tradableOpen.push(open.tradable);
    cal.tradableClose.push(close.tradable);
    cal.minutesToClose.push(close.minutesToClose);
  }
}

/** The same, pausing every `chunk` bars so the engine keeps running. */
export async function buildCalendarYielding(
  bars: Bar[],
  tf: Timeframe,
  session: SessionRules,
  pause: () => Promise<void>,
  chunk = 2000
): Promise<BarCalendar> {
  const cal: BarCalendar = { day: [], tradableOpen: [], tradableClose: [], minutesToClose: [] };
  for (let i = 0; i < bars.length; i += chunk) {
    appendCalendar(cal, bars.slice(i, i + chunk), tf, session);
    await pause();
  }
  return cal;
}

/** Drop the first `n` bars from a calendar. */
export function trimCalendar(cal: BarCalendar, n: number): void {
  if (n <= 0) return;
  cal.day.splice(0, n);
  cal.tradableOpen.splice(0, n);
  cal.tradableClose.splice(0, n);
  cal.minutesToClose.splice(0, n);
}

interface OpenTrade {
  pos: SimPosition;
  regime: Regime;
  session: string;
  riskTicks: number;
  initialStop: number;
  day: string;
}

/**
 * A backtest fed bars a stretch at a time, so a history of any length is
 * tested without being held: the lab streams months through it. State
 * between pushes is only what is open, pending and counted.
 */
export class BacktestRun {
  private readonly opts: BacktestOptions;
  private readonly barMs: number;
  private readonly fill: FillModel;
  private readonly trades: BacktestTrade[] = [];
  private open: OpenTrade | null = null;
  private pending: Candidate | null = null;
  private signals = 0;
  private lastSignalIndex = -Infinity;
  private dayKey = "";
  private tradesToday = 0;
  /** Bars seen so far, across every push */
  private index = 0;
  private bars = 0;
  private from = 0;
  private last: Bar | null = null;
  /** The newest bar, kept back until the one after it is known: a session break is seen in the gap */
  private held: { bar: Bar; snap: FeatureSnapshot | null; day: string; tradableOpen: boolean; tradableClose: boolean; minutesToClose: number } | null = null;

  constructor(
    private readonly spec: StrategySpec,
    readonly instrument: InstrumentSpec,
    tf: Timeframe,
    options: Partial<BacktestOptions> = {}
  ) {
    this.opts = { ...DEFAULT_BACKTEST_OPTIONS, ...options };
    this.barMs = TIMEFRAME_MS[tf];
    this.fill = {
      tickSize: instrument.tickSize,
      slippageTicks: this.opts.slippageTicks,
      limitNeedsTradeThrough: this.opts.limitNeedsTradeThrough,
    };
  }

  /** Bars in order, with their features and calendar under the same session rules. */
  push(bars: Bar[], snapshots: (FeatureSnapshot | null)[], cal: BarCalendar): void {
    for (let i = 0; i < bars.length; i++) {
      const next = {
        bar: bars[i] as Bar,
        snap: snapshots[i] ?? null,
        day: cal.day[i] as string,
        tradableOpen: cal.tradableOpen[i] as boolean,
        tradableClose: cal.tradableClose[i] as boolean,
        minutesToClose: cal.minutesToClose[i] as number,
      };
      if (this.held) this.step(this.held, next.bar);
      this.held = next;
    }
  }

  /** Close anything still open at the last price and return the result. */
  finish(): BacktestResult {
    if (this.held) {
      this.step(this.held, undefined);
      this.held = null;
    }
    if (this.open && this.last) {
      this.close(this.open, marketExitPrice(this.open.pos, this.last.c, this.fill), "session_end", this.last.t + this.barMs);
      this.open = null;
    }
    return {
      strategyId: this.spec.id,
      symbol: this.instrument.symbol,
      tf: (Object.keys(TIMEFRAME_MS) as Timeframe[]).find((k) => TIMEFRAME_MS[k] === this.barMs) ?? "5m",
      from: this.from,
      to: this.last?.t ?? 0,
      bars: this.bars,
      signals: this.signals,
      trades: this.trades,
      metrics: computeMetrics(this.trades),
    };
  }

  private close(o: OpenTrade, price: number, reason: ExitReason, t: number): void {
    const { instrument, spec } = this;
    const out = settle(o.pos, price, instrument.tickSize, instrument.tickValue, instrument.feeRoundTurn);
    this.trades.push({
      symbol: instrument.symbol,
      strategyId: spec.id,
      side: o.pos.side,
      entryT: o.pos.entryT,
      exitT: t,
      entry: o.pos.entry,
      exit: price,
      initialStop: o.initialStop,
      target: o.pos.target,
      riskTicks: o.riskTicks,
      r: out.r,
      pnl: out.netPnl,
      reason,
      barsHeld: o.pos.barsHeld,
      mfeR: out.mfeR,
      maeR: out.maeR,
      regime: o.regime,
      session: o.session,
      tradingDay: o.day,
    });
  }

  /** One bar, knowing the one after it (or that there is none yet). */
  private step(cur: NonNullable<BacktestRun["held"]>, next: Bar | undefined): void {
    const { opts, barMs, instrument, spec } = this;
    const { bar, snap, day } = cur;
    const i = this.index++;
    this.bars++;
    if (this.bars === 1) this.from = bar.t;
    this.last = bar;
    if (day !== this.dayKey) {
      this.dayKey = day;
      this.tradesToday = 0;
    }

    // Fill a signal from the previous bar at this bar's open.
    if (this.pending && !this.open) {
      const p = this.pending;
      this.pending = null;
      // p.t is the signal bar's close, which is this bar's open when contiguous
      const gapMs = bar.t - p.t;
      const dir = spec.side === "long" ? 1 : -1;
      const entry = roundToTick(bar.o + dir * opts.slippageTicks * instrument.tickSize, instrument.tickSize);
      const stopValid = (entry - p.stop) * dir > 0;
      const targetValid = (p.target - entry) * dir > 0;
      // Skip if the market reopened after a break or gapped through a level.
      if (gapMs <= barMs && stopValid && targetValid && cur.tradableOpen) {
        const pos = openSimPosition({
          side: spec.side,
          entry,
          stop: p.stop,
          target: p.target,
          entryT: bar.t,
          plan: spec.management,
        });
        const riskTicks = Math.round(pos.initialRisk / instrument.tickSize);
        if (riskTicks >= instrument.minStopTicks * 0.5) {
          this.open = { pos, regime: p.regime, session: p.session, riskTicks, initialStop: p.stop, day };
          this.tradesToday++;
        }
      }
    }

    if (this.open) {
      const atr = snap?.f.atr ?? this.open.pos.initialRisk;
      const exit = stepPosition(this.open.pos, bar, barMs, atr, this.fill);
      if (exit) {
        this.close(this.open, exit.price, exit.reason, exit.t);
        this.open = null;
      } else {
        const closeT = bar.t + barMs;
        const sessionBreak = !next || next.t - bar.t > barMs * 3;
        const mustFlatten = cur.minutesToClose <= opts.flattenMinutesBeforeClose;
        if (mustFlatten || sessionBreak) {
          this.close(this.open, marketExitPrice(this.open.pos, bar.c, this.fill), mustFlatten ? "flatten" : "session_end", closeT);
          this.open = null;
        }
      }
    }

    if (!snap || this.open || this.pending) return;
    if (i - this.lastSignalIndex < spec.cooldownBars) return;
    if (this.tradesToday >= opts.maxTradesPerDay) return;
    if (!cur.tradableClose) return;
    if (cur.minutesToClose <= opts.noEntryMinutesBeforeClose) return;

    const built = buildCandidate(spec, snap, instrument);
    if (!built.candidate) return;

    this.signals++;
    this.lastSignalIndex = i;
    this.pending = built.candidate;
  }
}

/** A whole history at once: the same run, fed in one push. */
export function runBacktest(
  bars: Bar[],
  snapshots: (FeatureSnapshot | null)[],
  spec: StrategySpec,
  instrument: InstrumentSpec,
  tf: Timeframe,
  options: Partial<BacktestOptions> = {},
  /** The bars' calendar under the same session rules, if already built */
  calendar?: BarCalendar
): BacktestResult {
  const opts = { ...DEFAULT_BACKTEST_OPTIONS, ...options };
  const run = new BacktestRun(spec, instrument, tf, options);
  run.push(bars, snapshots, calendar ?? buildCalendar(bars, tf, sessionFor(opts.session, instrument.hours)));
  const out = run.finish();
  // An empty history has no first bar to take the time from.
  if (bars.length === 0) return { ...out, from: 0, to: 0 };
  return out;
}

/** Split trades into in-sample and out-of-sample by entry time. */
export function splitTrades(
  trades: BacktestTrade[],
  splitT: number
): { inSample: BacktestTrade[]; outSample: BacktestTrade[] } {
  return {
    inSample: trades.filter((t) => t.entryT < splitT),
    outSample: trades.filter((t) => t.entryT >= splitT),
  };
}

/** Timestamp that divides a bar series at the given fraction of its bars. */
export function splitTime(bars: Bar[], fraction: number): number {
  if (bars.length === 0) return 0;
  const idx = Math.min(
    bars.length - 1,
    Math.max(0, Math.floor(bars.length * fraction))
  );
  return (bars[idx] as Bar).t;
}
