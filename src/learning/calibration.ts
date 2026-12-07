/**
 * Probability calibration for the classifier.
 *
 * Jev returns a probability, but a probability from a general-purpose model
 * is not automatically a win rate in this market. Calibration measures the
 * relationship from the system's own labeled outcomes and corrects for it.
 * It also answers the prior question honestly: does the classifier separate
 * winners from losers at all? If the AUC sits near 0.5 it does not, and the
 * system should not be leaning on it.
 */

export interface LabeledPoint {
  /** Raw classifier probability */
  p: number;
  /** Whether the hypothetical trade made money */
  win: boolean;
  /** Realized R, for expectancy by bucket */
  r: number;
}

export interface CalibrationBlock {
  lo: number;
  hi: number;
  /** Smoothed win rate for raw probabilities in [lo, hi] */
  value: number;
  n: number;
}

export interface CalibrationModel {
  n: number;
  baseRate: number;
  blocks: CalibrationBlock[];
  /** Area under the ROC curve; 0.5 means no discrimination */
  auc: number;
  /** Mean squared error of raw probabilities; lower is better */
  brierRaw: number;
  /** Mean squared error after calibration (in-sample) */
  brierCalibrated: number;
  avgWinR: number;
  avgLossR: number;
  /** Whether there is enough data, with enough signal, to rely on this */
  trusted: boolean;
}

const SMOOTHING = 8;

/**
 * Isotonic regression by pool-adjacent-violators, with each block's win rate
 * shrunk toward the base rate so small blocks cannot claim extreme values.
 */
export function fitCalibration(
  points: LabeledPoint[],
  minSamples: number
): CalibrationModel {
  const n = points.length;
  const wins = points.filter((p) => p.win);
  const losses = points.filter((p) => !p.win);
  const baseRate = n > 0 ? wins.length / n : 0.5;

  const avg = (xs: number[]) =>
    xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
  const avgWinR = avg(wins.map((p) => p.r));
  const avgLossR = avg(losses.map((p) => p.r));

  if (n === 0) {
    return {
      n,
      baseRate,
      blocks: [],
      auc: 0.5,
      brierRaw: 0,
      brierCalibrated: 0,
      avgWinR,
      avgLossR,
      trusted: false,
    };
  }

  const sorted = [...points].sort((a, b) => a.p - b.p);

  interface Pool {
    lo: number;
    hi: number;
    wins: number;
    n: number;
  }
  const merge = (a: Pool, b: Pool): Pool => ({
    lo: a.lo,
    hi: b.hi,
    wins: a.wins + b.wins,
    n: a.n + b.n,
  });

  // 1. Pool adjacent violators on the raw outcomes.
  let pools: Pool[] = [];
  for (const pt of sorted) {
    pools.push({ lo: pt.p, hi: pt.p, wins: pt.win ? 1 : 0, n: 1 });
    while (pools.length >= 2) {
      const b = pools[pools.length - 1] as Pool;
      const a = pools[pools.length - 2] as Pool;
      if (a.wins / a.n <= b.wins / b.n) break;
      pools.splice(pools.length - 2, 2, merge(a, b));
    }
  }

  // 2. Isotonic regression chases noise at the extremes, where it can carve
  //    out tiny pools with extreme rates. Fold small pools into a neighbor.
  //    Merging neighbors keeps the sequence monotonic.
  const minPool = Math.max(10, Math.round(n * 0.08));
  while (pools.length > 1) {
    const i = pools.findIndex((p) => p.n < minPool);
    if (i < 0) break;
    const left = pools[i - 1];
    const right = pools[i + 1];
    const intoLeft = right === undefined || (left !== undefined && left.n <= right.n);
    if (intoLeft && left) pools.splice(i - 1, 2, merge(left, pools[i] as Pool));
    else if (right) pools.splice(i, 2, merge(pools[i] as Pool, right));
  }

  // 3. Shrink each pool toward the base rate. Pools of different sizes shrink
  //    by different amounts, which can reorder them, so pool violators again
  //    on the shrunk values to restore monotonicity.
  interface Shrunk {
    lo: number;
    hi: number;
    value: number;
    n: number;
  }
  const shrunk: Shrunk[] = [];
  for (const p of pools) {
    shrunk.push({
      lo: p.lo,
      hi: p.hi,
      value: (p.wins + baseRate * SMOOTHING) / (p.n + SMOOTHING),
      n: p.n,
    });
    while (shrunk.length >= 2) {
      const b = shrunk[shrunk.length - 1] as Shrunk;
      const a = shrunk[shrunk.length - 2] as Shrunk;
      if (a.value <= b.value) break;
      shrunk.splice(shrunk.length - 2, 2, {
        lo: a.lo,
        hi: b.hi,
        value: (a.value * a.n + b.value * b.n) / (a.n + b.n),
        n: a.n + b.n,
      });
    }
  }
  const blocks: CalibrationBlock[] = shrunk;

  const model: CalibrationModel = {
    n,
    baseRate,
    blocks,
    auc: computeAuc(points),
    brierRaw: avg(points.map((p) => (p.p - (p.win ? 1 : 0)) ** 2)),
    brierCalibrated: 0,
    avgWinR,
    avgLossR,
    trusted: false,
  };
  model.brierCalibrated = avg(
    points.map((p) => (calibrate(model, p.p) - (p.win ? 1 : 0)) ** 2)
  );
  // Trust needs volume, both outcomes present, and real separation.
  model.trusted =
    n >= minSamples &&
    wins.length >= 10 &&
    losses.length >= 10 &&
    model.auc >= 0.55;
  return model;
}

/** Map a raw probability to a calibrated win rate, interpolating between blocks. */
export function calibrate(model: CalibrationModel, p: number): number {
  const b = model.blocks;
  if (b.length === 0) return p;
  const first = b[0] as CalibrationBlock;
  const last = b[b.length - 1] as CalibrationBlock;
  if (p <= first.lo) return first.value;
  if (p >= last.hi) return last.value;

  for (let i = 0; i < b.length; i++) {
    const cur = b[i] as CalibrationBlock;
    if (p >= cur.lo && p <= cur.hi) return cur.value;
    const next = b[i + 1];
    if (next && p > cur.hi && p < next.lo) {
      const w = (p - cur.hi) / (next.lo - cur.hi);
      return cur.value + w * (next.value - cur.value);
    }
  }
  return last.value;
}

/** Probability a random winner was scored above a random loser. */
export function computeAuc(points: LabeledPoint[]): number {
  const pos = points.filter((p) => p.win).length;
  const neg = points.length - pos;
  if (pos === 0 || neg === 0) return 0.5;

  const sorted = [...points].sort((a, b) => a.p - b.p);
  let rankSum = 0;
  let i = 0;
  while (i < sorted.length) {
    let j = i;
    while (j + 1 < sorted.length && (sorted[j + 1] as LabeledPoint).p === (sorted[i] as LabeledPoint).p) {
      j++;
    }
    const avgRank = (i + j) / 2 + 1; // ties share the average rank
    for (let k = i; k <= j; k++) {
      if ((sorted[k] as LabeledPoint).win) rankSum += avgRank;
    }
    i = j + 1;
  }
  return (rankSum - (pos * (pos + 1)) / 2) / (pos * neg);
}

/**
 * Expected value of taking a trade, in R, given a win probability. Uses the
 * realized average win and loss when known, since trailing stops and time
 * stops mean wins and losses are rarely exactly +target and -1.
 */
export function expectedR(
  pWin: number,
  targetR: number,
  model?: Pick<CalibrationModel, "avgWinR" | "avgLossR" | "n">
): number {
  const useRealized = model !== undefined && model.n >= 30;
  const win = useRealized && model.avgWinR > 0 ? Math.min(model.avgWinR, targetR) : targetR;
  const loss = useRealized && model.avgLossR < 0 ? model.avgLossR : -1.05;
  return pWin * win + (1 - pWin) * loss;
}

export interface ReliabilityBin {
  lo: number;
  hi: number;
  n: number;
  meanP: number;
  winRate: number;
  avgR: number;
}

/** Fixed-width bins for the dashboard's reliability chart. */
export function reliabilityBins(points: LabeledPoint[], bins = 10): ReliabilityBin[] {
  const out: ReliabilityBin[] = [];
  for (let i = 0; i < bins; i++) {
    const lo = i / bins;
    const hi = (i + 1) / bins;
    const inBin = points.filter(
      (p) => p.p >= lo && (i === bins - 1 ? p.p <= hi : p.p < hi)
    );
    if (inBin.length === 0) continue;
    out.push({
      lo,
      hi,
      n: inBin.length,
      meanP: inBin.reduce((a, p) => a + p.p, 0) / inBin.length,
      winRate: inBin.filter((p) => p.win).length / inBin.length,
      avgR: inBin.reduce((a, p) => a + p.r, 0) / inBin.length,
    });
  }
  return out;
}
