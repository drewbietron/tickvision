/**
 * Similar-case retrieval.
 *
 * Jev is a one-shot decision model: it judges the state it is handed. The way
 * to make it learn from this system's own history is to put that history in
 * the state. For each new opportunity, the most similar past opportunities
 * (with their actual outcomes) are retrieved and attached as reference cases.
 */

import type { Features } from "../core/types";
import type { CandidateRow } from "../storage/journal";

/** What a past case needs to carry to be used as a reference. */
export type PastCase = Pick<
  CandidateRow,
  "t" | "symbol" | "features" | "regime" | "session" | "action" | "outcome" | "outcomeR" | "outcomeT"
>;

/** Features that describe a setup's character, each with a scale for distance. */
const DIMENSIONS: { name: string; scale: number }[] = [
  { name: "adx", scale: 15 },
  { name: "rsi", scale: 20 },
  { name: "atr_pctile", scale: 0.3 },
  { name: "rvol", scale: 1 },
  { name: "vwap_dist_atr", scale: 1.5 },
  { name: "zscore", scale: 1.5 },
  { name: "ema20_slope", scale: 0.5 },
  { name: "ret5_atr", scale: 1.5 },
  { name: "ret20_atr", scale: 3 },
  { name: "range_atr", scale: 1 },
  { name: "body_pct", scale: 0.4 },
  { name: "minute_of_day", scale: 180 },
];

export function featureDistance(a: Features, b: Features): number {
  let sum = 0;
  let used = 0;
  for (const d of DIMENSIONS) {
    const x = a[d.name];
    const y = b[d.name];
    if (x === undefined || y === undefined) continue;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const diff = (x - y) / d.scale;
    sum += diff * diff;
    used++;
  }
  return used === 0 ? Infinity : Math.sqrt(sum / used);
}

export interface SimilarCase {
  distance: number;
  outcome: "win" | "loss" | "timeout";
  r: number;
  regime: string | null;
  session: string | null;
  symbol: string;
  wasTraded: boolean;
  daysAgo: number;
}

export interface SimilarSummary {
  cases: SimilarCase[];
  n: number;
  wins: number;
  avgR: number;
}

/**
 * The `k` nearest labeled cases for the same strategy. Only cases resolved
 * before `now` are eligible, so nothing from the future can leak in.
 */
export function findSimilar(
  features: Features,
  history: PastCase[],
  now: number,
  k = 5,
  maxDistance = 1.5
): SimilarSummary {
  const cases = history
    .filter(
      (h) =>
        h.outcomeR !== null &&
        h.outcomeT !== null &&
        h.outcomeT < now &&
        (h.outcome === "win" || h.outcome === "loss" || h.outcome === "timeout")
    )
    .map((h) => ({
      distance: featureDistance(features, h.features),
      outcome: h.outcome as "win" | "loss" | "timeout",
      r: Number((h.outcomeR as number).toFixed(2)),
      regime: h.regime,
      session: h.session,
      symbol: h.symbol,
      wasTraded: h.action === "traded",
      daysAgo: Math.max(0, Math.round((now - h.t) / 86_400_000)),
    }))
    .filter((c) => c.distance <= maxDistance)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, k)
    .map((c) => ({ ...c, distance: Number(c.distance.toFixed(2)) }));

  const n = cases.length;
  return {
    cases,
    n,
    wins: cases.filter((c) => c.r > 0).length,
    avgR: n ? Number((cases.reduce((a, c) => a + c.r, 0) / n).toFixed(2)) : 0,
  };
}
