/**
 * Strategy lab. Runs continuously alongside trading.
 *
 * A strategy moves through a lifecycle and must earn each step:
 *
 *   candidate --backtest, in and out of sample--> shadow
 *   shadow    --forward results on live data---->  live
 *   live      --decay--------------------------->  shadow
 *   shadow    --persistent losses--------------->  retired
 *
 * New candidates come from mutating what works, from an LLM, and from the
 * account owner's own ideas (see testIdea). The hard part of automated
 * strategy search is not finding strategies that look good, it is not
 * fooling yourself: test enough variations and some will look good by luck. The defenses here are an out-of-sample test the search
 * never sees, a significance bar that rises with the number of experiments,
 * and a forward test on live data before any strategy trades real money.
 */

import {
  BacktestRun,
  buildCalendar,
  DEFAULT_BACKTEST_OPTIONS,
  splitTrades,
  type BacktestOptions,
  type BacktestResult,
  type BacktestTrade,
  type BarCalendar,
} from "../backtest/engine";
import { FeatureEngine } from "../features/featureEngine";
import { computeMetrics, type Metrics } from "../backtest/metrics";
import type { Clock } from "../core/clock";
import type { AppConfig } from "../core/config";
import { errorMessage, type ScopedLogger } from "../core/logger";
import { tradingDay, type SessionRules, sessionFor } from "../core/time";
import { seededRng, type Rng } from "../core/random";
import {
  err,
  ok,
  type Bar,
  type FeatureSnapshot,
  type InstrumentSpec,
  type Result,
  type Timeframe,
} from "../core/types";
import type { Analyst, IdeationInput } from "../intelligence/analyst";
import type { Journal, StrategyOrigin, StrategyRecord } from "../storage/journal";
import { readsOrderFlow, slugify, specKey, type StrategySpec } from "../strategies/dsl";
import { scrambleBars } from "../market/scramble";
import { fadeSpec, mutateSpec, setMarkets } from "../strategies/mutate";
import { buildProjection, projectStrategy, type Projection } from "./projection";
import type { Bandit } from "./bandit";
import type { Lessons } from "./lessons";

export interface LabCriteria {
  inSampleFraction: number;
  minInSampleTrades: number;
  minInSampleAvgR: number;
  minInSampleProfitFactor: number;
  minOutSampleTrades: number;
  minOutSampleAvgR: number;
  minOutSampleProfitFactor: number;
  /** Base t-statistic required across all trades, before the search penalty */
  minTStat: number;
  /** Stretches of equal length the history is cut into, to see if the result lasts; at least this many */
  stabilityBlocks: number;
  /** Of those, how many must be profitable; the share holds as the count grows. 0 turns the test off */
  minProfitableBlocks: number;
  /** Months to a stretch, once the history is longer than stabilityBlocks of them */
  blockMonths: number;
  /** Whether the most recent stretch must itself be profitable: an edge that has gone is not one */
  requireRecentBlock: boolean;
  /** Half-life, in days, of the weight a trade carries in the test for luck; 0 weights every trade alike */
  recencyHalfLifeDays: number;
  /** Forward outcomes needed before a shadow strategy can go live */
  promoteMinForward: number;
  promoteMinAvgR: number;
  promoteMinProbPositive: number;
  demoteMaxProbPositive: number;
  demoteMinForward: number;
  retireMinForward: number;
  retireMaxAvgR: number;
}

export const DEFAULT_CRITERIA: LabCriteria = {
  inSampleFraction: 0.7,
  minInSampleTrades: 30,
  minInSampleAvgR: 0.1,
  minInSampleProfitFactor: 1.15,
  minOutSampleTrades: 12,
  minOutSampleAvgR: 0.05,
  minOutSampleProfitFactor: 1.05,
  minTStat: 1.5,
  stabilityBlocks: 4,
  minProfitableBlocks: 3,
  blockMonths: 6,
  requireRecentBlock: true,
  recencyHalfLifeDays: 365,
  promoteMinForward: 20,
  promoteMinAvgR: 0.1,
  promoteMinProbPositive: 0.7,
  demoteMaxProbPositive: 0.35,
  demoteMinForward: 15,
  retireMinForward: 30,
  retireMaxAvgR: -0.1,
};

export interface BacktestSummary {
  at: number;
  symbols: string[];
  bars: number;
  from: number;
  to: number;
  all: Metrics;
  inSample: Metrics;
  outSample: Metrics;
  bySymbol: Record<string, Metrics>;
  /** The history cut into equal stretches of time, oldest first; absent in older records */
  blocks?: { trades: number; avgR: number }[];
  /** The t-statistic with recent trades weighing most (see weightedTStat); absent in older records */
  recentTStat?: number;
}

/**
 * How far an experiment got. The lab's tests run in this order, and an
 * experiment is recorded with the one it stopped at.
 */
export type ExperimentStage =
  | "invalid"
  | "history_trades"
  | "history_edge"
  | "hold"
  | "unseen_trades"
  | "unseen_edge"
  | "unstable"
  | "luck"
  | "crowded"
  | "passed";

export const EXPERIMENT_STAGES: { key: ExperimentStage; label: string }[] = [
  { key: "invalid", label: "Could not be read" },
  { key: "history_trades", label: "Too few trades on past data" },
  { key: "history_edge", label: "Did not make money on past data" },
  { key: "hold", label: "Held too briefly (scalping)" },
  { key: "unseen_trades", label: "Too few trades on unseen data" },
  { key: "unseen_edge", label: "Did not hold up on unseen data" },
  { key: "unstable", label: "Made money in too few stretches of time" },
  { key: "luck", label: "Could be luck" },
  { key: "crowded", label: "Passed, but no better than its siblings" },
  { key: "passed", label: "Passed" },
];

export interface Verdict {
  pass: boolean;
  reason: string;
  stage: ExperimentStage;
}

/**
 * The significance bar rises as more experiments are run, because the best of
 * many random tries looks better than the best of a few.
 */
export function requiredTStat(base: number, experiments: number): number {
  return base + 0.25 * Math.log(1 + experiments / 100);
}

export function judge(
  s: BacktestSummary,
  criteria: LabCriteria,
  experiments: number,
  minAvgHoldBars: number
): Verdict {
  const c = criteria;
  const is = s.inSample;
  const oos = s.outSample;
  const fail = (stage: ExperimentStage, reason: string): Verdict => ({ pass: false, reason, stage });

  if (is.trades < c.minInSampleTrades) {
    return fail("history_trades", `Only ${is.trades} in-sample trades (need ${c.minInSampleTrades})`);
  }
  if (is.avgR < c.minInSampleAvgR) {
    return fail("history_edge", `In-sample average ${is.avgR.toFixed(2)}R is below ${c.minInSampleAvgR}R`);
  }
  if (is.profitFactor < c.minInSampleProfitFactor) {
    return fail(
      "history_edge",
      `In-sample profit factor ${is.profitFactor.toFixed(2)} is below ${c.minInSampleProfitFactor}`
    );
  }
  if (s.all.avgBarsHeld < minAvgHoldBars) {
    return fail(
      "hold",
      `Average hold of ${s.all.avgBarsHeld} bars is too short; this would be scalping, which the venue prohibits`
    );
  }
  if (oos.trades < c.minOutSampleTrades) {
    return fail("unseen_trades", `Only ${oos.trades} out-of-sample trades (need ${c.minOutSampleTrades})`);
  }
  if (oos.avgR < c.minOutSampleAvgR) {
    return fail(
      "unseen_edge",
      `Did not hold up out of sample: ${oos.avgR.toFixed(2)}R against ${is.avgR.toFixed(2)}R in sample`
    );
  }
  if (oos.profitFactor < c.minOutSampleProfitFactor) {
    return fail(
      "unseen_edge",
      `Out-of-sample profit factor ${oos.profitFactor.toFixed(2)} is below ${c.minOutSampleProfitFactor}`
    );
  }
  // One lucky stretch can carry the averages above; an edge should show in
  // most of them, and in the latest: what worked once and stopped is not one.
  if (c.minProfitableBlocks > 0 && s.blocks && s.blocks.length > 0) {
    const k = s.blocks.length;
    const need = Math.min(k, Math.max(c.minProfitableBlocks, Math.ceil((k * c.minProfitableBlocks) / Math.max(c.stabilityBlocks, 1))));
    const profitable = (b: { trades: number; avgR: number }) => b.trades > 0 && b.avgR > 0;
    const good = s.blocks.filter(profitable).length;
    if (good < need) {
      return fail("unstable", `Made money in only ${good} of ${k} stretches of the history (needs ${need})`);
    }
    if (c.requireRecentBlock && !profitable(s.blocks[k - 1] as { trades: number; avgR: number })) {
      return fail("unstable", `Made money in ${good} of ${k} stretches of the history, but not in the most recent`);
    }
  }
  const weighted = c.recencyHalfLifeDays > 0 && s.recentTStat !== undefined;
  const tStat = weighted ? (s.recentTStat as number) : s.all.tStat;
  const needed = requiredTStat(c.minTStat, experiments);
  if (tStat < needed) {
    return fail(
      "luck",
      `t-statistic ${tStat.toFixed(2)}${weighted ? ", with recent trades weighing most," : ""} is below the ${needed.toFixed(2)} required after ${experiments} experiments`
    );
  }
  return {
    pass: true,
    stage: "passed",
    reason: `${is.avgR.toFixed(2)}R in sample, ${oos.avgR.toFixed(2)}R out of sample over ${s.all.trades} trades (t = ${s.all.tStat.toFixed(2)})`,
  };
}

/** Trades cut into `k` stretches of equal time between `from` and `to`. */
export function timeBlocks(
  trades: BacktestTrade[],
  from: number,
  to: number,
  k: number
): { trades: number; avgR: number }[] {
  const span = Math.max(to - from, 1);
  const sums = Array.from({ length: k }, () => ({ trades: 0, sumR: 0 }));
  for (const t of trades) {
    const i = Math.min(k - 1, Math.max(0, Math.floor(((t.entryT - from) / span) * k)));
    const b = sums[i] as { trades: number; sumR: number };
    b.trades++;
    b.sumR += t.r;
  }
  return sums.map((b) => ({ trades: b.trades, avgR: b.trades ? Number((b.sumR / b.trades).toFixed(4)) : 0 }));
}

/** How many stretches a history is cut into: at least `stabilityBlocks`, and one per `blockMonths` beyond. */
export function blockCount(from: number, to: number, c: LabCriteria): number {
  const months = Math.max(0, to - from) / (30.44 * 86_400_000);
  return Math.max(c.stabilityBlocks, Math.round(months / Math.max(c.blockMonths, 1)));
}

/**
 * The t-statistic with each trade weighted by how recent it is, halving
 * every `halfLifeMs` before `to`: what the whole history says about now.
 * With every weight the same it is the ordinary t-statistic.
 */
export function weightedTStat(trades: { entryT: number; r: number }[], to: number, halfLifeMs: number): number {
  if (trades.length < 2) return 0;
  const weight = (t: { entryT: number }) =>
    halfLifeMs > 0 ? Math.pow(0.5, Math.max(0, to - t.entryT) / halfLifeMs) : 1;
  let sw = 0;
  let swr = 0;
  let sw2 = 0;
  for (const t of trades) {
    const w = weight(t);
    sw += w;
    swr += w * t.r;
    sw2 += w * w;
  }
  if (sw <= 0) return 0;
  const mean = swr / sw;
  let sv = 0;
  for (const t of trades) sv += weight(t) * (t.r - mean) ** 2;
  // Trades a weight of their own: how many the weighted sample is worth.
  const n = (sw * sw) / sw2;
  if (n <= 1) return 0;
  const variance = (sv / sw) * (n / (n - 1));
  const stdev = Math.sqrt(variance);
  return stdev > 0 ? Number((mean / (stdev / Math.sqrt(n))).toFixed(3)) : 0;
}

export interface CycleReport {
  at: number;
  evaluated: number;
  tested: number;
  passed: string[];
  promoted: string[];
  demoted: string[];
  retired: string[];
  llmProposed: number;
  llmRejected: number;
  /** Variations not tested because the same rules were tested recently */
  repeats: number;
  skipped: string | null;
}

/** What testing one of the account owner's ideas found. */
export interface IdeaReport {
  id: string;
  name: string;
  verdict: Verdict;
  backtest: BacktestSummary;
  variations: {
    tested: number;
    /** Variations that passed and joined the forward test */
    admitted: { id: string; name: string }[];
    /** The variation that got furthest, and among those did best on unseen data */
    best: {
      id: string;
      name: string;
      changes: string;
      verdict: Verdict;
      inSample: Metrics;
      outSample: Metrics;
    } | null;
  };
}

interface Admission {
  admitted: boolean;
  summary: BacktestSummary | null;
  verdict: Verdict | null;
  /** The same rules were tested recently, so nothing was run or recorded */
  repeat?: boolean;
}

export interface LabDeps {
  journal: Journal;
  bandit: Bandit;
  lessons: Lessons;
  analyst: Analyst | null;
  instruments: Map<string, InstrumentSpec>;
  clock: Clock;
  log: ScopedLogger;
  config: AppConfig["lab"];
  minAvgHoldBars: number;
  backtestOptions: Partial<BacktestOptions>;
  criteria?: Partial<LabCriteria>;
  /** Whether the LLM may be asked for ideas right now */
  aiAvailable: () => boolean;
  /** Chooses which model to ask for ideas; defaults to the configured one */
  pickModel?: () => string;
  /** Ideas each cycle also tested on scrambled prices; 0 turns it off */
  noiseTestsPerCycle?: number;
}

const TF: Timeframe = "5m";
const MIN_BARS = 1500;
/** New strategies are protected from pool pruning for this long */
const GRACE_MS = 5 * 86_400_000;
/** Variants of one idea allowed in play at once, not counting the original */
const MAX_VARIANTS_PER_LINEAGE = 2;
/** A new variant must beat the one it replaces by this much, out of sample */
const REPLACE_MARGIN_R = 0.05;
const IDEATION_EVERY_MS = 24 * 3_600_000;
const IDEATION_RETRY_MS = 6 * 3_600_000;
/** Variations of an owner's idea tried as soon as it is added */
const IDEA_VARIATIONS = 16;
/**
 * The same rules are not tested again within this long. A repeat on the same
 * history teaches nothing and would raise the bar for every other test.
 * After a month the history has moved on enough to be worth another look.
 */
const REPEAT_WINDOW_MS = 30 * 86_400_000;
/** Tries at making a new variation, per variation wanted */
const TRIES_PER_TEST = 3;
/**
 * Of each cycle's tests, how many are also run on the same prices scrambled.
 * A quarter of the work again, for a running answer to whether the ideas
 * find anything real at all.
 */
const NOISE_TESTS_PER_CYCLE = 8;

const stageRank = (stage: ExperimentStage) => EXPERIMENT_STAGES.findIndex((x) => x.key === stage);

/**
 * Let the engine run between backtests. A cycle is seconds of work, and
 * months of history make it longer; done in one piece it would hold up
 * every bar, price, trade and page for all of it. One backtest is a few
 * tens of milliseconds.
 */
const yieldToEngine = () => new Promise<void>((resolve) => setImmediate(resolve));

/** The idea a strategy descends from: its id without any variant suffix. */
export function lineageOf(id: string): string {
  return id.replace(/-v[0-9a-z]+$/, "");
}

/** A stretch of one market's history as it streams past: bars, features and calendar */
export interface Chunk {
  bars: Bar[];
  snapshots: (FeatureSnapshot | null)[];
  calendar: BarCalendar;
}

/** A market with enough history to test on, and the window tested */
export interface MarketWindow {
  symbol: string;
  instrument: InstrumentSpec;
  from: number;
  to: number;
  bars: number;
}

/** Where a pass over the history has got to, for the console */
export interface LabProgress {
  /** A research cycle's tests, an idea of the owner's, or the LLM's proposals */
  phase: "cycle" | "idea" | "ideas";
  startedAt: number;
  /** Strategies going through the history in this pass */
  strategies: number;
  /** Markets in the pass, how many are done, and the one being read */
  markets: { done: number; total: number; current: string | null };
  /** Months of the current market read so far */
  months: { done: number; total: number };
  /** Share of the pass complete, 0 to 1 */
  fraction: number;
}

/** A strategy waiting to be tested, with what to record about it */
interface Plan {
  spec: StrategySpec;
  origin: StrategyOrigin;
  parentId: string | null;
  notes: string;
  model: string | null;
}

/**
 * History is streamed a month at a time: about 8,600 five-minute bars, a
 * few megabytes with their features, however many years there are.
 */
const CHUNK_MS = 30 * 86_400_000;
/** Strategies in play have their backtests remade this often; a day's bars barely move years of results */
const REFRESH_EVERY_MS = 24 * 3_600_000;
/** Runs pushed between pauses: a month through one run is a few milliseconds */
const RUNS_PER_PAUSE = 1;
/** A strategy in play whose record is this far below chance is faded: its trigger loses steadily */
const FADE_BELOW_T = -2;
/** Fades bred in one cycle at most, on top of the variations */
const FADES_PER_CYCLE = 4;

/**
 * The markets with enough history, and the window to test: everything
 * stored, or the last `historyDays` when that is set. A micro reads its
 * mini's record, which it tracks one to one.
 */
export function marketWindows(
  journal: Journal,
  instruments: Map<string, InstrumentSpec>,
  historyDays: number,
  now: number
): MarketWindow[] {
  const out: MarketWindow[] = [];
  for (const instrument of instruments.values()) {
    const market = instrument.symbol;
    const first = journal.seriesFirstTime(market, TF);
    const last = journal.seriesLastTime(market, TF);
    if (first === null || last === null) continue;
    const from = historyDays > 0 ? Math.max(first, now - historyDays * 86_400_000) : first;
    const bars = journal.seriesBarCount(market, TF, from, now);
    if (bars < MIN_BARS) continue;
    out.push({ symbol: instrument.symbol, instrument, from, to: Math.min(last, now), bars });
  }
  return out;
}

/**
 * Walk a market's window a month at a time. Features come from one engine
 * that carries on across months, and the calendar is built as it goes, so
 * nothing more than a month is ever held.
 */
export async function* streamMarket(journal: Journal, m: MarketWindow, rules: SessionRules): AsyncGenerator<Chunk> {
  // The market's own hours where it keeps them: the calendar says when a position may be held.
  const session = sessionFor(rules, m.instrument.hours);
  const engine = new FeatureEngine(m.symbol, TF);
  for (let start = m.from; start <= m.to; start += CHUNK_MS) {
    const end = Math.min(start + CHUNK_MS - 1, m.to);
    const bars = journal.series(m.instrument.symbol, TF, start, end, m.instrument.tickSize);
    if (bars.length === 0) continue;
    const snapshots: (FeatureSnapshot | null)[] = [];
    for (const b of bars) snapshots.push(engine.update(b));
    yield { bars, snapshots, calendar: buildCalendar(bars, TF, session) };
    await yieldToEngine();
  }
}

/**
 * Feed a run the part of a month from `since` on: all of it, none of it, or
 * the bars from the first at or after `since`, with their calendar.
 */
export function pushFrom(run: BacktestRun, chunk: Chunk, since: number, rules: SessionRules): void {
  const session = sessionFor(rules, run.instrument.hours);
  const last = chunk.bars[chunk.bars.length - 1];
  if (!last || last.t < since) return;
  if ((chunk.bars[0] as Bar).t >= since) {
    run.push(chunk.bars, chunk.snapshots, chunk.calendar);
    return;
  }
  const i = chunk.bars.findIndex((b) => b.t >= since);
  const bars = chunk.bars.slice(i);
  run.push(bars, chunk.snapshots.slice(i), buildCalendar(bars, TF, session));
}

export class Lab {
  readonly criteria: LabCriteria;
  private cycle = 0;
  private ideas = 0;
  private nextIdeationAt = 0;
  private lastRefreshAt = 0;
  /** What the last pass tested against, per market */
  private windows: MarketWindow[] = [];
  private passProgress: LabProgress | null = null;
  /** Records of the strategies in play, made from the daily refresh pass */
  private records = new Map<string, { at: number; projection: Projection }>();
  lastReport: CycleReport | null = null;
  /** A research cycle or an idea test is under way; they take turns */
  running = false;
  private idle: Promise<void> = Promise.resolve();
  private release: (() => void) | null = null;

  constructor(private deps: LabDeps) {
    this.criteria = { ...DEFAULT_CRITERIA, ...deps.criteria };
  }

  private begin(): void {
    this.running = true;
    this.idle = new Promise((resolve) => (this.release = resolve));
  }

  private end(): void {
    this.running = false;
    this.release?.();
    this.release = null;
  }

  /** When an LLM is next asked for strategy ideas; 0 until the first cycle asks */
  get ideationDueAt(): number {
    return this.nextIdeationAt;
  }

  /** Where the pass under way has got to, or null between passes. */
  progress(): LabProgress | null {
    return this.passProgress ? { ...this.passProgress, markets: { ...this.passProgress.markets }, months: { ...this.passProgress.months } } : null;
  }

  /**
   * The markets with enough history, and the window tested: everything
   * stored, or the last `historyDays` when that is set. A micro reads its
   * mini's record, which it tracks one to one.
   */
  private markets(): MarketWindow[] {
    const { journal, instruments, config, clock } = this.deps;
    return marketWindows(journal, instruments, config.historyDays, clock.now());
  }

  /** The window the lab tests against, and the session rules it tests under; for projections. */
  get testing(): { markets: MarketWindow[]; session: SessionRules; options: Partial<BacktestOptions> } {
    return {
      markets: this.markets(),
      session: this.deps.backtestOptions.session ?? DEFAULT_BACKTEST_OPTIONS.session,
      options: this.deps.backtestOptions,
    };
  }

  /** What the lab tests against, per instrument: the window of its market's history. */
  historyStatus(): { symbol: string; market: string; bars: number; from: number; to: number }[] {
    // Measured once, then kept: counting nine years of bars for every market
    // reads the whole record, and the dashboard and the watchdog ask for the
    // status every few seconds. Each pass measures the windows afresh.
    if (this.windows.length === 0) this.windows = this.markets();
    return this.windows.map((m) => ({
      symbol: m.symbol,
      market: m.instrument.symbol,
      bars: m.bars,
      from: m.from,
      to: m.to,
    }));
  }

  /** Walk a market's window a month at a time; see streamMarket. */
  private chunks(m: MarketWindow): AsyncGenerator<Chunk> {
    const session = this.deps.backtestOptions.session ?? DEFAULT_BACKTEST_OPTIONS.session;
    return streamMarket(this.deps.journal, m, session);
  }

  /**
   * Backtest many strategies in one pass over the history: each market is
   * streamed a month at a time through every run, so a cycle reads the
   * record once whatever it tests. The strategies named in `noise` are also
   * run on the same months with their order scrambled (see
   * src/market/scramble.ts), judged by the same bar.
   */
  private async pass(
    specs: StrategySpec[],
    noise: StrategySpec[] = [],
    phase: LabProgress["phase"] = "cycle"
  ): Promise<{
    real: Map<string, BacktestSummary | null>;
    noise: Map<string, BacktestSummary | null>;
    /** Each strategy's results by market, for records */
    raw: Map<string, Map<string, BacktestResult>>;
    /** Trading days in the window, across markets */
    tradingDays: number;
    /** Of those, the days with order flow recorded */
    flowTradingDays: number;
    markets: MarketWindow[];
  }> {
    const markets = this.markets();
    this.windows = markets;
    const session = this.deps.backtestOptions.session ?? DEFAULT_BACKTEST_OPTIONS.session;
    const progress: LabProgress = {
      phase,
      startedAt: this.deps.clock.now(),
      strategies: specs.length + noise.length,
      markets: { done: 0, total: markets.length, current: null },
      months: { done: 0, total: 0 },
      fraction: 0,
    };
    this.passProgress = progress;
    const advance = () => {
      const share = progress.months.total > 0 ? progress.months.done / progress.months.total : 0;
      progress.fraction = progress.markets.total > 0 ? (progress.markets.done + share) / progress.markets.total : 1;
    };
    const real = new Map<string, Map<string, BacktestResult>>();
    const scrambled = new Map<string, Map<string, BacktestResult>>();
    const days = new Set<string>();
    const record = (into: Map<string, Map<string, BacktestResult>>, id: string, symbol: string, res: BacktestResult) => {
      const bySymbol = into.get(id) ?? new Map<string, BacktestResult>();
      bySymbol.set(symbol, res);
      into.set(id, bySymbol);
    };
    // Scrambling is the same for a whole trading day, and differs by market.
    const day = tradingDay(this.deps.clock.now());
    let seed = 0;
    for (const ch of day) seed = (seed * 31 + ch.charCodeAt(0)) | 0;
    // A strategy that reads order flow is judged on the days it was recorded;
    // until any has been, on the whole window, where it finds nothing.
    const flowSince = this.deps.journal.flowDays().since ?? 0;
    const sinceOf = (spec: StrategySpec) => (readsOrderFlow(spec) ? flowSince : 0);
    const flowDays = new Set<string>();

    for (const m of markets) {
      const applies = (spec: StrategySpec) => !spec.symbols || spec.symbols.includes(m.symbol);
      const runs = specs.filter(applies).map((spec) => [spec.id, new BacktestRun(spec, m.instrument, TF, this.deps.backtestOptions), sinceOf(spec)] as const);
      const noiseRuns = noise.filter(applies).map((spec) => [spec.id, new BacktestRun(spec, m.instrument, TF, this.deps.backtestOptions), sinceOf(spec)] as const);
      if (runs.length === 0 && noiseRuns.length === 0) {
        progress.markets.done++;
        continue;
      }
      let marketSeed = seed ^ 0x5eed;
      for (const ch of m.symbol) marketSeed = (marketSeed * 31 + ch.charCodeAt(0)) | 0;
      const rng = seededRng(marketSeed);
      const noiseEngine = noiseRuns.length > 0 ? new FeatureEngine(m.symbol, TF) : null;
      progress.markets.current = m.instrument.symbol;
      progress.months = { done: 0, total: Math.max(1, Math.ceil((m.to - m.from + 1) / CHUNK_MS)) };
      advance();

      let pushed = 0;
      for await (const chunk of this.chunks(m)) {
        progress.months.done++;
        advance();
        // One entry per day, not per bar: the day repeats for a few hundred bars.
        let lastDay = "";
        chunk.calendar.day.forEach((d, i) => {
          if (d !== lastDay) {
            days.add(d);
            if ((chunk.bars[i] as Bar).t >= flowSince) flowDays.add(d);
            lastDay = d;
          }
        });
        for (const [, run, since] of runs) {
          pushFrom(run, chunk, since, session);
          if (++pushed % RUNS_PER_PAUSE === 0) await yieldToEngine();
        }
        if (noiseEngine) {
          // Each month is scrambled on its own; the bars keep their times, so the calendar serves.
          const bars = scrambleBars(chunk.bars, m.instrument.tickSize, rng);
          const snapshots = bars.map((b) => noiseEngine.update(b));
          const scrambledChunk: Chunk = { bars, snapshots, calendar: chunk.calendar };
          for (const [, run, since] of noiseRuns) {
            pushFrom(run, scrambledChunk, since, session);
            if (++pushed % RUNS_PER_PAUSE === 0) await yieldToEngine();
          }
        }
      }
      for (const [id, run] of runs) record(real, id, m.symbol, run.finish());
      for (const [id, run] of noiseRuns) record(scrambled, id, m.symbol, run.finish());
      progress.markets.done++;
      progress.months.done = progress.months.total;
      advance();
      await yieldToEngine();
    }
    this.passProgress = null;
    return {
      real: new Map(specs.map((s) => [s.id, this.summarize(real.get(s.id))])),
      noise: new Map(noise.map((s) => [s.id, this.summarize(scrambled.get(s.id))])),
      raw: real,
      tradingDays: days.size,
      flowTradingDays: flowDays.size,
      markets,
    };
  }

  /** A record from a pass's raw results, with the setups' bars read from the journal. */
  private recordFrom(spec: StrategySpec, raw: Map<string, BacktestResult> | undefined, markets: MarketWindow[], tradingDays: number): Projection | null {
    if (!raw || raw.size === 0) return null;
    const { journal } = this.deps;
    const instruments = new Map(markets.map((m) => [m.symbol, m.instrument] as const));
    const used = markets.filter((m) => raw.has(m.symbol));
    if (used.length === 0) return null;
    return buildProjection(
      spec,
      instruments,
      raw,
      { from: Math.min(...used.map((m) => m.from)), to: Math.max(...used.map((m) => m.to)), tradingDays },
      (symbol, a, b) => {
        const inst = instruments.get(symbol);
        return inst ? journal.series(inst.symbol, TF, a, b, inst.tickSize) : [];
      }
    );
  }

  /** One strategy's results across markets as the lab judges them. */
  private summarize(bySymbol: Map<string, BacktestResult> | undefined): BacktestSummary | null {
    if (!bySymbol || bySymbol.size === 0) return null;
    const all: BacktestTrade[] = [];
    const inS: BacktestTrade[] = [];
    const outS: BacktestTrade[] = [];
    const metricsBySymbol: Record<string, Metrics> = {};
    let bars = 0;
    let from = Infinity;
    let to = 0;
    const used: string[] = [];
    for (const [symbol, res] of bySymbol) {
      if (res.bars === 0) continue;
      // The earlier share of the window is in sample, the rest unseen.
      const split = splitTrades(res.trades, res.from + (res.to - res.from) * this.criteria.inSampleFraction);
      all.push(...res.trades);
      inS.push(...split.inSample);
      outS.push(...split.outSample);
      metricsBySymbol[symbol] = res.metrics;
      bars += res.bars;
      from = Math.min(from, res.from);
      to = Math.max(to, res.to);
      used.push(symbol);
    }
    if (used.length === 0) return null;
    const byTime = (a: BacktestTrade, b: BacktestTrade) => a.entryT - b.entryT;
    all.sort(byTime);
    return {
      at: this.deps.clock.now(),
      symbols: used,
      bars,
      from,
      to,
      all: computeMetrics(all),
      inSample: computeMetrics(inS.sort(byTime)),
      outSample: computeMetrics(outS.sort(byTime)),
      bySymbol: metricsBySymbol,
      blocks: timeBlocks(all, from, to, blockCount(from, to, this.criteria)),
      recentTStat: weightedTStat(all, to, this.criteria.recencyHalfLifeDays * 86_400_000),
    };
  }

  /** Backtest one strategy over the whole window, streaming it. */
  async backtest(spec: StrategySpec): Promise<BacktestSummary | null> {
    return (await this.pass([spec])).real.get(spec.id) ?? null;
  }

  /**
   * A strategy's record over the whole window: how often it fired, what one
   * contract made, the setups. Streams on its own, so it can run while a
   * cycle does; see projection.ts.
   */
  async project(spec: StrategySpec): Promise<Projection> {
    const ready = this.records.get(spec.id);
    if (ready && this.deps.clock.now() - ready.at < REFRESH_EVERY_MS + 3_600_000) return ready.projection;
    const { markets, session, options } = this.testing;
    const since = readsOrderFlow(spec) ? (this.deps.journal.flowDays().since ?? 0) : 0;
    const projection = await projectStrategy(this.deps.journal, spec, markets, session, options, since);
    this.records.set(spec.id, { at: this.deps.clock.now(), projection });
    return projection;
  }

  /** Whether a strategy's record is ready to hand, without streaming. */
  hasRecord(id: string): boolean {
    const ready = this.records.get(id);
    return !!ready && this.deps.clock.now() - ready.at < REFRESH_EVERY_MS + 3_600_000;
  }

  /**
   * Judge a tested strategy and admit it to shadow trading if it passes.
   * The experiment is recorded either way.
   */
  private settle(plan: Plan, summary: BacktestSummary): Admission {
    const { journal, bandit } = this.deps;
    const { spec, origin, parentId, notes, model } = plan;
    const key = specKey(spec);
    const verdict = judge(summary, this.criteria, journal.experimentCount(), this.deps.minAvgHoldBars);
    const flowNote = readsOrderFlow(spec)
      ? ` | Reads order flow, so judged on the ${journal.flowDays().days} day${journal.flowDays().days === 1 ? "" : "s"} it was recorded`
      : "";
    const record = (v: Verdict) =>
      journal.insertExperiment({
        strategyId: spec.id,
        strategyName: spec.name,
        origin,
        model,
        symbol: summary.symbols.join(","),
        inSample: summary.inSample,
        outSample: summary.outSample,
        verdict: v.pass ? "pass" : "fail",
        stage: v.stage,
        specKey: key,
        notes: `${v.reason}${notes ? ` | ${notes}` : ""}${flowNote}`,
      });
    if (!verdict.pass) {
      record(verdict);
      return { admitted: false, summary, verdict };
    }

    // Many small variations of one idea are one bet, not many. Keep only the
    // best few, so the pool holds different ideas rather than copies.
    const lineage = lineageOf(spec.id);
    const siblings = journal
      .listStrategies(["shadow", "live"])
      .filter((r) => r.id !== lineage && lineageOf(r.id) === lineage);
    if (siblings.length >= MAX_VARIANTS_PER_LINEAGE) {
      const oos = (r: StrategyRecord) =>
        (r.backtest as BacktestSummary | null)?.outSample.avgR ?? -Infinity;
      // Never displace a variant that is trading.
      const weakest = siblings
        .filter((r) => r.status === "shadow")
        .sort((a, b) => oos(a) - oos(b))[0];
      if (!weakest || summary.outSample.avgR < oos(weakest) + REPLACE_MARGIN_R) {
        const crowded: Verdict = {
          pass: false,
          stage: "crowded",
          reason: "Passed the tests, but is no better than the variants of this idea already in play",
        };
        record(crowded);
        return { admitted: false, summary, verdict: crowded };
      }
      journal.setStrategyStatus(weakest.id, "retired", `Replaced by a stronger variant, ${spec.name}`);
    }

    record(verdict);
    journal.upsertStrategy({ spec, status: "shadow", origin, model, parentId, backtest: summary, notes: verdict.reason });
    bandit.seedFromBacktest(spec.id, summary.outSample.avgR, summary.outSample.trades);
    this.deps.log.info(`New strategy admitted to shadow trading: ${spec.name}`, { verdict: verdict.reason, origin });
    return { admitted: true, summary, verdict };
  }

  /** Whether these rules are worth testing: not in play, and not tested within the repeat window. */
  private worthTesting(spec: StrategySpec, planned: Set<string>): "yes" | "repeat" | "no" {
    const { journal, clock } = this.deps;
    if (journal.getStrategy(spec.id)) return "no";
    const key = specKey(spec);
    if (planned.has(key)) return "no";
    if (journal.testedSince(key, clock.now() - REPEAT_WINDOW_MS)) return "repeat";
    planned.add(key);
    return "yes";
  }

  /** Where the last week's experiments stopped, and the five that came nearest, for the LLM. */
  private searchSummary(): NonNullable<IdeationInput["search"]> {
    const { journal, clock } = this.deps;
    const since = clock.now() - 7 * 86_400_000;
    const counts = new Map<string, number>();
    let tested = 0;
    for (const r of journal.experimentStages(since)) {
      tested += r.n;
      if (r.stage) counts.set(r.stage, (counts.get(r.stage) ?? 0) + r.n);
    }
    const near = journal
      .experimentsAt(["crowded", "luck", "unseen_edge", "unseen_trades"], 200)
      .filter((e) => e.t >= since && e.inSample && e.outSample)
      .sort(
        (a, b) =>
          stageRank(b.stage as ExperimentStage) - stageRank(a.stage as ExperimentStage) ||
          (b.outSample as Metrics).avgR - (a.outSample as Metrics).avgR
      );
    const seen = new Set<string>();
    const nearest: NonNullable<IdeationInput["search"]>["nearest"] = [];
    for (const e of near) {
      const name = e.strategyName.replace(/ \(v[0-9a-z]+\)$/, "");
      if (seen.has(name)) continue;
      seen.add(name);
      nearest.push({
        name,
        pastAvgR: Number((e.inSample as Metrics).avgR.toFixed(2)),
        unseenAvgR: Number((e.outSample as Metrics).avgR.toFixed(2)),
        why: (e.notes ?? "").split(" | ")[0] ?? "",
      });
      if (nearest.length === 5) break;
    }
    return {
      tested,
      minTrades: this.criteria.minInSampleTrades,
      stoppedAt: EXPERIMENT_STAGES.filter((x) => x.key !== "passed" && (counts.get(x.key) ?? 0) > 0).map((x) => ({
        reason: x.label,
        share: Number(((counts.get(x.key) ?? 0) / Math.max(tested, 1)).toFixed(2)),
      })),
      nearest,
    };
  }

  /** Strategies ranked by forward evidence, then by backtest. */
  private ranked(records: StrategyRecord[]): StrategyRecord[] {
    const score = (r: StrategyRecord) => {
      const p = this.deps.bandit.strategyPosterior(r.id);
      const bt = (r.backtest as BacktestSummary | null)?.outSample.avgR ?? 0;
      return p.mean - p.sd + 0.25 * bt;
    };
    return [...records].sort((a, b) => score(b) - score(a));
  }

  /** New variations of the strategies in play, ready to test. Repeats cost nothing and are counted. */
  private breed(parents: StrategyRecord[], rng: Rng, count: number): { plans: Plan[]; repeats: number } {
    const plans: Plan[] = [];
    let repeats = 0;
    if (parents.length === 0) return { plans, repeats };

    // Breed from the best member of each distinct idea, so that one
    // successful idea cannot crowd every other out of the search.
    const bestPerLineage = new Map<string, StrategyRecord>();
    for (const r of this.ranked(parents)) {
      const key = lineageOf(r.id);
      if (!bestPerLineage.has(key)) bestPerLineage.set(key, r);
    }
    const pool = [...bestPerLineage.values()].slice(0, 8);
    const planned = new Set<string>();

    for (let i = 0; plans.length < count && i < count * TRIES_PER_TEST; i++) {
      const parent = pool[Math.floor(rng() * pool.length)] as StrategyRecord;
      const suffix = `${this.cycle.toString(36)}${i.toString(36)}${Math.floor(rng() * 1296).toString(36)}`;
      const m = mutateSpec(parent.spec, rng, suffix);
      if (!m) continue;
      const worth = this.worthTesting(m.spec, planned);
      if (worth === "repeat") repeats++;
      if (worth !== "yes") continue;
      plans.push({ spec: m.spec, origin: "mutation", parentId: parent.id, notes: m.changes.join("; "), model: null });
    }

    // A trigger whose trades lose steadily on the whole record is structure
    // too: its other side is tested, once, as a lineage of its own.
    let fades = 0;
    for (const r of this.ranked(parents)) {
      if (fades >= FADES_PER_CYCLE) break;
      const t = (r.backtest as BacktestSummary | null)?.all.tStat;
      if (t === undefined || t > FADE_BELOW_T) continue;
      const fade = fadeSpec(r.spec);
      if (!fade) continue;
      const worth = this.worthTesting(fade, planned);
      if (worth === "repeat") repeats++;
      if (worth !== "yes") continue;
      plans.push({
        spec: fade,
        origin: "mutation",
        parentId: r.id,
        notes: `Faded: the other side of the same trigger, whose own record is t ${t.toFixed(1)}`,
        model: null,
      });
      fades++;
    }
    return { plans, repeats };
  }

  private async ideate(
    records: StrategyRecord[],
    markets: MarketWindow[]
  ): Promise<{ passed: string[]; proposed: number; rejected: number }> {
    const { analyst, journal, lessons, log } = this.deps;
    const none = { passed: [], proposed: 0, rejected: 0 };
    if (!analyst || !this.deps.aiAvailable()) return none;

    // Which model invents strategies is itself measured, by how many of each
    // model's ideas survive testing.
    const model = this.deps.pickModel?.();
    const res = await analyst.proposeStrategies({
      existing: records
        .filter((r) => r.status !== "retired")
        .slice(0, 24)
        .map((r) => {
          const bt = r.backtest as BacktestSummary | null;
          const fwd = journal.shadowStats(r.id);
          return {
            name: r.name,
            status: r.status,
            description: r.spec.description,
            side: r.spec.side,
            backtest: bt
              ? {
                  trades: bt.all.trades,
                  winRate: bt.all.winRate,
                  avgR: bt.all.avgR,
                  profitFactor: bt.all.profitFactor,
                }
              : null,
            forward: fwd.n > 0 ? { n: fwd.n, avgR: Number((fwd.sumR / fwd.n).toFixed(2)) } : null,
          };
        }),
      recentVerdicts: journal.recentExperiments(15).map((e) => ({
        name: e.strategyName,
        verdict: e.verdict,
        notes: e.notes,
      })),
      lessons: lessons.active().slice(0, 12).map((l) => l.text),
      symbols: markets.map((m) => m.symbol),
      count: 4,
      search: this.searchSummary(),
    }, model);
    if (!res.ok) {
      log.warn("Strategy ideation failed", { error: res.error });
      return none;
    }

    for (const r of res.value.rejected) {
      journal.insertExperiment({
        strategyId: "invalid",
        strategyName: r.name,
        origin: "llm",
        model: res.value.model,
        symbol: "",
        inSample: null,
        outSample: null,
        verdict: "invalid",
        stage: "invalid",
        notes: r.error,
      });
    }

    // Ids are namespaced so an LLM idea can never overwrite an existing strategy.
    const planned = new Set<string>();
    const plans: Plan[] = res.value.specs
      .map((spec) => ({ ...spec, id: `llm-${spec.id}-${this.cycle.toString(36)}` }))
      .filter((spec) => this.worthTesting(spec, planned) === "yes")
      .map((spec) => ({ spec, origin: "llm" as const, parentId: null, notes: `Proposed by ${res.value.model}`, model: res.value.model }));
    const passed: string[] = [];
    if (plans.length > 0) {
      const { real } = await this.pass(plans.map((p) => p.spec), [], "ideas");
      for (const p of plans) {
        const summary = real.get(p.spec.id);
        if (summary && this.settle(p, summary).admitted) passed.push(p.spec.id);
      }
    }
    return {
      passed,
      proposed: res.value.specs.length + res.value.rejected.length,
      rejected: res.value.rejected.length,
    };
  }

  /** Move strategies between shadow and live on forward evidence. */
  private review(records: StrategyRecord[]): {
    promoted: string[];
    demoted: string[];
    retired: string[];
  } {
    const { journal, bandit, config } = this.deps;
    const c = this.criteria;
    const promoted: string[] = [];
    const demoted: string[] = [];
    const retired: string[] = [];

    for (const r of records.filter((x) => x.status === "live")) {
      const p = bandit.strategyPosterior(r.id);
      const prob = bandit.strategyProbPositive(r.id);
      if (p.n >= c.demoteMinForward && prob <= c.demoteMaxProbPositive) {
        journal.setStrategyStatus(
          r.id,
          "shadow",
          `Demoted: ${Math.round(prob * 100)}% chance of positive expectancy on recent results`
        );
        demoted.push(r.id);
      }
    }

    for (const r of records.filter((x) => x.status === "shadow")) {
      const fwd = journal.shadowStats(r.id, 60);
      if (fwd.n >= c.retireMinForward && fwd.sumR / fwd.n <= c.retireMaxAvgR) {
        journal.setStrategyStatus(
          r.id,
          "retired",
          `Retired: ${(fwd.sumR / fwd.n).toFixed(2)}R average over ${fwd.n} forward outcomes`
        );
        retired.push(r.id);
      }
    }

    const liveCount =
      records.filter((x) => x.status === "live").length - demoted.length;
    let room = config.maxLiveStrategies - liveCount;

    const eligible = this.ranked(
      records.filter((x) => x.status === "shadow" && !retired.includes(x.id))
    ).filter((r) => {
      const fwd = journal.shadowStats(r.id, 60);
      if (fwd.n < c.promoteMinForward) return false;
      if (fwd.sumR / fwd.n < c.promoteMinAvgR) return false;
      return bandit.strategyProbPositive(r.id) >= c.promoteMinProbPositive;
    });

    for (const r of eligible) {
      if (room <= 0) break;
      const fwd = journal.shadowStats(r.id, 60);
      journal.setStrategyStatus(
        r.id,
        "live",
        `Promoted: ${(fwd.sumR / fwd.n).toFixed(2)}R average over ${fwd.n} forward outcomes`
      );
      promoted.push(r.id);
      room--;
    }

    // Keep the shadow pool bounded by retiring its weakest members. Seeds,
    // the owner's ideas and recent arrivals are exempt: a strategy admitted
    // today has had no chance to show anything, so judging it now would only
    // measure its backtest. Seeds and ideas leave only on forward evidence.
    const pool = journal.listStrategies(["shadow"]);
    const excess = pool.length - config.maxShadowStrategies;
    if (excess > 0) {
      const cutoff = this.deps.clock.now() - GRACE_MS;
      const prunable = this.ranked(
        pool.filter((r) => r.origin !== "seed" && r.origin !== "user" && r.createdAt < cutoff)
      );
      for (const r of prunable.slice(Math.max(prunable.length - excess, 0))) {
        journal.setStrategyStatus(r.id, "retired", "Retired to make room in the shadow pool");
        retired.push(r.id);
      }
    }

    return { promoted, demoted, retired };
  }

  /**
   * Test an idea the account owner wrote down. It faces the same bar as
   * anything the lab finds, and its variations are explored at once. Then,
   * whatever the verdict, it is forward-tested as the built-in seeds are:
   * years of history cannot judge a setup that fires once a week as well as
   * forward results on live data can, which alone decide real money.
   */
  async testIdea(spec: StrategySpec, variations = IDEA_VARIATIONS): Promise<Result<IdeaReport>> {
    // Waits for a research cycle under way, so the two never mix their tests.
    while (this.running) await this.idle;
    this.begin();
    try {
      return await this.runIdea(spec, variations);
    } finally {
      this.end();
    }
  }

  private async runIdea(spec: StrategySpec, variations: number): Promise<Result<IdeaReport>> {
    const { journal, bandit, clock, log } = this.deps;
    const key = specKey(spec);
    const same = journal.listStrategies(["shadow", "live"]).find((r) => specKey(r.spec) === key);
    if (same) return err(`Those exact rules are already being tested, as ${same.name}`);
    const markets = this.markets();
    if (markets.length === 0) {
      return err("There is not enough price history yet to test anything");
    }
    // The last part of the id never starts with "v", so the idea is its own lineage.
    const id = `user-${slugify(spec.name).slice(0, 40)}-i${clock.now().toString(36)}${(this.ideas++).toString(36)}`;
    const idea: StrategySpec = { ...spec, id };

    // The idea and its variations are tested in one pass over the history.
    setMarkets([...this.deps.instruments.keys()]);
    const rng = seededRng((clock.now() & 0x7fffffff) ^ (this.ideas * 2246822519));
    const planned = new Set<string>([key]);
    const plans: { plan: Plan; changes: string }[] = [];
    for (let i = 0; plans.length < variations && i < variations * TRIES_PER_TEST; i++) {
      const suffix = `${i.toString(36)}${Math.floor(rng() * 46656).toString(36)}`;
      const m = mutateSpec(idea, rng, suffix);
      if (!m || this.worthTesting(m.spec, planned) !== "yes") continue;
      plans.push({ plan: { spec: m.spec, origin: "mutation", parentId: id, notes: m.changes.join("; "), model: null }, changes: m.changes.join("; ") });
    }
    const { real } = await this.pass([idea, ...plans.map((p) => p.plan.spec)], [], "idea");
    const summary = real.get(id) ?? null;
    if (!summary) {
      return err(`It trades none of the markets with history: ${markets.map((m) => m.symbol).join(", ")}`);
    }

    const verdict = judge(summary, this.criteria, journal.experimentCount(), this.deps.minAvgHoldBars);
    journal.insertExperiment({
      strategyId: id,
      strategyName: idea.name,
      origin: "user",
      symbol: summary.symbols.join(","),
      inSample: summary.inSample,
      outSample: summary.outSample,
      verdict: verdict.pass ? "pass" : "fail",
      stage: verdict.stage,
      specKey: key,
      notes: `${verdict.reason} | Your idea`,
    });
    journal.upsertStrategy({
      spec: idea,
      status: "shadow",
      origin: "user",
      backtest: summary,
      notes: `${verdict.pass ? "Passed" : "Did not pass"} the backtest: ${verdict.reason}. Forward-testing on live data.`,
    });
    bandit.seedFromBacktest(id, summary.outSample.avgR, summary.outSample.trades);

    const report: IdeaReport = {
      id,
      name: idea.name,
      verdict,
      backtest: summary,
      variations: { tested: 0, admitted: [], best: null },
    };
    for (const { plan, changes } of plans) {
      const s = real.get(plan.spec.id);
      if (!s) continue;
      const a = this.settle(plan, s);
      if (!a.verdict) continue;
      const v = report.variations;
      v.tested++;
      if (a.admitted) v.admitted.push({ id: plan.spec.id, name: plan.spec.name });
      const better =
        !v.best ||
        stageRank(a.verdict.stage) > stageRank(v.best.verdict.stage) ||
        (stageRank(a.verdict.stage) === stageRank(v.best.verdict.stage) && s.outSample.avgR > v.best.outSample.avgR);
      if (better) {
        v.best = { id: plan.spec.id, name: plan.spec.name, changes, verdict: a.verdict, inSample: s.inSample, outSample: s.outSample };
      }
    }

    log.info(`Your idea "${idea.name}" tested`, {
      verdict: verdict.reason,
      variations: report.variations.tested,
      admitted: report.variations.admitted.length,
    });
    return ok(report);
  }

  /** Stop forward-testing one of the owner's ideas. Its admitted variations stay. */
  withdrawIdea(id: string): Result<StrategyRecord> {
    const { journal } = this.deps;
    const r = journal.getStrategy(id);
    if (!r || r.origin !== "user") return err("That is not one of your ideas");
    if (r.status !== "retired") journal.setStrategyStatus(id, "retired", "Withdrawn by you");
    return ok(journal.getStrategy(id) as StrategyRecord);
  }

  /** One research cycle. Safe to call on a timer; overlapping calls are skipped. */
  async runCycle(): Promise<CycleReport> {
    const { journal, clock, log, config } = this.deps;
    const report: CycleReport = {
      at: clock.now(),
      evaluated: 0,
      tested: 0,
      passed: [],
      promoted: [],
      demoted: [],
      retired: [],
      llmProposed: 0,
      llmRejected: 0,
      repeats: 0,
      skipped: null,
    };
    if (this.running) {
      report.skipped = "A cycle is already running";
      return report;
    }
    this.begin();

    try {
      const markets = this.markets();
      if (markets.length === 0) {
        report.skipped = "Not enough price history yet";
        return report;
      }
      this.cycle++;
      const before = journal.experimentCount();
      const active = journal.listStrategies(["shadow", "live"]);
      setMarkets([...this.deps.instruments.keys()]);
      const rng = seededRng((clock.now() & 0x7fffffff) ^ (this.cycle * 2654435761));

      // Everything this cycle tests goes through the history in one pass:
      // the strategies in play when their results are due again, and the
      // new variations, some of which are also run on scrambled prices.
      const refresh = clock.now() - this.lastRefreshAt >= REFRESH_EVERY_MS ? active : [];
      const bred = this.breed(active, rng, config.testsPerCycle);
      const noiseCount = this.deps.noiseTestsPerCycle ?? NOISE_TESTS_PER_CYCLE;
      const noise = noiseCount > 0 ? bred.plans.slice(0, noiseCount).map((p) => p.spec) : [];
      const { real, noise: scrambled, raw, tradingDays, flowTradingDays, markets: passed } = await this.pass(
        [...refresh.map((r) => r.spec), ...bred.plans.map((p) => p.spec)],
        noise
      );

      for (const r of refresh) {
        const summary = real.get(r.spec.id);
        if (!summary) continue;
        journal.setStrategyBacktest(r.id, summary);
        this.deps.bandit.seedFromBacktest(r.id, summary.outSample.avgR, summary.outSample.trades);
        report.evaluated++;
        // Its record too, so the console can show it without streaming again.
        const record = this.recordFrom(r.spec, raw.get(r.spec.id), passed, readsOrderFlow(r.spec) ? flowTradingDays : tradingDays);
        if (record) this.records.set(r.id, { at: clock.now(), projection: record });
      }
      if (refresh.length > 0) this.lastRefreshAt = clock.now();

      const tested = new Map<string, { summary: BacktestSummary; verdict: Verdict }>();
      for (const p of bred.plans) {
        const summary = real.get(p.spec.id);
        if (!summary) continue;
        const a = this.settle(p, summary);
        if (a.verdict) tested.set(p.spec.id, { summary, verdict: a.verdict });
        if (a.admitted) report.passed.push(p.spec.id);
      }
      report.repeats = bred.repeats;

      // Recorded apart from the experiments: they do not count toward the bar and are never admitted.
      const experiments = journal.experimentCount();
      for (const spec of noise) {
        const s = scrambled.get(spec.id);
        const x = tested.get(spec.id);
        if (!s || !x) continue;
        const v = judge(s, this.criteria, experiments, this.deps.minAvgHoldBars);
        journal.insertNoiseTest({
          specKey: specKey(spec),
          realT: x.summary.all.tStat,
          noiseT: s.all.tStat,
          realStage: x.verdict.stage,
          noiseStage: v.stage,
        });
      }

      // Only when the user has turned AI ideas on (AI_STRATEGY_IDEAS).
      // Ask the LLM for new ideas about once a day; it is the expensive path.
      // The wait is set by the attempt, not its result, so an empty or failed
      // reply cannot turn into a call on every cycle.
      if (this.deps.config.aiIdeas && clock.now() >= this.nextIdeationAt && this.deps.analyst && this.deps.aiAvailable()) {
        const ideas = await this.ideate(journal.listStrategies(), markets);
        this.nextIdeationAt =
          clock.now() + (ideas.proposed > 0 ? IDEATION_EVERY_MS : IDEATION_RETRY_MS);
        report.passed.push(...ideas.passed);
        report.llmProposed = ideas.proposed;
        report.llmRejected = ideas.rejected;
      }

      report.tested = journal.experimentCount() - before;
      Object.assign(report, this.review(journal.listStrategies()));

      // A variant admitted early in the cycle may have been replaced by a
      // stronger sibling later in it; report only what is still in play.
      report.passed = report.passed.filter((id) => {
        const status = journal.getStrategy(id)?.status;
        return status === "shadow" || status === "live";
      });

      const span = markets.length ? Math.max(...markets.map((m) => m.to)) - Math.min(...markets.map((m) => m.from)) : 0;
      log.info(
        `Research cycle ${this.cycle}: tested ${report.tested}, admitted ${report.passed.length}, promoted ${report.promoted.length}, demoted ${report.demoted.length}, retired ${report.retired.length}${report.repeats ? `, skipped ${report.repeats} repeat${report.repeats === 1 ? "" : "s"}` : ""}, over ${(span / (365.25 * 86_400_000)).toFixed(1)} years of history`
      );
    } catch (e) {
      report.skipped = `Failed: ${errorMessage(e)}`;
      log.error("Research cycle failed", { error: errorMessage(e) });
    } finally {
      this.passProgress = null;
      this.lastReport = report;
      this.end();
    }
    return report;
  }
}
