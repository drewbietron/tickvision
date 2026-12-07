/**
 * Jev gate: the fast, cheap screen in front of the LLM.
 *
 * Every opportunity a scout finds is described to Jev as structured state and
 * scored. Only opportunities with positive expected value go on to the LLM,
 * which costs roughly a thousand times more per call.
 *
 * Jev judges the state it is given, so the state carries the system's own
 * experience: the strategy's track record in this context and the outcomes of
 * the most similar past setups. As that history grows, the same model makes
 * better-informed calls.
 */

import type { JevQuestion, OpenRouterClient } from "../clients/openrouter";
import type { AppConfig } from "../core/config";
import { REGIMES, type Candidate, type InstrumentSpec } from "../core/types";
import { describeContext } from "../features/regime";
import {
  calibrate,
  expectedR,
  type CalibrationModel,
} from "../learning/calibration";
import type { SimilarSummary } from "../learning/similar";
import type { NewsContext } from "./news";

export interface TrackRecord {
  /** Hypothetical and real outcomes observed for this strategy */
  samples: number;
  winRate: number | null;
  avgR: number | null;
  /** Probability the strategy has positive expectancy in this context */
  probPositiveHere: number;
  observationsHere: number;
}

export interface GateInput {
  candidate: Candidate;
  instrument: InstrumentSpec;
  strategyDescription: string;
  track: TrackRecord;
  similar: SimilarSummary;
  lessons: string[];
  news: NewsContext;
  calibration: CalibrationModel | null;
}

export interface GateResult {
  /** False when the classifier could not be reached */
  ok: boolean;
  pass: boolean;
  pRaw: number;
  /** Calibrated win probability; equals pRaw until calibration is trusted */
  pWin: number;
  calibrated: boolean;
  quality: number;
  expectedR: number;
  regime: string;
  newsRisk: number;
  reason: string;
  answers: unknown;
  costUsd: number;
  latencyMs: number;
}

const round = (x: number, d = 2) => {
  const f = 10 ** d;
  return Math.round(x * f) / f;
};

export const GATE_QUESTIONS = {
  win: {
    type: "noul",
    instructions:
      "This trade reaches `trade.target_price` before it reaches `trade.stop_price`.",
    criteria: {
      true: "Conditions, track record and similar past cases favor the target being reached first",
      false: "The stop is more likely to be hit first, or the trade is likely to stall",
    },
  },
  quality: {
    type: "score",
    instructions:
      "Rate the quality of this trade setup, weighing `market`, `track_record` and `similar_past_setups`.",
    criteria: [
      "Poor: conditions contradict the setup, or its history here is losing",
      "Weak: little supports the setup beyond the entry signal itself",
      "Fair: some supporting factors, some against",
      "Good: most factors align and history is supportive",
      "Excellent: conditions, track record and similar cases all align",
    ],
  },
  regime: {
    type: "choice",
    instructions: "Which market regime best describes `market`?",
    criteria: {
      trending_up: "Sustained directional movement upward with follow-through",
      trending_down: "Sustained directional movement downward with follow-through",
      ranging: "Mean-reverting movement inside a range",
      volatile: "Large erratic swings without clear direction",
      quiet: "Low volatility, low participation drift",
    },
  },
  news_risk: {
    type: "noul",
    instructions:
      "Scheduled events in `news.upcoming_events` or headlines in `news.headlines` make entering this trade now unusually risky.",
  },
} satisfies Record<string, JevQuestion>;

/** Build the structured state Jev is asked to judge. */
export function buildGateState(input: GateInput): Record<string, unknown> {
  const c = input.candidate;
  const f = c.features;
  const atr = f.atr || 1;

  return {
    trade: {
      instrument: `${input.instrument.symbol} (${input.instrument.name})`,
      direction: c.side,
      setup: c.strategyName,
      setup_logic: input.strategyDescription,
      entry_price: c.entry,
      stop_price: c.stop,
      target_price: c.target,
      reward_to_risk: round(c.targetR),
      stop_distance_in_atr: round(Math.abs(c.entry - c.stop) / atr),
      target_distance_in_atr: round(Math.abs(c.target - c.entry) / atr),
      session: c.session,
    },
    market: describeContext(f),
    track_record: {
      outcomes_observed: input.track.samples,
      win_rate: input.track.winRate === null ? "unknown" : round(input.track.winRate),
      average_result_in_r:
        input.track.avgR === null ? "unknown" : round(input.track.avgR),
      observations_in_this_regime_and_session: round(input.track.observationsHere, 1),
      probability_setup_is_profitable_here: round(input.track.probPositiveHere),
    },
    similar_past_setups:
      input.similar.n === 0
        ? "none on record yet"
        : {
            count: input.similar.n,
            winners: input.similar.wins,
            average_result_in_r: input.similar.avgR,
            cases: input.similar.cases.map((s) => ({
              result: s.outcome,
              result_in_r: s.r,
              regime: s.regime,
              session: s.session,
              days_ago: s.daysAgo,
            })),
          },
    lessons_from_past_trades: input.lessons.length ? input.lessons : "none yet",
    news: {
      upcoming_events: input.news.upcoming.map((e) => ({
        event: e.title,
        impact: e.impact,
        minutes_until: e.minutesUntil,
      })),
      headlines: input.news.headlines.map((h) => ({
        headline: h.title,
        impact_0_to_3: h.impact,
        market_affected: h.market,
        effect_on_that_market: h.direction,
        minutes_ago: h.minutesAgo,
      })),
    },
  };
}

const NEWS_RISK_LIMIT = 0.7;

export class JevGate {
  constructor(
    private ai: OpenRouterClient,
    private model: string,
    readonly cfg: AppConfig["pipeline"]
  ) {}

  async evaluate(input: GateInput): Promise<GateResult> {
    const res = await this.ai.decide({
      model: this.model,
      state: buildGateState(input),
      questions: GATE_QUESTIONS,
      purpose: "gate",
    });

    if (!res.ok) {
      return {
        ok: false,
        pass: false,
        pRaw: 0,
        pWin: 0,
        calibrated: false,
        quality: 0,
        expectedR: 0,
        regime: "unknown",
        newsRisk: 0,
        reason: `Classifier unavailable: ${res.error}`,
        answers: null,
        costUsd: 0,
        latencyMs: 0,
      };
    }

    const a = res.value.answers;
    return {
      ...decideGate(
        {
          pRaw: a.win.noul,
          quality: a.quality.score,
          newsRisk: a.news_risk.noul,
          targetR: input.candidate.targetR,
        },
        input.calibration,
        this.cfg
      ),
      ok: true,
      regime: (REGIMES as string[]).includes(a.regime.choice)
        ? a.regime.choice
        : "unknown",
      answers: a,
      costUsd: res.value.usage.costUsd,
      latencyMs: res.value.usage.latencyMs,
    };
  }
}

export interface GateScores {
  pRaw: number;
  quality: number;
  newsRisk: number;
  targetR: number;
}

/**
 * The gate decision, separated from the network call so it can be tested and
 * replayed over stored scores when thresholds are tuned.
 */
export function decideGate(
  s: GateScores,
  calibration: CalibrationModel | null,
  cfg: AppConfig["pipeline"]
): Pick<
  GateResult,
  "pass" | "pRaw" | "pWin" | "calibrated" | "quality" | "expectedR" | "newsRisk" | "reason"
> {
  const calibrated = calibration !== null && calibration.trusted;
  const pWin = calibrated ? calibrate(calibration, s.pRaw) : s.pRaw;
  const ev = expectedR(pWin, s.targetR, calibrated ? calibration : undefined);

  const base = {
    pRaw: s.pRaw,
    pWin,
    calibrated,
    quality: s.quality,
    expectedR: ev,
    newsRisk: s.newsRisk,
  };
  const pct = (x: number) => `${Math.round(x * 100)}%`;

  if (s.newsRisk >= NEWS_RISK_LIMIT) {
    return { ...base, pass: false, reason: `News risk ${pct(s.newsRisk)} is too high to enter` };
  }
  if (s.quality < cfg.jevMinQuality) {
    return {
      ...base,
      pass: false,
      reason: `Setup quality ${s.quality.toFixed(1)} of 4 is below the ${cfg.jevMinQuality} minimum`,
    };
  }

  if (calibrated) {
    if (ev < cfg.minExpectedR) {
      return {
        ...base,
        pass: false,
        reason: `Expected value ${ev.toFixed(2)}R (calibrated win rate ${pct(pWin)}) is below the ${cfg.minExpectedR}R minimum`,
      };
    }
    return {
      ...base,
      pass: true,
      reason: `Calibrated win rate ${pct(pWin)}, expected value ${ev.toFixed(2)}R, quality ${s.quality.toFixed(1)} of 4`,
    };
  }

  // Until the classifier has been graded on enough outcomes, its raw
  // probability is only a screen, so it must clear a threshold on its own
  // and still imply positive expected value.
  if (s.pRaw < cfg.jevMinProbability) {
    return {
      ...base,
      pass: false,
      reason: `Win probability ${pct(s.pRaw)} is below the ${pct(cfg.jevMinProbability)} minimum (uncalibrated)`,
    };
  }
  if (ev < cfg.minExpectedR) {
    return {
      ...base,
      pass: false,
      reason: `Expected value ${ev.toFixed(2)}R is below the ${cfg.minExpectedR}R minimum (uncalibrated)`,
    };
  }
  return {
    ...base,
    pass: true,
    reason: `Win probability ${pct(s.pRaw)} (uncalibrated), expected value ${ev.toFixed(2)}R, quality ${s.quality.toFixed(1)} of 4`,
  };
}
