/**
 * Contextual bandit over (strategy, regime, session).
 *
 * This is the reinforcement-learning core. Each arm keeps a running estimate
 * of the R-multiple a strategy earns in a particular context. Outcomes update
 * the estimate; the estimate decides whether the strategy is trusted in that
 * context and how large it may trade.
 *
 * Two properties matter for trading, where data is scarce and regimes shift:
 *  - an arm borrows strength from the strategy's record in its OTHER
 *    contexts, so a context with three observations is not judged on those
 *    three alone (and no observation is ever counted twice)
 *  - evidence fades with time, so an edge that stops working is noticed
 */

import type { Clock } from "../core/clock";
import { gaussian, type Rng } from "../core/random";
import type { Db } from "../storage/db";

export interface ArmStats {
  key: string;
  strategyId: string;
  regime: string;
  session: string;
  /** Observation weight as of `updatedAt`, before time decay */
  n: number;
  sumR: number;
  sumR2: number;
  updatedAt: number;
}

export interface Posterior {
  mean: number;
  /** Standard deviation of the estimate of the mean */
  sd: number;
  /** Effective observations behind the estimate, after decay */
  n: number;
}

export interface BanditOptions {
  /** Evidence loses half its weight after this many days */
  halfLifeDays: number;
  /** Pseudo-observations of the prior */
  priorN: number;
  /** Assumed per-trade standard deviation of R before there is data */
  priorSd: number;
  /** Effective observations a strategy needs before it can trade full size */
  fullSizeAfter: number;
}

export const DEFAULT_BANDIT_OPTIONS: BanditOptions = {
  halfLifeDays: 30,
  priorN: 6,
  priorSd: 1.4,
  fullSizeAfter: 20,
};

/** Context label under which backtest evidence is stored */
const BACKTEST = "backtest";
const DAY_MS = 86_400_000;

export function armKey(strategyId: string, regime: string, session: string): string {
  return `${strategyId}|${regime}|${session}`;
}

/** Standard normal CDF (Abramowitz and Stegun 26.2.17), exact at zero. */
export function normalCdf(x: number): number {
  if (x === 0) return 0.5;
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp((-x * x) / 2);
  const p =
    d *
    t *
    (0.31938153 +
      t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x > 0 ? 1 - p : p;
}

interface Evidence {
  n: number;
  sumR: number;
  sumR2: number;
}

const NONE: Evidence = { n: 0, sumR: 0, sumR2: 0 };

export class Bandit {
  private cache = new Map<string, ArmStats>();
  private opts: BanditOptions;

  constructor(
    private db: Db,
    private clock: Clock,
    opts: Partial<BanditOptions> = {}
  ) {
    this.opts = { ...DEFAULT_BANDIT_OPTIONS, ...opts };
    this.load();
  }

  private load(): void {
    const rows = this.db
      .query<
        {
          key: string;
          strategy_id: string;
          regime: string;
          session: string;
          n: number;
          sum_r: number;
          sum_r2: number;
          updated_at: number;
        },
        []
      >("SELECT * FROM arms")
      .all();
    for (const r of rows) {
      this.cache.set(r.key, {
        key: r.key,
        strategyId: r.strategy_id,
        regime: r.regime,
        session: r.session,
        n: r.n,
        sumR: r.sum_r,
        sumR2: r.sum_r2,
        updatedAt: r.updated_at,
      });
    }
  }

  private save(arm: ArmStats): void {
    this.db
      .query(
        `INSERT INTO arms (key, strategy_id, regime, session, n, sum_r, sum_r2, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           n = excluded.n, sum_r = excluded.sum_r, sum_r2 = excluded.sum_r2,
           updated_at = excluded.updated_at`
      )
      .run(
        arm.key,
        arm.strategyId,
        arm.regime,
        arm.session,
        arm.n,
        arm.sumR,
        arm.sumR2,
        arm.updatedAt
      );
  }

  private decayFactor(since: number, now: number): number {
    const days = Math.max(now - since, 0) / DAY_MS;
    return 0.5 ** (days / this.opts.halfLifeDays);
  }

  /** An arm's evidence as of now, after time decay. */
  private evidence(arm: ArmStats | undefined, now: number): Evidence {
    if (!arm || arm.n <= 0) return NONE;
    const f = this.decayFactor(arm.updatedAt, now);
    return { n: arm.n * f, sumR: arm.sumR * f, sumR2: arm.sumR2 * f };
  }

  private add(
    strategyId: string,
    regime: string,
    session: string,
    r: number,
    weight: number
  ): void {
    const now = this.clock.now();
    const key = armKey(strategyId, regime, session);
    const current = this.evidence(this.cache.get(key), now);
    const arm: ArmStats = {
      key,
      strategyId,
      regime,
      session,
      n: current.n + weight,
      sumR: current.sumR + weight * r,
      sumR2: current.sumR2 + weight * r * r,
      updatedAt: now,
    };
    this.cache.set(key, arm);
    this.save(arm);
  }

  /**
   * Record an outcome. `weight` discounts evidence that is less reliable than
   * a real fill, such as hypothetical (shadow) outcomes.
   */
  update(
    strategyId: string,
    regime: string,
    session: string,
    r: number,
    weight = 1
  ): void {
    if (!Number.isFinite(r) || !(weight > 0)) return;
    // Clip so one freak result cannot dominate an arm.
    this.add(strategyId, regime, session, Math.max(-3, Math.min(4, r)), weight);
  }

  /**
   * Seed a strategy from backtest results, once, as weak evidence. It fades
   * like any other evidence, so forward results take over.
   */
  seedFromBacktest(strategyId: string, avgR: number, trades: number): void {
    if (trades <= 0 || !Number.isFinite(avgR)) return;
    if (this.cache.has(armKey(strategyId, BACKTEST, BACKTEST))) return;
    const now = this.clock.now();
    const weight = Math.min(trades, 40) * 0.15;
    const arm: ArmStats = {
      key: armKey(strategyId, BACKTEST, BACKTEST),
      strategyId,
      regime: BACKTEST,
      session: BACKTEST,
      n: weight,
      sumR: weight * avgR,
      sumR2: weight * (avgR * avgR + this.opts.priorSd ** 2),
      updatedAt: now,
    };
    this.cache.set(arm.key, arm);
    this.save(arm);
  }

  /** Combined evidence for a strategy, optionally leaving one arm out. */
  private pooled(strategyId: string, now: number, excludeKey?: string): Evidence {
    let n = 0;
    let sumR = 0;
    let sumR2 = 0;
    for (const arm of this.cache.values()) {
      if (arm.strategyId !== strategyId || arm.key === excludeKey) continue;
      const e = this.evidence(arm, now);
      n += e.n;
      sumR += e.sumR;
      sumR2 += e.sumR2;
    }
    return { n, sumR, sumR2 };
  }

  /**
   * Normal-inverse-gamma update. Beyond shrinking the mean toward the prior,
   * it widens the uncertainty when observations disagree with the prior or
   * with each other, so a surprising result raises doubt as well as the mean.
   */
  private posteriorOf(e: Evidence, priorMean: number): Posterior {
    const { priorN, priorSd } = this.opts;
    const alpha0 = priorN / 2;
    const beta0 = alpha0 * priorSd * priorSd;

    if (e.n <= 0) {
      return { mean: priorMean, sd: Math.sqrt(beta0 / (alpha0 * priorN)), n: 0 };
    }

    const observedMean = e.sumR / e.n;
    const scatter = Math.max(e.sumR2 - e.n * observedMean * observedMean, 0);
    const kappa = priorN + e.n;
    const mean = (priorN * priorMean + e.sumR) / kappa;
    const alpha = alpha0 + e.n / 2;
    const beta =
      beta0 +
      scatter / 2 +
      (priorN * e.n * (observedMean - priorMean) ** 2) / (2 * kappa);

    return { mean, sd: Math.sqrt(beta / (alpha * kappa)), n: e.n };
  }

  /** A strategy's record across all of its contexts. */
  strategyPosterior(strategyId: string): Posterior {
    return this.posteriorOf(this.pooled(strategyId, this.clock.now()), 0);
  }

  /** Probability that the strategy has positive expectancy overall. */
  strategyProbPositive(strategyId: string): number {
    const p = this.strategyPosterior(strategyId);
    return p.sd > 0 ? normalCdf(p.mean / p.sd) : p.mean > 0 ? 1 : 0;
  }

  /**
   * Estimate for a strategy in one context. Its prior is the strategy's
   * record everywhere else, itself shrunk toward zero.
   */
  posterior(strategyId: string, regime: string, session: string): Posterior {
    const now = this.clock.now();
    const key = armKey(strategyId, regime, session);
    const elsewhere = this.posteriorOf(this.pooled(strategyId, now, key), 0);
    return this.posteriorOf(this.evidence(this.cache.get(key), now), elsewhere.mean);
  }

  /** Probability that the true mean R in this context is above zero. */
  probPositive(strategyId: string, regime: string, session: string): number {
    const p = this.posterior(strategyId, regime, session);
    return p.sd > 0 ? normalCdf(p.mean / p.sd) : p.mean > 0 ? 1 : 0;
  }

  /** Thompson sample of the mean R. */
  sample(strategyId: string, regime: string, session: string, rng: Rng): number {
    const p = this.posterior(strategyId, regime, session);
    return p.mean + gaussian(rng) * p.sd;
  }

  /**
   * Size multiplier in [0.25, 1]. Size grows with confidence that the arm has
   * positive expectancy, and is held back until the strategy has a track
   * record: confidence built on a handful of trades does not earn full size.
   */
  sizeFactor(strategyId: string, regime: string, session: string): number {
    const p = this.probPositive(strategyId, regime, session);
    const confidence = Math.max(0, Math.min(1, (p - 0.5) / 0.4)); // 0 at 50%, 1 at 90%
    const seen = this.pooled(strategyId, this.clock.now()).n;
    const experience = Math.min(1, seen / this.opts.fullSizeAfter);
    return 0.25 + 0.75 * confidence * experience;
  }

  /** Live contexts for one strategy, for the dashboard. */
  contexts(
    strategyId: string
  ): { regime: string; session: string; posterior: Posterior; probPositive: number }[] {
    return [...this.cache.values()]
      .filter((a) => a.strategyId === strategyId && a.regime !== BACKTEST)
      .map((a) => ({
        regime: a.regime,
        session: a.session,
        posterior: this.posterior(a.strategyId, a.regime, a.session),
        probPositive: this.probPositive(a.strategyId, a.regime, a.session),
      }));
  }
}
