/**
 * Performance metrics over a list of trade results expressed in R (multiples
 * of initial risk, net of fees).
 */

export interface Metrics {
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  avgR: number;
  medianR: number;
  totalR: number;
  avgWinR: number;
  avgLossR: number;
  /** Gross wins divided by gross losses; Infinity-free (capped) */
  profitFactor: number;
  maxDrawdownR: number;
  stdevR: number;
  /** t-statistic of mean R against zero */
  tStat: number;
  avgBarsHeld: number;
  tradingDays: number;
  tradesPerDay: number;
}

export const EMPTY_METRICS: Metrics = {
  trades: 0,
  wins: 0,
  losses: 0,
  winRate: 0,
  avgR: 0,
  medianR: 0,
  totalR: 0,
  avgWinR: 0,
  avgLossR: 0,
  profitFactor: 0,
  maxDrawdownR: 0,
  stdevR: 0,
  tStat: 0,
  avgBarsHeld: 0,
  tradingDays: 0,
  tradesPerDay: 0,
};

export interface TradeLike {
  r: number;
  barsHeld?: number;
  tradingDay?: string;
}

const round = (x: number, d = 3) => {
  const f = 10 ** d;
  return Math.round(x * f) / f;
};

export function computeMetrics(trades: TradeLike[]): Metrics {
  const n = trades.length;
  if (n === 0) return { ...EMPTY_METRICS };

  const rs = trades.map((t) => t.r);
  const wins = rs.filter((r) => r > 0);
  const losses = rs.filter((r) => r <= 0);
  const total = rs.reduce((a, b) => a + b, 0);
  const mean = total / n;
  const variance =
    n > 1 ? rs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (n - 1) : 0;
  const stdev = Math.sqrt(variance);

  const sorted = [...rs].sort((a, b) => a - b);
  const mid = Math.floor(n / 2);
  const median =
    n % 2 === 1
      ? (sorted[mid] as number)
      : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;

  let equity = 0;
  let peak = 0;
  let maxDd = 0;
  for (const r of rs) {
    equity += r;
    if (equity > peak) peak = equity;
    maxDd = Math.max(maxDd, peak - equity);
  }

  const grossWin = wins.reduce((a, b) => a + b, 0);
  const grossLoss = Math.abs(losses.reduce((a, b) => a + b, 0));
  const profitFactor =
    grossLoss > 0 ? Math.min(grossWin / grossLoss, 99) : grossWin > 0 ? 99 : 0;

  const days = new Set(trades.map((t) => t.tradingDay).filter(Boolean)).size;
  const bars = trades.map((t) => t.barsHeld ?? 0);

  return {
    trades: n,
    wins: wins.length,
    losses: losses.length,
    winRate: round(wins.length / n),
    avgR: round(mean),
    medianR: round(median),
    totalR: round(total),
    avgWinR: round(wins.length ? grossWin / wins.length : 0),
    avgLossR: round(losses.length ? -grossLoss / losses.length : 0),
    profitFactor: round(profitFactor),
    maxDrawdownR: round(maxDd),
    stdevR: round(stdev),
    tStat: round(stdev > 0 ? mean / (stdev / Math.sqrt(n)) : 0),
    avgBarsHeld: round(bars.reduce((a, b) => a + b, 0) / n, 1),
    tradingDays: days,
    tradesPerDay: round(days > 0 ? n / days : 0, 2),
  };
}

/** Group trades by a key and compute metrics per group. */
export function metricsBy<T extends TradeLike>(
  trades: T[],
  key: (t: T) => string
): Record<string, Metrics> {
  const groups = new Map<string, T[]>();
  for (const t of trades) {
    const k = key(t);
    const list = groups.get(k);
    if (list) list.push(t);
    else groups.set(k, [t]);
  }
  const out: Record<string, Metrics> = {};
  for (const [k, list] of groups) out[k] = computeMetrics(list);
  return out;
}
