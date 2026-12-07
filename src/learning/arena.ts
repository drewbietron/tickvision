/**
 * Model arena: which model to use is measured, not chosen.
 *
 * Every opportunity is followed to its outcome whether or not it was traded.
 * So each model can be asked the same question about the same opportunity
 * and graded on the same result. The current champion's answer is the one
 * acted on; the others answer in the background.
 *
 * Because all models face identical cases, they are compared in pairs, case
 * by case. Two models that mostly agree differ only on the cases where they
 * disagree, which is where the comparison gets its power.
 *
 * The rule: use the least expensive model that is statistically as good as
 * the best one, and change only on evidence.
 *
 * The evidence is re-examined every few cases, which rules out an ordinary
 * significance test: checking a fixed threshold repeatedly will eventually
 * cross it by chance. Comparisons here use a mixture sequential probability
 * ratio test, whose error rate holds however often it is checked.
 *
 * Roles:
 *   entry     take or skip a trade. Worth the outcome if taken, else nothing.
 *   review    hold or exit an open trade. An exit is worth the result at
 *             that moment minus what holding would have returned.
 *   ideation  propose strategies. Graded by how many survive testing. Only
 *             one model is asked each day, so this one is a true bandit.
 */

import type { Clock } from "../core/clock";
import { gaussian, type Rng } from "../core/random";
import { KvStore, type Db } from "../storage/db";
import { normalCdf } from "./bandit";

export type ArenaRole = "entry" | "review";
export type CaseKind = "live" | "history";

export interface ArenaOptions {
  /** Graded cases a model needs before it can be judged */
  minSamples: number;
  /** Graded cases in common needed to call two models equally good */
  equalSamples: number;
  /**
   * Strength of evidence required to act, as odds. At 8 to 1, the chance of
   * ever acting on a difference that is not there is at most 1 in 8, no
   * matter how many times the evidence is checked.
   */
  evidence: number;
  /** How much worse, in R per decision, a cheaper model may be and still count as equal */
  marginR: number;
  /**
   * The size of difference the test is tuned to find, as a fraction of the
   * spread between two models' results. Smaller finds small differences
   * sooner and large ones later.
   */
  effectScale: number;
  /** Share of cases a benched model is still asked about, so it can come back */
  benchSampleRate: number;
  /** Graded cases that must pass between champion changes */
  cooldownCases: number;
  /** Dollars that 1R represents, for expressing a model's cost in R */
  riskUsd: number;
}

export const DEFAULT_ARENA_OPTIONS: ArenaOptions = {
  minSamples: 40,
  equalSamples: 80,
  evidence: 8,
  marginR: 0.05,
  effectScale: 0.15,
  benchSampleRate: 0.2,
  cooldownCases: 20,
  riskUsd: 120,
};

export interface DecisionRecord {
  role: ArenaRole;
  model: string;
  caseKind: CaseKind;
  caseId: number;
  /** Tells apart successive questions about one case, such as repeated reviews */
  seq?: number;
  t: number;
  /** entry: take | skip.  review: hold | tighten | exit */
  decision: string;
  confidence?: number | null;
  detail?: string | null;
  /** review: the open result in R when the question was asked */
  baselineR?: number | null;
  costUsd: number;
  latencyMs: number;
  /** Whether this was the answer the engine acted on */
  acted: boolean;
  /** Set when the outcome is already known, as in a replay */
  outcomeR?: number | null;
}

export type ModelStatus = "champion" | "challenger" | "benched";

export interface Comparison {
  /** Cases both models were graded on */
  n: number;
  /** Mean of (a minus b), in R per decision, after cost */
  diff: number;
  sd: number;
  /** Share of shared cases on which the two gave different answers */
  disagreement: number;
  /** Chance a is better than b, judged on these cases alone. For display. */
  pBetter: number;
  /** Odds in favor of a being better than b */
  evidenceBetter: number;
  /** Odds in favor of a being no worse than b by more than the margin */
  evidenceNotWorse: number;
}

/** A model against a rule that needs no model at all. */
export interface RuleComparison {
  n: number;
  /** Mean of (model minus rule), in R per decision, after the model's cost */
  diff: number;
  /** Odds in favor of the model being better than the rule */
  evidenceBetter: number;
  /** Odds in favor of the rule being better than the model */
  evidenceWorse: number;
}

export interface ModelStats {
  model: string;
  status: ModelStatus;
  graded: number;
  live: number;
  history: number;
  pending: number;
  /** Times it said take (entry) or exit (review) */
  acts: number;
  actRate: number;
  /** Average outcome of the opportunities it acted on */
  avgActR: number | null;
  /** Average worth of following it, in R per decision */
  value: number;
  /** The same, after the model's own cost */
  netValue: number;
  /** 80% interval for `value` */
  interval: [number, number];
  /** entry: what taking every opportunity it saw would have returned */
  baseline: number;
  avgCostUsd: number;
  avgLatencyMs: number;
  vsChampion: Comparison | null;
  /**
   * entry: the model against taking every opportunity and against taking
   * none. A model that beats neither is not earning its place.
   */
  vsRules: { takeAll: RuleComparison; takeNone: RuleComparison } | null;
}

export interface ChampionChange {
  role: ArenaRole;
  from: string;
  to: string;
  reason: string;
}

interface RoleState {
  champion: string;
  since: number;
  reason: string;
  /** Champion's graded count when it took over, for the cooldown */
  gradedAtSwitch: number;
  benched: string[];
}

interface Row {
  model: string;
  case_kind: CaseKind;
  case_id: number;
  seq: number;
  decision: string;
  cost: number;
  latency_ms: number;
  outcome_r: number | null;
  value_r: number | null;
}

const ACT: Record<ArenaRole, string> = { entry: "take", review: "exit" };

/** What following a decision was worth, in R. */
export function valueOf(
  role: ArenaRole,
  decision: string,
  outcomeR: number,
  baselineR: number | null
): number {
  if (role === "entry") return decision === "take" ? outcomeR : 0;
  // Exiting locks in the result at that moment; holding gets the outcome.
  return decision === "exit" ? (baselineR ?? 0) - outcomeR : 0;
}

const Z80 = 1.2816;

function meanSd(xs: number[]): { mean: number; sd: number } {
  const n = xs.length;
  if (n === 0) return { mean: 0, sd: 0 };
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  if (n < 2) return { mean, sd: 0 };
  const v = xs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (n - 1);
  return { mean, sd: Math.sqrt(v) };
}

/** P(true mean > threshold) for a sample mean, by normal approximation. */
function pAbove(mean: number, sd: number, n: number, threshold: number): number {
  if (n === 0) return 0.5;
  if (sd === 0) return mean > threshold ? 1 : mean < threshold ? 0 : 0.5;
  return normalCdf((mean - threshold) / (sd / Math.sqrt(n)));
}

/**
 * Smallest standard deviation assumed for a set of differences. Two models
 * that have agreed on every case so far have zero observed spread, which
 * would otherwise make any difference at all, even a fraction of a cent in
 * cost, look like certainty.
 */
const SD_FLOOR_R = 0.05;
const MAX_EVIDENCE = 1e6;

/**
 * Odds that the true mean exceeds `threshold`, by the mixture sequential
 * probability ratio test. Unlike a p-value, this may be checked after every
 * observation: the chance it ever reaches k when the true mean is at or
 * below the threshold is at most 1 in k.
 *
 * `scale` sets the size of difference the test is most sensitive to, as a
 * fraction of the standard deviation. In practice the odds reach 8 when the
 * mean is about 2.8 standard errors past the threshold, against 1.6 for a
 * one-off test at 95%: that gap is the price of being allowed to keep looking.
 */
export function evidenceAbove(
  mean: number,
  sd: number,
  n: number,
  threshold: number,
  scale: number
): number {
  if (n < 2) return 1;
  const x = mean - threshold;
  const s2 = Math.max(sd, SD_FLOOR_R) ** 2;
  const t2 = scale * scale * s2;
  const v = s2 + n * t2;
  const ratio = Math.sqrt(s2 / v) * Math.exp((n * n * t2 * x * x) / (2 * s2 * v));
  if (x > 0) return Math.min(ratio, MAX_EVIDENCE);
  // The statistic is two-sided. A mean on the wrong side of the threshold is
  // never evidence for the claim: weakly against it when close, strongly
  // against it when far.
  return Math.min(ratio, 1 / Math.max(ratio, 1e-12));
}

/** Gamma(shape, 1) by Marsaglia and Tsang. */
function sampleGamma(shape: number, rng: Rng): number {
  if (shape < 1) return sampleGamma(shape + 1, rng) * Math.max(rng(), 1e-12) ** (1 / shape);
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    const x = gaussian(rng);
    const v = (1 + c * x) ** 3;
    if (v <= 0) continue;
    const u = Math.max(rng(), 1e-12);
    if (Math.log(u) < 0.5 * x * x + d - d * v + d * Math.log(v)) return d * v;
  }
}

export function sampleBeta(a: number, b: number, rng: Rng): number {
  const x = sampleGamma(a, rng);
  const y = sampleGamma(b, rng);
  return x / (x + y);
}

export interface IdeationStats {
  model: string;
  /** Strategies it proposed */
  proposals: number;
  /** Proposals that were not valid strategies */
  invalid: number;
  /** Proposals that passed testing and entered shadow trading */
  admitted: number;
  admitRate: number;
  calls: number;
  avgCostUsd: number;
}

export class ModelArena {
  private opts: ArenaOptions;
  private kv: KvStore;

  constructor(
    private db: Db,
    private clock: Clock,
    private contenders: Record<ArenaRole, string[]>,
    opts: Partial<ArenaOptions> = {}
  ) {
    this.opts = { ...DEFAULT_ARENA_OPTIONS, ...opts };
    this.kv = new KvStore(db, () => clock.now());
  }

  // -- state ----------------------------------------------------------------

  private state(role: ArenaRole): RoleState {
    const saved = this.kv.get<RoleState>(`arena:${role}`);
    const models = this.contenders[role];
    // A champion removed from the configuration cannot stay champion.
    if (saved && models.includes(saved.champion)) {
      return { ...saved, benched: saved.benched.filter((m) => models.includes(m)) };
    }
    return {
      champion: models[0] ?? "",
      since: this.clock.now(),
      reason: "Configured starting point. Not yet measured.",
      gradedAtSwitch: 0,
      benched: [],
    };
  }

  private save(role: ArenaRole, state: RoleState): void {
    this.kv.set(`arena:${role}`, state);
  }

  models(role: ArenaRole): string[] {
    return [...this.contenders[role]];
  }

  champion(role: ArenaRole): string {
    return this.state(role).champion;
  }

  championInfo(role: ArenaRole): { model: string; since: number; reason: string; measured: boolean } {
    const s = this.state(role);
    const graded = this.gradedCount(role, s.champion);
    const measured = graded >= this.opts.minSamples;
    const others = this.contenders[role].length - 1;

    // A model still in place after being measured is there on the evidence,
    // and should say so, even though nothing changed.
    let reason = s.reason;
    if (s.gradedAtSwitch === 0) {
      reason = !measured
        ? `In use because it was configured, not because it was measured. ${graded} of the ${this.opts.minSamples} graded decisions needed are in.`
        : others === 0
          ? `The only model configured for this job. ${graded} of its decisions have been graded.`
          : `Kept after measurement. Over ${graded} graded decisions, none of the ${others} other model${others === 1 ? "" : "s"} was shown to decide better, or to decide as well for less.`;
    }
    return { model: s.champion, since: s.since, reason, measured };
  }

  status(role: ArenaRole, model: string): ModelStatus {
    const s = this.state(role);
    if (model === s.champion) return "champion";
    return s.benched.includes(model) ? "benched" : "challenger";
  }

  /** Whether to put this case to this model. Benched models are sampled. */
  shouldAsk(role: ArenaRole, model: string, rng: Rng): boolean {
    const status = this.status(role, model);
    if (status === "benched") return rng() < this.opts.benchSampleRate;
    return true;
  }

  /**
   * The model to fall back on when the champion cannot answer: the best of
   * those measured, or, until any has been, the next in configured order.
   * `unavailable` names models known to be down.
   */
  runnerUp(role: ArenaRole, unavailable: string[] = []): string | null {
    const champ = this.champion(role);
    const others = this.stats(role).filter(
      (s) => s.model !== champ && s.status !== "benched" && !unavailable.includes(s.model)
    );
    const measured = others
      .filter((s) => s.graded >= this.opts.minSamples)
      .sort((a, b) => b.netValue - a.netValue)[0];
    return (measured ?? others[0])?.model ?? null;
  }

  // -- recording and grading ------------------------------------------------

  record(d: DecisionRecord): void {
    const graded = d.outcomeR !== undefined && d.outcomeR !== null;
    const value = graded
      ? valueOf(d.role, d.decision, d.outcomeR as number, d.baselineR ?? null)
      : null;
    this.db
      .query(
        `INSERT INTO model_decisions
          (t, role, model, case_kind, case_id, seq, decision, confidence, detail, baseline_r,
           cost, latency_ms, acted, outcome_r, value_r, graded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(role, model, case_kind, case_id, seq) DO NOTHING`
      )
      .run(
        d.t,
        d.role,
        d.model,
        d.caseKind,
        d.caseId,
        d.seq ?? 0,
        d.decision,
        d.confidence ?? null,
        d.detail ?? null,
        d.baselineR ?? null,
        d.costUsd,
        d.latencyMs,
        d.acted ? 1 : 0,
        graded ? (d.outcomeR as number) : null,
        value,
        graded ? d.t : null
      );
  }

  /** Grade every decision waiting on this case. Returns how many were graded. */
  grade(role: ArenaRole, caseKind: CaseKind, caseId: number, outcomeR: number): number {
    if (!Number.isFinite(outcomeR)) return 0;
    const pending = this.db
      .query<{ id: number; decision: string; baseline_r: number | null }, [string, string, number]>(
        `SELECT id, decision, baseline_r FROM model_decisions
         WHERE role = ? AND case_kind = ? AND case_id = ? AND value_r IS NULL`
      )
      .all(role, caseKind, caseId);
    const update = this.db.query(
      "UPDATE model_decisions SET outcome_r = ?, value_r = ?, graded_at = ? WHERE id = ?"
    );
    for (const p of pending) {
      update.run(
        outcomeR,
        valueOf(role, p.decision, outcomeR, p.baseline_r),
        this.clock.now(),
        p.id
      );
    }
    return pending.length;
  }

  has(role: ArenaRole, model: string, caseKind: CaseKind, caseId: number, seq = 0): boolean {
    return (
      this.db
        .query<{ n: number }, [string, string, string, number, number]>(
          `SELECT COUNT(*) AS n FROM model_decisions
           WHERE role = ? AND model = ? AND case_kind = ? AND case_id = ? AND seq = ?`
        )
        .get(role, model, caseKind, caseId, seq)?.n !== 0
    );
  }

  private gradedCount(role: ArenaRole, model: string): number {
    return (
      this.db
        .query<{ n: number }, [string, string]>(
          "SELECT COUNT(*) AS n FROM model_decisions WHERE role = ? AND model = ? AND value_r IS NOT NULL"
        )
        .get(role, model)?.n ?? 0
    );
  }

  private rows(role: ArenaRole): Row[] {
    return this.db
      .query<Row, [string]>(
        `SELECT model, case_kind, case_id, seq, decision, cost, latency_ms, outcome_r, value_r
         FROM model_decisions WHERE role = ?`
      )
      .all(role);
  }

  // -- comparison -----------------------------------------------------------

  private net(r: Row): number {
    return (r.value_r as number) - r.cost / this.opts.riskUsd;
  }

  private compareRows(a: Row[], b: Row[]): Comparison {
    const key = (r: Row) => `${r.case_kind}:${r.case_id}:${r.seq}`;
    const other = new Map(b.filter((r) => r.value_r !== null).map((r) => [key(r), r]));
    const diffs: number[] = [];
    let differed = 0;
    for (const r of a) {
      if (r.value_r === null) continue;
      const o = other.get(key(r));
      if (!o) continue;
      diffs.push(this.net(r) - this.net(o));
      if (o.decision !== r.decision) differed++;
    }
    const { mean, sd } = meanSd(diffs);
    const n = diffs.length;
    const { marginR, effectScale } = this.opts;
    return {
      n,
      diff: mean,
      sd,
      disagreement: n ? differed / n : 0,
      pBetter: pAbove(mean, sd, n, 0),
      evidenceBetter: evidenceAbove(mean, sd, n, 0, effectScale),
      evidenceNotWorse: evidenceAbove(mean, sd, n, -marginR, effectScale),
    };
  }

  /** Compare a model with a fixed rule applied to the same cases. */
  private againstRule(rows: Row[], rule: (outcomeR: number) => number): RuleComparison {
    const diffs = rows
      .filter((r) => r.value_r !== null && r.outcome_r !== null)
      .map((r) => this.net(r) - rule(r.outcome_r as number));
    const { mean, sd } = meanSd(diffs);
    const n = diffs.length;
    const scale = this.opts.effectScale;
    return {
      n,
      diff: mean,
      evidenceBetter: evidenceAbove(mean, sd, n, 0, scale),
      evidenceWorse: evidenceAbove(-mean, sd, n, 0, scale),
    };
  }

  /** Compare two models on the cases both have been graded on. */
  compare(role: ArenaRole, a: string, b: string): Comparison {
    const rows = this.rows(role);
    return this.compareRows(
      rows.filter((r) => r.model === a),
      rows.filter((r) => r.model === b)
    );
  }

  stats(role: ArenaRole): ModelStats[] {
    return this.statsFrom(role, this.rows(role), this.state(role));
  }

  private statsFrom(role: ArenaRole, rows: Row[], state: RoleState): ModelStats[] {
    const champ = state.champion;
    const byModel = new Map<string, Row[]>();
    for (const r of rows) {
      const list = byModel.get(r.model);
      if (list) list.push(r);
      else byModel.set(r.model, [r]);
    }
    const champRows = byModel.get(champ) ?? [];
    const act = ACT[role];

    return this.contenders[role].map((model) => {
      const mine = byModel.get(model) ?? [];
      const graded = mine.filter((r) => r.value_r !== null);
      const acted = graded.filter((r) => r.decision === act);
      const values = graded.map((r) => r.value_r as number);
      const { mean, sd } = meanSd(values);
      const n = graded.length;
      const half = n > 1 ? (Z80 * sd) / Math.sqrt(n) : 0;
      const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
      const avgCost = avg(mine.map((r) => r.cost));

      return {
        model,
        status:
          model === champ
            ? ("champion" as const)
            : state.benched.includes(model)
              ? ("benched" as const)
              : ("challenger" as const),
        graded: n,
        live: graded.filter((r) => r.case_kind === "live").length,
        history: graded.filter((r) => r.case_kind === "history").length,
        pending: mine.length - n,
        acts: acted.length,
        actRate: n ? acted.length / n : 0,
        avgActR: acted.length ? avg(acted.map((r) => r.outcome_r as number)) : null,
        value: mean,
        netValue: mean - avgCost / this.opts.riskUsd,
        interval: [mean - half, mean + half],
        baseline: role === "entry" ? avg(graded.map((r) => r.outcome_r as number)) : 0,
        avgCostUsd: avgCost,
        avgLatencyMs: Math.round(avg(mine.filter((r) => r.latency_ms > 0).map((r) => r.latency_ms))),
        vsChampion: model === champ ? null : this.compareRows(mine, champRows),
        vsRules:
          role === "entry"
            ? {
                takeAll: this.againstRule(mine, (outcomeR) => outcomeR),
                takeNone: this.againstRule(mine, () => 0),
              }
            : null,
      };
    });
  }

  // -- selection ------------------------------------------------------------

  /**
   * Re-examine the evidence and change champion if it warrants. Returns the
   * change, or null when the champion stands.
   */
  review(role: ArenaRole): ChampionChange | null {
    const o = this.opts;
    const state = this.state(role);
    const champ = state.champion;
    const rows = this.rows(role);
    const byModel = new Map<string, Row[]>();
    for (const row of rows) {
      const list = byModel.get(row.model);
      if (list) list.push(row);
      else byModel.set(row.model, [row]);
    }
    const of = (m: string) => byModel.get(m) ?? [];
    const stats = this.statsFrom(role, rows, state);
    const stat = (m: string) => stats.find((s) => s.model === m) as ModelStats;

    this.updateBench(role, state, stats, of);

    const eligible = stats.filter((s) => s.graded >= o.minSamples);
    // The champion must itself be measured before it can be compared.
    if (!eligible.some((s) => s.model === champ)) return null;
    if (stat(champ).graded - state.gradedAtSwitch < o.cooldownCases && state.gradedAtSwitch > 0) {
      return null;
    }

    const best = [...eligible].sort((a, b) => b.netValue - a.netValue)[0] as ModelStats;
    const bestVsChamp = this.compareRows(of(best.model), of(champ));
    const championIsWorse =
      best.model !== champ &&
      bestVsChamp.n >= o.minSamples &&
      bestVsChamp.evidenceBetter >= o.evidence;

    // Models shown to be as good as the best, within the margin. Measuring
    // against the best, not the champion, is what stops quality eroding one
    // small step at a time.
    const asGood = eligible.filter((s) => {
      if (s.model === best.model) return true;
      const c = this.compareRows(of(s.model), of(best.model));
      return c.n >= o.equalSamples && c.evidenceNotWorse >= o.evidence;
    });
    const pick = [...asGood].sort(
      (a, b) => a.avgCostUsd - b.avgCostUsd || b.netValue - a.netValue
    )[0] as ModelStats;
    if (pick.model === champ) return null;

    const odds = (x: number) => (x >= 1000 ? "over 1,000" : String(Math.round(x)));
    const r = (x: number) => `${x >= 0 ? "+" : "-"}${Math.abs(x).toFixed(3)}R`;
    const usd = (x: number) => `$${x.toFixed(4)}`;
    let reason: string | null = null;

    if (championIsWorse) {
      const lead = `${best.model} was worth ${bestVsChamp.diff.toFixed(3)}R more per decision than ${champ} over ${bestVsChamp.n} shared cases. The evidence favors it ${odds(bestVsChamp.evidenceBetter)} to 1.`;
      reason =
        pick.model === best.model
          ? lead
          : `${lead} ${pick.model} matched it at lower cost (${usd(pick.avgCostUsd)} against ${usd(best.avgCostUsd)} a decision).`;
    } else if (
      asGood.some((s) => s.model === champ) &&
      pick.avgCostUsd < stat(champ).avgCostUsd * 0.9
    ) {
      const c = this.compareRows(of(pick.model), of(champ));
      reason = `${pick.model} decided as well as ${champ} over ${c.n} shared cases (difference ${r(c.diff)} per decision) at ${usd(pick.avgCostUsd)} a decision against ${usd(stat(champ).avgCostUsd)}.`;
    }
    if (!reason) return null;

    const next: RoleState = {
      champion: pick.model,
      since: this.clock.now(),
      reason,
      gradedAtSwitch: pick.graded,
      benched: state.benched.filter((m) => m !== pick.model),
    };
    this.save(role, next);
    this.db
      .query(
        "INSERT INTO model_changes (t, role, from_model, to_model, reason) VALUES (?, ?, ?, ?, ?)"
      )
      .run(this.clock.now(), role, champ, pick.model, reason);
    return { role, from: champ, to: pick.model, reason };
  }

  /** Stop paying to ask models that are clearly behind; let recovered ones back in. */
  private updateBench(
    role: ArenaRole,
    state: RoleState,
    stats: ModelStats[],
    of: (model: string) => Row[]
  ): void {
    const o = this.opts;
    const eligible = stats.filter((s) => s.graded >= o.minSamples);
    if (eligible.length < 2) return;
    const best = [...eligible].sort((a, b) => b.netValue - a.netValue)[0] as ModelStats;
    const bestRows = of(best.model);

    const benched = new Set(state.benched);
    for (const s of stats) {
      if (s.model === state.champion || s.model === best.model) {
        benched.delete(s.model);
        continue;
      }
      // Evidence that the best model beats this one.
      const c = this.compareRows(bestRows, of(s.model));
      if (c.n >= o.minSamples * 1.5 && c.evidenceBetter >= o.evidence) benched.add(s.model);
      else if (benched.has(s.model) && c.evidenceBetter < o.evidence / 3) benched.delete(s.model);
    }

    const next = [...benched].sort();
    if (next.join() !== [...state.benched].sort().join()) {
      state.benched = next;
      this.save(role, { ...this.state(role), benched: next });
    }
  }

  changes(limit = 50): { t: number; role: string; from: string | null; to: string; reason: string }[] {
    return this.db
      .query<
        { t: number; role: string; from_model: string | null; to_model: string; reason: string },
        [number]
      >("SELECT t, role, from_model, to_model, reason FROM model_changes ORDER BY id DESC LIMIT ?")
      .all(limit)
      .map((c) => ({ t: c.t, role: c.role, from: c.from_model, to: c.to_model, reason: c.reason }));
  }

  // -- ideation -------------------------------------------------------------

  ideationStats(models: string[]): IdeationStats[] {
    return models.map((model) => {
      const e = this.db
        .query<{ proposals: number; invalid: number; admitted: number }, [string]>(
          `SELECT COUNT(*) AS proposals,
                  SUM(CASE WHEN verdict = 'invalid' THEN 1 ELSE 0 END) AS invalid,
                  SUM(CASE WHEN verdict = 'pass' THEN 1 ELSE 0 END) AS admitted
           FROM experiments WHERE origin = 'llm' AND model = ?`
        )
        .get(model);
      const c = this.db
        .query<{ calls: number; cost: number | null }, [string]>(
          "SELECT COUNT(*) AS calls, AVG(cost) AS cost FROM ai_calls WHERE purpose = 'ideation' AND model = ? AND ok = 1"
        )
        .get(model);
      const proposals = e?.proposals ?? 0;
      const admitted = e?.admitted ?? 0;
      return {
        model,
        proposals,
        invalid: e?.invalid ?? 0,
        admitted,
        admitRate: proposals ? admitted / proposals : 0,
        calls: c?.calls ?? 0,
        avgCostUsd: c?.cost ?? 0,
      };
    });
  }

  /**
   * Choose which model to ask for strategy ideas. Only one is asked at a
   * time, so models must be tried to be measured: each model's success rate
   * is sampled from what is known about it, and the least expensive model
   * within reach of the best sample is chosen.
   */
  pickIdeationModel(
    models: string[],
    rng: Rng,
    priceOf: (model: string) => number
  ): string {
    if (models.length === 0) throw new Error("No ideation models configured");
    const stats = this.ideationStats(models);

    // Every model gets a first try before any is preferred.
    const untried = stats.filter((s) => s.calls === 0);
    if (untried.length > 0) {
      return (untried.sort((a, b) => priceOf(a.model) - priceOf(b.model))[0] as IdeationStats).model;
    }

    const sampled = stats.map((s) => ({
      model: s.model,
      rate: sampleBeta(s.admitted + 1, s.proposals - s.admitted + 1, rng),
      cost: s.avgCostUsd > 0 ? s.avgCostUsd : priceOf(s.model),
    }));
    const top = Math.max(...sampled.map((s) => s.rate));
    const near = sampled.filter((s) => s.rate >= top * 0.8);
    return (near.sort((a, b) => a.cost - b.cost)[0] as (typeof sampled)[number]).model;
  }
}
