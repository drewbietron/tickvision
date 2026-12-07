/**
 * A strategy's record over the whole history: how often it would have
 * fired, what one contract would have made, and what the setups looked like.
 *
 * A strategy that passes every test has still to be worth running: a setup
 * that fired on three days in nine years cannot carry an account, however
 * well those three days went. The record says how often, for how much, with
 * what drawdown, year by year, and shows the last few setups bar by bar.
 * Dollars are for one contract of the instrument, and of its mini where it
 * has one, after the fees and the tick of slippage the backtest charges.
 */

import { BacktestRun, type BacktestOptions, type BacktestResult, type BacktestTrade } from "../backtest/engine";
import { computeMetrics } from "../backtest/metrics";
import { wholeOf } from "../core/instruments";
import type { SessionRules } from "../core/time";
import type { Bar, InstrumentSpec, Timeframe } from "../core/types";
import type { Journal } from "../storage/journal";
import type { StrategySpec } from "../strategies/dsl";
import { pushFrom, streamMarket, type MarketWindow } from "./lab";

const TF: Timeframe = "5m";
const DAY = 86_400_000;
/** Points an equity curve is thinned to */
const EQUITY_POINTS = 400;
/** Setups shown, newest first */
const SETUPS = 8;
/** Bars shown before an entry and after an exit */
const BARS_BEFORE = 24;
const BARS_AFTER = 8;

export interface ContractReturn {
  symbol: string;
  /** Markets left out of this figure, with why, e.g. "MBT has no permitted mini" */
  note?: string;
  /** Net dollars for one contract over the window */
  total: number;
  perTradingDay: number;
  perTrade: number;
  bestDay: number;
  worstDay: number;
  /** Deepest fall from a high point of the running total */
  maxDrawdown: number;
}

export interface ProjectionDay {
  day: string;
  trades: number;
  r: number;
  /** One contract of the instrument */
  usd: number;
}

export interface Setup {
  symbol: string;
  side: "long" | "short";
  entryT: number;
  exitT: number;
  entry: number;
  exit: number;
  stop: number;
  target: number;
  r: number;
  usd: number;
  reason: string;
  /** Bars from before the entry to after the exit */
  bars: Bar[];
}

export interface Projection {
  strategyId: string;
  name: string;
  side: "long" | "short";
  description: string;
  markets: string[];
  window: { from: number; to: number; years: number; tradingDays: number };
  frequency: {
    trades: number;
    /** Trading days on which it fired */
    days: number;
    perTradingDay: number;
    perWeek: number;
    perMonth: number;
    /** Longest stretch, in calendar days, without a trade */
    longestGapDays: number;
    lastTradeAt: number | null;
  };
  /** A plain warning when the setup is too rare to carry an account, else null */
  rare: string | null;
  returns: {
    avgR: number;
    totalR: number;
    winRate: number;
    profitFactor: number;
    maxDrawdownR: number;
    /** The instrument first, then its mini when it has one */
    perContract: ContractReturn[];
  };
  byYear: { year: number; trades: number; days: number; totalR: number; usd: number }[];
  byMonth: { month: string; trades: number; r: number; usd: number }[];
  /** Running totals after each trade, thinned */
  equity: { t: number; r: number; usd: number }[];
  days: { best: ProjectionDay[]; worst: ProjectionDay[]; recent: ProjectionDay[] };
  setups: Setup[];
}

/** Net dollars of one trade for one contract of `spec`: the ticks it made, less the round turn. */
export function usdFor(t: BacktestTrade, spec: InstrumentSpec): number {
  const dir = t.side === "long" ? 1 : -1;
  const ticks = ((t.exit - t.entry) * dir) / spec.tickSize;
  return Number((ticks * spec.tickValue - spec.feeRoundTurn).toFixed(2));
}

function contractReturn(trades: BacktestTrade[], spec: InstrumentSpec, tradingDays: number): ContractReturn {
  const byDay = new Map<string, number>();
  let total = 0;
  let peak = 0;
  let run = 0;
  let maxDrawdown = 0;
  for (const t of trades) {
    const usd = usdFor(t, spec);
    total += usd;
    run += usd;
    peak = Math.max(peak, run);
    maxDrawdown = Math.max(maxDrawdown, peak - run);
    byDay.set(t.tradingDay, (byDay.get(t.tradingDay) ?? 0) + usd);
  }
  const days = [...byDay.values()];
  return {
    // One contract is one size of the market, so the row is named by its root.
    symbol: spec.root,
    total: Number(total.toFixed(2)),
    perTradingDay: tradingDays > 0 ? Number((total / tradingDays).toFixed(2)) : 0,
    perTrade: trades.length ? Number((total / trades.length).toFixed(2)) : 0,
    bestDay: days.length ? Number(Math.max(...days).toFixed(2)) : 0,
    worstDay: days.length ? Number(Math.min(...days).toFixed(2)) : 0,
    maxDrawdown: Number(maxDrawdown.toFixed(2)),
  };
}

/** The projection from a strategy's trades, the instruments they were in, and the window. */
export function buildProjection(
  spec: StrategySpec,
  instruments: Map<string, InstrumentSpec>,
  results: Map<string, BacktestResult>,
  window: { from: number; to: number; tradingDays: number },
  barsAround: (symbol: string, from: number, to: number) => Bar[]
): Projection {
  const trades: BacktestTrade[] = [];
  for (const r of results.values()) trades.push(...r.trades);
  trades.sort((a, b) => a.entryT - b.entryT);
  const years = Math.max(window.to - window.from, 0) / (365.25 * DAY);
  const tradingDays = Math.max(window.tradingDays, 1);

  // The instrument a trade was in is its market's; dollars per contract of
  // each, and of the mini where there is one, summed over markets.
  const specOf = (symbol: string) => instruments.get(symbol) as InstrumentSpec;
  const usd = (t: BacktestTrade) => usdFor(t, specOf(t.symbol));

  const byDayMap = new Map<string, ProjectionDay>();
  for (const t of trades) {
    const d = byDayMap.get(t.tradingDay) ?? { day: t.tradingDay, trades: 0, r: 0, usd: 0 };
    d.trades++;
    d.r = Number((d.r + t.r).toFixed(4));
    d.usd = Number((d.usd + usd(t)).toFixed(2));
    byDayMap.set(t.tradingDay, d);
  }
  const byDay = [...byDayMap.values()].sort((a, b) => a.day.localeCompare(b.day));
  let longestGapDays = 0;
  for (let i = 1; i < byDay.length; i++) {
    const gap = (Date.parse(`${(byDay[i] as ProjectionDay).day}T12:00:00Z`) - Date.parse(`${(byDay[i - 1] as ProjectionDay).day}T12:00:00Z`)) / DAY;
    longestGapDays = Math.max(longestGapDays, Math.round(gap));
  }
  const perTradingDay = trades.length / tradingDays;
  const perMonth = perTradingDay * 21;

  let rare: string | null = null;
  if (trades.length === 0) rare = `Never fired in ${years.toFixed(1)} years of history`;
  else if (byDay.length <= 5) rare = `Fired on only ${byDay.length} day${byDay.length === 1 ? "" : "s"} in ${years.toFixed(1)} years: too rare to carry an account, whatever those days made`;
  else if (perMonth < 1) rare = `About one trade every ${(1 / perMonth).toFixed(1)} months: rare, with gaps of up to ${longestGapDays} days between trades`;

  const metrics = computeMetrics(trades);
  const markets = [...results.keys()].filter((s) => (results.get(s)?.bars ?? 0) > 0);
  const perContract: ContractReturn[] = [];
  const instrument = instruments.get(markets[0] ?? spec.symbols?.[0] ?? "");
  // One contract in each market the strategy trades: the instrument's, then the mini's.
  const summed = (pick: (s: InstrumentSpec) => InstrumentSpec | null, label: string): ContractReturn | null => {
    const parts = markets.map((m) => {
      const s = pick(specOf(m));
      return s ? contractReturn(trades.filter((t) => t.symbol === m).map((t) => ({ ...t })), s, tradingDays) : null;
    });
    if (parts.some((p) => p === null) || parts.length === 0) return null;
    const ps = parts as ContractReturn[];
    const total = ps.reduce((a, p) => a + p.total, 0);
    return {
      symbol: label,
      total: Number(total.toFixed(2)),
      perTradingDay: Number((total / tradingDays).toFixed(2)),
      perTrade: trades.length ? Number((total / trades.length).toFixed(2)) : 0,
      bestDay: Number(Math.max(...ps.map((p) => p.bestDay)).toFixed(2)),
      worstDay: Number(Math.min(...ps.map((p) => p.worstDay)).toFixed(2)),
      maxDrawdown: Number(Math.max(...ps.map((p) => p.maxDrawdown)).toFixed(2)),
    };
  };
  const own = summed((s) => s, markets.map((m) => specOf(m).root).join("+"));
  if (own) perContract.push(own);
  // One mini in each market that has one; markets without are named, not folded in.
  const withMini = markets.filter((m) => wholeOf(m) !== null);
  if (withMini.length > 0) {
    const parts = withMini.map((m) => contractReturn(trades.filter((t) => t.symbol === m), wholeOf(m) as InstrumentSpec, tradingDays));
    const total = parts.reduce((a, p) => a + p.total, 0);
    const left = markets.filter((m) => wholeOf(m) === null);
    perContract.push({
      symbol: withMini.map((m) => (wholeOf(m) as InstrumentSpec).root).join("+"),
      total: Number(total.toFixed(2)),
      perTradingDay: Number((total / tradingDays).toFixed(2)),
      perTrade: Number((total / Math.max(1, trades.filter((t) => withMini.includes(t.symbol)).length)).toFixed(2)),
      bestDay: Number(Math.max(...parts.map((p) => p.bestDay)).toFixed(2)),
      worstDay: Number(Math.min(...parts.map((p) => p.worstDay)).toFixed(2)),
      maxDrawdown: Number(Math.max(...parts.map((p) => p.maxDrawdown)).toFixed(2)),
      ...(left.length ? { note: `${left.map((m) => specOf(m).root).join(", ")} ${left.length === 1 ? "has" : "have"} no permitted mini` } : {}),
    });
  }

  const byYearMap = new Map<number, { year: number; trades: number; days: Set<string>; totalR: number; usd: number }>();
  const byMonthMap = new Map<string, { month: string; trades: number; r: number; usd: number }>();
  for (const t of trades) {
    const year = Number(t.tradingDay.slice(0, 4));
    const y = byYearMap.get(year) ?? { year, trades: 0, days: new Set<string>(), totalR: 0, usd: 0 };
    y.trades++;
    y.days.add(t.tradingDay);
    y.totalR += t.r;
    y.usd += usd(t);
    byYearMap.set(year, y);
    const month = t.tradingDay.slice(0, 7);
    const m = byMonthMap.get(month) ?? { month, trades: 0, r: 0, usd: 0 };
    m.trades++;
    m.r += t.r;
    m.usd += usd(t);
    byMonthMap.set(month, m);
  }

  const equity: Projection["equity"] = [];
  let r = 0;
  let u = 0;
  const step = Math.max(1, Math.ceil(trades.length / EQUITY_POINTS));
  trades.forEach((t, i) => {
    r += t.r;
    u += usd(t);
    if (i % step === 0 || i === trades.length - 1) equity.push({ t: t.exitT, r: Number(r.toFixed(3)), usd: Number(u.toFixed(2)) });
  });

  const setups: Setup[] = trades.slice(-SETUPS).reverse().map((t) => ({
    symbol: t.symbol,
    side: t.side,
    entryT: t.entryT,
    exitT: t.exitT,
    entry: t.entry,
    exit: t.exit,
    stop: t.initialStop,
    target: t.target,
    r: t.r,
    usd: usd(t),
    reason: t.reason,
    bars: barsAround(t.symbol, t.entryT - BARS_BEFORE * 300_000, t.exitT + BARS_AFTER * 300_000),
  }));

  const byUsd = [...byDay].sort((a, b) => b.usd - a.usd);
  return {
    strategyId: spec.id,
    name: spec.name,
    side: spec.side,
    description: spec.description ?? "",
    markets,
    window: { from: window.from, to: window.to, years: Number(years.toFixed(2)), tradingDays },
    frequency: {
      trades: trades.length,
      days: byDay.length,
      perTradingDay: Number(perTradingDay.toFixed(3)),
      perWeek: Number((perTradingDay * 5).toFixed(2)),
      perMonth: Number(perMonth.toFixed(2)),
      longestGapDays,
      lastTradeAt: trades.length ? (trades[trades.length - 1] as BacktestTrade).entryT : null,
    },
    rare,
    returns: {
      avgR: metrics.avgR,
      totalR: metrics.totalR,
      winRate: metrics.winRate,
      profitFactor: metrics.profitFactor,
      maxDrawdownR: metrics.maxDrawdownR,
      perContract,
    },
    byYear: [...byYearMap.values()]
      .sort((a, b) => a.year - b.year)
      .map((y) => ({ year: y.year, trades: y.trades, days: y.days.size, totalR: Number(y.totalR.toFixed(2)), usd: Number(y.usd.toFixed(2)) })),
    byMonth: [...byMonthMap.values()].sort((a, b) => a.month.localeCompare(b.month)).map((m) => ({ ...m, r: Number(m.r.toFixed(3)), usd: Number(m.usd.toFixed(2)) })),
    equity,
    days: { best: byUsd.slice(0, 5), worst: byUsd.slice(-5).reverse(), recent: byDay.slice(-10).reverse() },
    setups,
  };
}

/**
 * The record of one strategy over the given markets' windows, streamed a
 * month at a time like the lab's own tests. A few seconds for nine years.
 */
export async function projectStrategy(
  journal: Journal,
  spec: StrategySpec,
  markets: MarketWindow[],
  session: SessionRules,
  options: Partial<BacktestOptions>,
  /** Judge from here on only: a strategy that reads order flow, from when it was recorded */
  since = 0
): Promise<Projection> {
  const results = new Map<string, BacktestResult>();
  const instruments = new Map<string, InstrumentSpec>();
  const days = new Set<string>();
  let from = Infinity;
  let to = 0;
  for (const m of markets) {
    if (spec.symbols && !spec.symbols.includes(m.symbol)) continue;
    instruments.set(m.symbol, m.instrument);
    const run = new BacktestRun(spec, m.instrument, TF, options);
    for await (const chunk of streamMarket(journal, m, session)) {
      pushFrom(run, chunk, since, session);
      let lastDay = "";
      chunk.calendar.day.forEach((d, i) => {
        if (d !== lastDay && (chunk.bars[i] as Bar).t >= since) days.add(d);
        lastDay = d;
      });
    }
    results.set(m.symbol, run.finish());
    from = Math.min(from, Math.max(m.from, since));
    to = Math.max(to, m.to);
  }
  if (!Number.isFinite(from)) {
    from = 0;
    to = 0;
  }
  return buildProjection(
    spec,
    instruments,
    results,
    { from, to, tradingDays: days.size },
    (symbol, a, b) => {
      const inst = instruments.get(symbol);
      return inst ? journal.series(inst.symbol, TF, a, b, inst.tickSize) : [];
    }
  );
}
