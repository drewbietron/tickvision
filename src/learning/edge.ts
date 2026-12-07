/**
 * How close the system is to an edge, in words the console can show.
 *
 * Real money follows one path. A strategy the lab finds must pass its
 * backtest to be forward-tested; a built-in seed or one of the owner's ideas
 * is forward-tested from the start. Either way it trades only once its
 * forward results on live data clear the promotion bar (see Lab.review).
 * This module reads where each strategy stands on that path, what stands
 * between it and the next step, and how close the search as a whole is.
 *
 * Nothing here decides anything. It reports the lab's own criteria and the
 * system's own graded outcomes; no threshold is invented for display.
 */

import type { Metrics } from "../backtest/metrics";
import type { ExperimentRow, StepOutcomes } from "../storage/journal";
import { evidenceAbove } from "./arena";
import {
  EXPERIMENT_STAGES,
  judge,
  requiredTStat,
  type BacktestSummary,
  type ExperimentStage,
  type LabCriteria,
  type Verdict,
} from "./lab";

const stageRank = (stage: string | null | undefined) =>
  EXPERIMENT_STAGES.findIndex((x) => x.key === stage);
export const stageLabel = (stage: string | null | undefined) =>
  EXPERIMENT_STAGES.find((x) => x.key === stage)?.label ?? "Not recorded";

/** "+0.12R", "−0.30R" */
export function fmtR(r: number): string {
  const v = Math.abs(r) < 0.005 ? 0 : r;
  return `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(2)}R`;
}
const pct = (p: number) => `${Math.round(p * 100)}%`;
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

// ---------------------------------------------------------------------------
// Strategies in play
// ---------------------------------------------------------------------------

export interface ContenderInput {
  id: string;
  name: string;
  origin: string;
  status: string;
  side: string;
  symbols: string[] | null;
  backtest: BacktestSummary | null;
  /** Forward outcomes over the window promotion reads */
  forward: { n: number; wins: number; sumR: number };
  /** Trading days the engine has watched since the strategy joined */
  forwardDays?: number;
  /** The bandit's belief that the strategy makes money */
  probPositive: number;
}

export interface Contender {
  id: string;
  name: string;
  origin: string;
  status: string;
  side: string;
  symbols: string[] | null;
  /** Its current backtest, judged by today's bar */
  backtest: {
    verdict: Verdict;
    trades: number;
    inSample: Pick<Metrics, "trades" | "avgR">;
    outSample: Pick<Metrics, "trades" | "avgR">;
    tStat: number;
  } | null;
  forward: { n: number; need: number; avgR: number | null; needAvgR: number; winRate: number | null };
  probPositive: number;
  needProb: number;
  /** Trading days until it has the forward outcomes it needs, at the pace it signals */
  eta: { tradingDays: number; basis: "forward" | "backtest" } | null;
  /** Promotion conditions met, of three: enough outcomes, average, probability */
  met: number;
  /** What stands between it and the next step */
  next: string;
}

/** Days of live signals before their pace is trusted over the backtest's */
const MIN_DAYS_FOR_PACE = 5;

/** How often a strategy produces a forward outcome, per trading day. */
export function signalPace(s: Pick<ContenderInput, "forward" | "forwardDays" | "backtest">): { perDay: number; basis: "forward" | "backtest" } | null {
  const days = s.forwardDays ?? 0;
  if (days >= MIN_DAYS_FOR_PACE && s.forward.n > 0) return { perDay: s.forward.n / days, basis: "forward" };
  const bt = s.backtest?.all.tradesPerDay ?? 0;
  if (bt > 0) return { perDay: bt, basis: "backtest" };
  if (s.forward.n > 0 && days > 0) return { perDay: s.forward.n / days, basis: "forward" };
  return null;
}

export function contenders(
  input: ContenderInput[],
  c: LabCriteria,
  experiments: number,
  minAvgHoldBars: number
): Contender[] {
  const out = input.map((s): Contender => {
    const n = s.forward.n;
    const avgR = n ? s.forward.sumR / n : null;
    const conds = [n >= c.promoteMinForward, avgR !== null && avgR >= c.promoteMinAvgR, s.probPositive >= c.promoteMinProbPositive];
    const met = conds.filter(Boolean).length;
    const pace = signalPace(s);
    const eta = pace ? { tradingDays: n >= c.promoteMinForward ? 0 : Math.ceil((c.promoteMinForward - n) / pace.perDay), basis: pace.basis } : null;

    let next: string;
    if (s.status === "live") {
      next = "Trading";
    } else if (s.status === "retired") {
      next = "Retired";
    } else if (met === 3) {
      next = "Meets the bar; promoted at the next research cycle if there is room";
    } else {
      const needs: string[] = [];
      if (!conds[0]) {
        const when = eta
          ? ` (about ${plural(eta.tradingDays, "trading day")} at ${eta.basis === "backtest" ? "its backtest's" : "its"} pace)`
          : n === 0
            ? " (it has not signaled yet)"
            : "";
        needs.push(`${plural(c.promoteMinForward - n, "more forward outcome")}${when}`);
      }
      if (!conds[1]) {
        needs.push(avgR === null ? `an average of ${fmtR(c.promoteMinAvgR)} or better` : `its average to rise from ${fmtR(avgR)} to ${fmtR(c.promoteMinAvgR)}`);
      }
      if (!conds[2]) needs.push(`its chance of being profitable to rise from ${pct(s.probPositive)} to ${pct(c.promoteMinProbPositive)}`);
      next = `Needs ${needs.length > 1 ? `${needs.slice(0, -1).join(", ")} and ${needs.at(-1)}` : needs[0]}`;
    }

    const bt = s.backtest;
    return {
      id: s.id,
      name: s.name,
      origin: s.origin,
      status: s.status,
      side: s.side,
      symbols: s.symbols,
      backtest: bt
        ? {
            verdict: judge(bt, c, experiments, minAvgHoldBars),
            trades: bt.all.trades,
            inSample: { trades: bt.inSample.trades, avgR: bt.inSample.avgR },
            outSample: { trades: bt.outSample.trades, avgR: bt.outSample.avgR },
            tStat: bt.all.tStat,
          }
        : null,
      forward: {
        n,
        need: c.promoteMinForward,
        avgR,
        needAvgR: c.promoteMinAvgR,
        winRate: n ? s.forward.wins / n : null,
      },
      probPositive: s.probPositive,
      needProb: c.promoteMinProbPositive,
      eta,
      met,
      next,
    };
  });
  // Nearest first by the system's own belief that it makes money, which
  // weighs how much evidence there is as well as what it says. A count of
  // conditions met would let one lucky outcome count as a good average.
  const rank = (x: Contender) => (x.status === "live" ? 2 : x.status === "retired" ? 0 : 1);
  return out.sort(
    (a, b) => rank(b) - rank(a) || b.probPositive - a.probPositive || b.forward.n - a.forward.n
  );
}

// ---------------------------------------------------------------------------
// The search
// ---------------------------------------------------------------------------

/** Stages that mean an idea made money on past data and got at least as far as unseen data. */
export const NEAR_MISS_STAGES: ExperimentStage[] = ["unseen_trades", "unseen_edge", "luck", "crowded"];

export interface NearMiss {
  t: number;
  strategyId: string;
  name: string;
  origin: string;
  model: string | null;
  symbol: string;
  stage: string;
  stageLabel: string;
  /** Why it stopped, as the lab wrote it */
  reason: string;
  /** How it differed from the strategy it was bred from */
  changes: string | null;
  inSample: { trades: number; avgR: number; profitFactor: number };
  outSample: { trades: number; avgR: number; profitFactor: number };
}

/**
 * The experiments that got furthest, the furthest first and, among equals,
 * the best on unseen data. Identical results are one idea tested twice and
 * are shown once.
 */
export function nearMisses(rows: ExperimentRow[], limit: number): NearMiss[] {
  const seen = new Set<string>();
  const out: NearMiss[] = [];
  for (const e of rows) {
    const is = e.inSample as Metrics | null;
    const oos = e.outSample as Metrics | null;
    if (!is || !oos || !e.stage) continue;
    const key = `${e.symbol}|${is.trades}|${is.avgR}|${oos.trades}|${oos.avgR}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const [reason, ...rest] = (e.notes ?? "").split(" | ");
    out.push({
      t: e.t,
      strategyId: e.strategyId,
      name: e.strategyName,
      origin: e.origin,
      model: e.model ?? null,
      symbol: e.symbol,
      stage: e.stage,
      stageLabel: stageLabel(e.stage),
      reason: reason ?? "",
      changes: rest.length ? rest.join(" | ") : null,
      inSample: { trades: is.trades, avgR: is.avgR, profitFactor: is.profitFactor },
      outSample: { trades: oos.trades, avgR: oos.avgR, profitFactor: oos.profitFactor },
    });
  }
  return out
    .sort((a, b) => stageRank(b.stage) - stageRank(a.stage) || b.outSample.avgR - a.outSample.avgR)
    .slice(0, limit);
}

export interface SearchStats {
  experiments: number;
  lastDay: number;
  passed: number;
  /** How many stopped at each stage, in the order the lab tests */
  stages: { key: ExperimentStage | "unknown"; label: string; n: number }[];
  /** Tested and passed, by where the idea came from */
  origins: { origin: string; tested: number; passed: number }[];
  requiredT: number;
  baseT: number;
}

export function searchStats(
  rows: { stage: string | null; origin: string; n: number }[],
  lastDay: number,
  c: LabCriteria
): SearchStats {
  const byStage = new Map<string, number>();
  const byOrigin = new Map<string, { tested: number; passed: number }>();
  let total = 0;
  for (const r of rows) {
    total += r.n;
    const key = r.stage && stageRank(r.stage) >= 0 ? r.stage : "unknown";
    byStage.set(key, (byStage.get(key) ?? 0) + r.n);
    const o = byOrigin.get(r.origin) ?? { tested: 0, passed: 0 };
    o.tested += r.n;
    if (r.stage === "passed") o.passed += r.n;
    byOrigin.set(r.origin, o);
  }
  const stages: SearchStats["stages"] = EXPERIMENT_STAGES.map((s) => ({ key: s.key, label: s.label, n: byStage.get(s.key) ?? 0 }));
  if (byStage.has("unknown")) stages.push({ key: "unknown", label: "Not recorded", n: byStage.get("unknown") ?? 0 });
  return {
    experiments: total,
    lastDay,
    passed: byStage.get("passed") ?? 0,
    stages,
    origins: [...byOrigin].map(([origin, v]) => ({ origin, ...v })).sort((a, b) => b.tested - a.tested),
    requiredT: requiredTStat(c.minTStat, total),
    baseT: c.minTStat,
  };
}

// ---------------------------------------------------------------------------
// The verdict
// ---------------------------------------------------------------------------

export type EdgeLevel = "trading" | "close" | "leads" | "none";

export interface EdgeSummary {
  level: EdgeLevel;
  headline: string;
  lines: string[];
}

const avg = (s: StepOutcomes) => (s.n ? s.sumR / s.n : 0);
const add = (a: StepOutcomes, b: StepOutcomes): StepOutcomes => ({
  n: a.n + b.n,
  wins: a.wins + b.wins,
  sumR: a.sumR + b.sumR,
  sumR2: a.sumR2 + b.sumR2,
});

/** Below this many cases an average is not worth a sentence. */
const MIN_CASES_TO_SAY = 30;
// ---------------------------------------------------------------------------
// The classifier
// ---------------------------------------------------------------------------

export type GateFinding = "picks_better" | "picks_worse" | "unclear" | "too_few";

export interface GateGrade {
  /** Graded opportunities it decided on, live and replayed */
  n: number;
  passed: number;
  /** Average outcome of what it passed, and of what it turned away */
  passedAvgR: number;
  turnedAwayAvgR: number;
  /** Odds that what it passes does better than what it turns away, and worse */
  evidenceBetter: number;
  evidenceWorse: number;
  /** Odds the finding needs, the same a change of model needs */
  evidence: number;
  finding: GateFinding;
}

/**
 * Does the classifier choose well? Not "does following it beat taking
 * everything": when every opportunity loses on average, a gate that passes
 * almost nothing wins that comparison by trading less. The question is
 * whether what it passes does better than what it turns away.
 *
 * Each case contributes r / (share passed) when passed and
 * -r / (share turned away) when not; their mean is exactly the difference
 * between the two averages. The odds come from the same mixture sequential
 * test that chooses models, so they stay honest however often the console
 * looks.
 */
export function gradeGate(
  cases: { pass: boolean; r: number }[],
  opts: { evidence: number; scale: number; minCases: number }
): GateGrade {
  const n = cases.length;
  const passed = cases.filter((c) => c.pass);
  const away = n - passed.length;
  const avgOf = (xs: { r: number }[]) => (xs.length ? xs.reduce((a, c) => a + c.r, 0) / xs.length : 0);
  const base = {
    n,
    passed: passed.length,
    passedAvgR: avgOf(passed),
    turnedAwayAvgR: avgOf(cases.filter((c) => !c.pass)),
    evidence: opts.evidence,
  };
  if (passed.length < opts.minCases || away < opts.minCases) {
    return { ...base, evidenceBetter: 1, evidenceWorse: 1, finding: "too_few" };
  }
  const share = passed.length / n;
  const xs = cases.map((c) => (c.pass ? c.r / share : -c.r / (1 - share)));
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(xs.reduce((a, x) => a + (x - mean) ** 2, 0) / (n - 1));
  const evidenceBetter = evidenceAbove(mean, sd, n, 0, opts.scale);
  const evidenceWorse = evidenceAbove(-mean, sd, n, 0, opts.scale);
  const finding: GateFinding =
    evidenceBetter >= opts.evidence ? "picks_better" : evidenceWorse >= opts.evidence ? "picks_worse" : "unclear";
  return { ...base, evidenceBetter, evidenceWorse, finding };
}

const odds = (x: number) => (x >= 1000 ? "over 1,000" : Math.round(x).toLocaleString("en-US"));

/** The classifier's grade in one sentence. */
export function gateSentence(g: GateGrade): string | null {
  switch (g.finding) {
    case "picks_better":
      return `What the classifier passes does better than what it turns away (${fmtR(g.passedAvgR)} against ${fmtR(g.turnedAwayAvgR)}), at odds of ${odds(g.evidenceBetter)} to 1.`;
    case "picks_worse":
      return `What the classifier passes does worse than what it turns away (${fmtR(g.passedAvgR)} against ${fmtR(g.turnedAwayAvgR)}), at odds of ${odds(g.evidenceWorse)} to 1: it is choosing against itself.`;
    case "unclear":
      return `The classifier's picks and the ones it turns away do not differ by more than chance yet (odds of ${g.evidence} to 1 are needed).`;
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Real prices against scrambled ones
// ---------------------------------------------------------------------------

export type NoiseFinding = "real_better" | "real_worse" | "unclear" | "too_few";

export interface NoiseComparison {
  /** Ideas tested on both */
  n: number;
  realMeanT: number;
  noiseMeanT: number;
  /** Share that made money on past data, on each */
  realProfitable: number;
  noiseProfitable: number;
  evidenceBetter: number;
  evidenceWorse: number;
  evidence: number;
  finding: NoiseFinding;
}

/**
 * Whether the lab's ideas find anything real: each idea's t-statistic on the
 * real prices against the same idea's on the same prices scrambled (see
 * src/market/scramble.ts). Paired, idea by idea, and judged by the same
 * mixture sequential test as models, so the odds hold however often it is
 * read.
 */
export function compareNoise(
  rows: { realT: number; noiseT: number; realStage: string; noiseStage: string }[],
  opts: { evidence: number; scale: number; minCases: number }
): NoiseComparison {
  const n = rows.length;
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  const pastHistory = (stage: string) => stageRank(stage) > stageRank("history_edge");
  const base = {
    n,
    realMeanT: mean(rows.map((r) => r.realT)),
    noiseMeanT: mean(rows.map((r) => r.noiseT)),
    realProfitable: n ? rows.filter((r) => pastHistory(r.realStage)).length / n : 0,
    noiseProfitable: n ? rows.filter((r) => pastHistory(r.noiseStage)).length / n : 0,
    evidence: opts.evidence,
  };
  if (n < opts.minCases) return { ...base, evidenceBetter: 1, evidenceWorse: 1, finding: "too_few" };
  const d = rows.map((r) => r.realT - r.noiseT);
  const m = mean(d);
  const sd = Math.sqrt(d.reduce((a, x) => a + (x - m) ** 2, 0) / (n - 1));
  const evidenceBetter = evidenceAbove(m, sd, n, 0, opts.scale);
  const evidenceWorse = evidenceAbove(-m, sd, n, 0, opts.scale);
  const finding: NoiseFinding =
    evidenceBetter >= opts.evidence ? "real_better" : evidenceWorse >= opts.evidence ? "real_worse" : "unclear";
  return { ...base, evidenceBetter, evidenceWorse, finding };
}

export function noiseSentence(c: NoiseComparison): string | null {
  const figures = `average t ${c.realMeanT.toFixed(2)} against ${c.noiseMeanT.toFixed(2)} over ${plural(c.n, "idea")}`;
  switch (c.finding) {
    case "real_better":
      return `The lab's ideas do better on the real prices than on the same prices scrambled (${figures}, odds ${odds(c.evidenceBetter)} to 1): it is finding real structure, if not yet enough to trade.`;
    case "real_worse":
      return `The lab's ideas do worse on the real prices than on the same prices scrambled (${figures}, odds ${odds(c.evidenceWorse)} to 1): they lean against how these markets actually move.`;
    case "unclear":
      return `The lab's ideas have not done measurably better on the real prices than on the same prices scrambled (${figures}): nothing it has tried shows structure beyond chance so far.`;
    default:
      return null;
  }
}

/**
 * The console's one-paragraph answer to "how close is it?". Every claim is
 * a count or an average the system measured. The level rises only on
 * forward results: a backtest that nearly passed is what a search this
 * large turns up by chance, so it is reported but never called a lead.
 *
 *   trading  a strategy is cleared for real money (production.ts)
 *   close    one is promoted but not cleared, or meets two of the three conditions for promotion
 *   leads    one is beating the promotion average over ten forward outcomes
 *   none     none of these
 */
export function summarize(input: {
  contenders: Contender[];
  nearMisses: NearMiss[];
  search: SearchStats;
  steps: {
    live: { found: StepOutcomes; passed: StepOutcomes };
    history: { found: StepOutcomes; passed: StepOutcomes };
  };
  gate?: GateGrade | null;
  noise?: NoiseComparison | null;
  /** Which promoted strategies clear the bar for real orders; left out, none does */
  production?: { id: string; cleared: boolean; reason: string }[];
}): EdgeSummary {
  const { search } = input;
  const verdictOf = (id: string) => input.production?.find((p) => p.id === id);
  const live = input.contenders.filter((c) => c.status === "live");
  const cleared = live.filter((c) => verdictOf(c.id)?.cleared);
  const promoted = live.filter((c) => !verdictOf(c.id)?.cleared);
  const testing = input.contenders.filter((c) => c.status === "shadow");
  const close = testing.filter((c) => c.met >= 2);
  const forwardLead = testing.find((c) => c.forward.n >= 10 && (c.forward.avgR ?? 0) >= c.forward.needAvgR);

  const lines: string[] = [];
  let level: EdgeLevel;
  let headline: string;
  const record = (c: Contender) =>
    `${c.name} has made ${fmtR(c.forward.avgR ?? 0)} a trade over ${plural(c.forward.n, "forward outcome")}, with a ${pct(c.probPositive)} chance it is profitable.`;

  if (cleared.length) {
    level = "trading";
    const best = cleared[0] as Contender;
    headline = `Cleared for real money: ${plural(cleared.length, "strategy", "strategies")}`;
    lines.push(record(best));
  } else if (promoted.length) {
    // Promotion reads recent outcomes only; real money also asks the full history.
    level = "close";
    const best = promoted[0] as Contender;
    headline = `Promoted, not cleared for real money: ${best.name}`;
    lines.push(`${record(best)} Real orders need more: ${verdictOf(best.id)?.reason ?? "it has not been judged against the bar for real money"}.`);
  } else if (close.length) {
    level = "close";
    const best = close[0] as Contender;
    headline = `Getting close: ${best.name}`;
    lines.push(`It meets ${best.met} of the 3 conditions for real money. ${best.next}.`);
  } else if (forwardLead) {
    level = "leads";
    headline = "No edge yet, but a lead on live data";
    lines.push(
      `${forwardLead.name} is averaging ${fmtR(forwardLead.forward.avgR ?? 0)} over ${plural(forwardLead.forward.n, "forward outcome")}. ${forwardLead.next}.`
    );
  } else {
    level = "none";
    headline = "No edge yet";
    // Past its backtest and waiting on live results is further than any miss.
    const passed = testing.filter((c) => c.backtest?.verdict.pass).sort((a, b) => b.forward.n - a.forward.n)[0];
    const furthest = input.nearMisses.find((m) => m.stage !== "crowded") ?? input.nearMisses[0];
    if (passed) {
      lines.push(
        `${passed.name} passed its backtest, ${fmtR(passed.backtest?.outSample.avgR ?? 0)} a trade on unseen data, and is forward-testing: ${passed.forward.n} of the ${passed.forward.need} live outcomes it needs so far.`
      );
    } else if (furthest) {
      lines.push(
        `The furthest any idea got: ${furthest.name}, ${fmtR(furthest.inSample.avgR)} a trade on past data and ${fmtR(furthest.outSample.avgR)} on unseen data, stopped at "${furthest.stageLabel.toLowerCase()}": ${furthest.reason}.`
      );
    }
  }

  // Where the search stands, and where ideas die.
  if (search.experiments > 0) {
    const failed = search.stages.filter((s) => s.key !== "passed" && s.n > 0).sort((a, b) => b.n - a.n)[0];
    const passed = search.passed ? `${search.passed.toLocaleString("en-US")} passed` : "none has passed";
    const most = failed ? ` Most stop at "${failed.label.toLowerCase()}" (${pct(failed.n / search.experiments)}).` : "";
    lines.push(
      `The lab has tested ${plural(search.experiments, "idea")}, ${search.lastDay.toLocaleString("en-US")} in the last day; ${passed}.${most}`
    );
  } else {
    lines.push("The lab has not tested anything yet.");
  }
  const scrambled = input.noise ? noiseSentence(input.noise) : null;
  if (scrambled) lines.push(scrambled);

  if (testing.length && level !== "close") {
    const furthest = [...testing].sort((a, b) => b.forward.n - a.forward.n)[0] as Contender;
    const far =
      furthest.forward.n >= furthest.forward.need
        ? `${furthest.name} has the most, ${furthest.forward.n}, averaging ${fmtR(furthest.forward.avgR ?? 0)}`
        : `the furthest along has ${furthest.forward.n} of the ${furthest.forward.need} outcomes needed`;
    lines.push(`${plural(testing.length, "strategy is", "strategies are")} forward-testing on live data; ${far}.`);
  }

  // Does the pipeline itself find anything, before any one strategy does?
  const found = add(input.steps.live.found, input.steps.history.found);
  const passedStep = add(input.steps.live.passed, input.steps.history.passed);
  if (found.n >= MIN_CASES_TO_SAY) {
    const picks =
      passedStep.n >= MIN_CASES_TO_SAY
        ? `; the ${passedStep.n.toLocaleString("en-US")} the classifier passed, ${fmtR(avg(passedStep))} each`
        : "";
    lines.push(
      `Taking every opportunity the scouts found would have made ${fmtR(avg(found))} each over ${plural(found.n, "case")}${picks}.`
    );
  }
  const gate = input.gate ? gateSentence(input.gate) : null;
  if (gate) lines.push(gate);

  return { level, headline, lines };
}
