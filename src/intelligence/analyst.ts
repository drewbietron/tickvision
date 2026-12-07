/**
 * LLM analyst.
 *
 * The LLM is used where judgment and explanation are needed, and only on the
 * few opportunities that survive the classifier:
 *
 *   decideEntry        take or skip a trade, with a written thesis
 *   reviewPosition     check whether an open trade's thesis still holds
 *   reflect            review a closed trade and extract a lesson
 *   briefing           a session plan: what to watch and why
 *   proposeStrategies  invent new strategies for the lab to test
 *   translateIdea      write the account owner's own idea as a strategy
 *
 * The LLM advises. It cannot size a trade, move a stop further from price, or
 * override a risk check; the risk engine clamps everything it returns.
 */

import type { JevQuestion, OpenRouterClient } from "../clients/openrouter";
import type { AppConfig } from "../core/config";
import {
  err,
  ok,
  type InstrumentSpec,
  type ManagementPlan,
  type Result,
} from "../core/types";
import { FEATURE_DOCS } from "../features/featureEngine";
import { describeContext } from "../features/regime";
import type { Metrics } from "../backtest/metrics";
import type { TradeRow } from "../storage/journal";
import { validateSpec, type StrategySpec } from "../strategies/dsl";
import { buildGateState, type GateInput, type GateResult } from "./jevGate";
import type { NewsContext } from "./news";

// ---------------------------------------------------------------------------
// Entry decision
// ---------------------------------------------------------------------------

export interface EntryDecision {
  decision: "take" | "skip";
  confidence: number;
  sizeFactor: number;
  thesis: string;
  risks: string[];
  invalidation: string;
  plan: ManagementPlan;
  costUsd: number;
  latencyMs: number;
  /** The model that was asked, as configured */
  model: string;
}

export interface AccountContext {
  accountType: string;
  dayPnl: number;
  cushion: number;
  maxLossLimit: number;
  tradesToday: number;
  /** Null when there is no cap */
  maxTradesPerDay: number | null;
  minutesToHardClose: number;
  openPositions: string[];
}

export interface EntryInput extends GateInput {
  gate: GateResult;
  account: AccountContext;
  /** Recent bars on the signal timeframe, oldest first */
  recentBars: { time: string; o: number; h: number; l: number; c: number; v: number }[];
  briefing: string | null;
}

const ENTRY_SYSTEM = `You review trade setups produced by the account owner's own strategies, as the last check before their risk rules. The account is a prop-firm evaluation or funded account: a trailing maximum loss limit ends the account if breached, and all positions must be flat before 3:10 PM Central.

Each setup reaching you has already passed a statistical screen the owner configured. Your job is to check whether the broader context supports taking this specific setup right now, applying the rules below, and to explain the result.

How to decide:
- Default to "skip". Take a trade only when you can state a specific reason it should work now. Absence of a reason to skip is not a reason to take.
- Weigh the strategy's own track record and the similar past setups heavily. They are this system's real results, not theory.
- Skip when the trade fights the higher-timeframe trend without a clear reversal reason, when it is late in an extended move, when a major scheduled release is close, or when the account has little cushion left.
- A missed trade costs nothing. A bad trade costs real drawdown.

What you control:
- decision and confidence (0 to 1, your probability the target is reached before the stop)
- size_factor (0.25 to 1): reduce size when conviction is moderate
- management: you may tighten how the trade is managed. You cannot widen the stop or increase size; those belong to the risk engine.

Write the thesis in plain English, two to four sentences, specific to this trade. It is shown to the account owner as the reason the setup was taken or skipped, so name the actual factors that decided it. Do not use generic trading phrases.

Respond with JSON only.`;

const ENTRY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "decision",
    "confidence",
    "size_factor",
    "thesis",
    "risks",
    "invalidation",
    "management",
  ],
  properties: {
    decision: { type: "string", enum: ["take", "skip"] },
    confidence: { type: "number" },
    size_factor: { type: "number" },
    thesis: { type: "string" },
    risks: { type: "array", items: { type: "string" } },
    invalidation: { type: "string" },
    management: {
      type: "object",
      additionalProperties: false,
      required: ["breakeven_at_r", "trail_atr_mult", "max_hold_bars"],
      properties: {
        breakeven_at_r: { type: ["number", "null"] },
        trail_atr_mult: { type: ["number", "null"] },
        max_hold_bars: { type: ["number", "null"] },
      },
    },
  },
};

const clamp = (x: unknown, lo: number, hi: number, fallback: number): number =>
  typeof x === "number" && Number.isFinite(x)
    ? Math.min(hi, Math.max(lo, x))
    : fallback;

const str = (x: unknown, max: number): string =>
  typeof x === "string" ? x.trim().slice(0, max) : "";

/**
 * Merge the LLM's management suggestions into the strategy's plan. The LLM
 * may only make management more protective: an earlier breakeven, a tighter
 * trail, a shorter hold.
 */
export function mergePlan(
  base: ManagementPlan,
  suggested: Record<string, unknown> | undefined
): ManagementPlan {
  const plan: ManagementPlan = { ...base };
  if (!suggested) return plan;

  const be = suggested.breakeven_at_r;
  if (typeof be === "number" && Number.isFinite(be)) {
    // Breakeven inside 1R is the tight-bracket pattern Topstep prohibits.
    const proposed = clamp(be, 1, 5, 1);
    plan.breakevenAtR =
      base.breakevenAtR === undefined ? proposed : Math.min(base.breakevenAtR, proposed);
  }

  const trail = suggested.trail_atr_mult;
  if (typeof trail === "number" && Number.isFinite(trail)) {
    const proposed = clamp(trail, 1, 6, 2.5);
    plan.trailAtrMult =
      base.trailAtrMult === undefined ? proposed : Math.min(base.trailAtrMult, proposed);
    plan.trailAfterR = base.trailAfterR ?? 1;
  }

  const hold = suggested.max_hold_bars;
  if (typeof hold === "number" && Number.isFinite(hold)) {
    const proposed = Math.round(clamp(hold, 3, 500, 36));
    plan.timeStopBars =
      base.timeStopBars === undefined ? proposed : Math.min(base.timeStopBars, proposed);
  }
  return plan;
}

// ---------------------------------------------------------------------------
// Position review
// ---------------------------------------------------------------------------

export interface PositionReview {
  action: "hold" | "tighten" | "exit";
  reason: string;
  thesisIntact: number;
  escalated: boolean;
  costUsd: number;
}

export interface ReviewDecision {
  action: "hold" | "tighten" | "exit";
  reason: string;
  costUsd: number;
  latencyMs: number;
  model: string;
}

export interface ReviewInput {
  trade: TradeRow;
  instrument: InstrumentSpec;
  price: number;
  openR: number;
  barsHeld: number;
  features: Record<string, number>;
  news: NewsContext;
}

const REVIEW_QUESTIONS = {
  thesis_intact: {
    type: "noul",
    instructions:
      "Given `market` now, the reason for entering in `position.thesis` is still valid.",
    criteria: {
      true: "Conditions still support the trade reaching its target",
      false: "Conditions have changed so that the original reason no longer applies",
    },
  },
} satisfies Record<string, JevQuestion>;

const REVIEW_SYSTEM = `You are reviewing an open futures position for a systematic trading desk. A fast classifier has flagged that the original reason for the trade may no longer hold.

Decide one of:
- "hold": the thesis is intact; the flag was noise. Let the stop and target do their work.
- "tighten": the thesis is weakening but not broken. The stop will be moved closer to protect the position.
- "exit": the thesis is broken. Close now rather than wait for the stop.

Prefer "hold" unless something specific has changed. Exiting early on every wobble destroys the edge of a strategy whose winners need room. Give the specific change that drove your decision in one or two sentences.

Respond with JSON only.`;

const REVIEW_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["action", "reason"],
  properties: {
    action: { type: "string", enum: ["hold", "tighten", "exit"] },
    reason: { type: "string" },
  },
};

// ---------------------------------------------------------------------------
// Reflection
// ---------------------------------------------------------------------------

export interface Reflection {
  assessment: string;
  /** Where the trade went wrong, or "none" for a sound trade regardless of result */
  error: "none" | "entry" | "exit" | "context" | "sizing";
  lesson: string | null;
  lessonTags: string[];
  costUsd: number;
}

const REFLECT_SYSTEM = `You are reviewing a closed futures trade to help a trading system learn from its own results.

Judge the decision, not the outcome. A losing trade taken for good reasons in good conditions is not a mistake, and a winning trade taken for bad reasons is not a success. Most trades should teach nothing new: say so plainly rather than inventing a lesson.

Offer a lesson only when this trade reveals something specific and reusable, such as a condition under which this setup fails, or a context that should have been a warning. A lesson must be one sentence, concrete, and testable: it names a condition and what to do about it. "Be more careful" is not a lesson. "Opening range breakouts fail when the range is wider than four ATRs" is.

Set "lesson" to null when there is nothing worth keeping.

Respond with JSON only.`;

const REFLECT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["assessment", "error", "lesson", "lesson_tags"],
  properties: {
    assessment: { type: "string" },
    error: { type: "string", enum: ["none", "entry", "exit", "context", "sizing"] },
    lesson: { type: ["string", "null"] },
    lesson_tags: { type: "array", items: { type: "string" } },
  },
};

// ---------------------------------------------------------------------------
// Briefing
// ---------------------------------------------------------------------------

export interface Briefing {
  summary: string;
  instruments: { symbol: string; condition: string; watching: string }[];
  risks: string[];
  costUsd: number;
}

export interface BriefingInput {
  session: string;
  instruments: { symbol: string; name: string; price: number; context: Record<string, string | number>; levels: Record<string, number> }[];
  news: NewsContext;
  recentResults: { day: string; pnl: number; trades: number }[];
  activeStrategies: string[];
}

const BRIEFING_SYSTEM = `You are preparing the session briefing for a systematic futures trading tool. The account owner reads it to understand what their own strategies are set up to watch for, and why.

Describe, never forecast or recommend. For each instrument give its current condition as one of "trending up", "trending down" or "balanced", judged only from the data given, and say what the owner's strategies are watching for: a level, a condition, an event. Name scheduled releases. If conditions are unremarkable, say so briefly rather than padding.

Keep the summary to three or four sentences. Respond with JSON only.`;

const BRIEFING_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "instruments", "risks"],
  properties: {
    summary: { type: "string" },
    instruments: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["symbol", "condition", "watching"],
        properties: {
          symbol: { type: "string" },
          condition: { type: "string", enum: ["trending up", "trending down", "balanced"] },
          watching: { type: "string" },
        },
      },
    },
    risks: { type: "array", items: { type: "string" } },
  },
};

// ---------------------------------------------------------------------------
// Strategy ideation
// ---------------------------------------------------------------------------

export interface IdeationInput {
  existing: {
    name: string;
    status: string;
    description: string;
    side: string;
    backtest: Pick<Metrics, "trades" | "winRate" | "avgR" | "profitFactor"> | null;
    forward: { n: number; avgR: number } | null;
  }[];
  recentVerdicts: { name: string; verdict: string; notes: string | null }[];
  lessons: string[];
  symbols: string[];
  count: number;
  /** How the lab's recent experiments fared, so the ideas can aim past where most stop */
  search?: {
    tested: number;
    /** Trades an idea needs in the tested history before it can be judged at all */
    minTrades: number;
    stoppedAt: { reason: string; share: number }[];
    nearest: { name: string; pastAvgR: number; unseenAvgR: number; why: string }[];
  };
}

export interface Ideation {
  specs: StrategySpec[];
  rejected: { name: string; error: string }[];
  costUsd: number;
  model: string;
}

export interface Translation extends Ideation {
  /** Choices made where the idea left something out */
  assumptions: string[];
  /** What the idea needs that the features cannot express */
  unsupported: string[];
}

/** The strategy format and its rules, for every prompt that writes strategies. */
function strategyFormat(): string {
  const features = Object.entries(FEATURE_DOCS)
    .map(([name, doc]) => `  ${name}: ${doc}`)
    .join("\n");

  return `A strategy is a JSON object in this exact format:

{
  "name": "short descriptive name",
  "description": "one or two sentences: the market behavior this exploits and why it should persist",
  "side": "long" | "short",
  "entry": <condition>,
  "stop": {"type": "atr", "mult": 0.5 to 4} | {"type": "level", "feature": "<feature>", "bufferAtr": 0 to 2},
  "target": {"type": "r", "mult": 0.75 to 6} | {"type": "atr", "mult": 0.5 to 10} | {"type": "level", "feature": "<feature>"},
  "windows": [{"start": "HH:MM", "end": "HH:MM"}],
  "cooldownBars": 0 to 200,
  "management": {"breakevenAtR": 1 to 5, "trailAtrMult": 1 to 6, "trailAfterR": 0 to 5, "timeStopBars": 2 to 500}
}

A <condition> is one of:
  {"left": "<feature>", "op": ">" | ">=" | "<" | "<=" | "crosses_above" | "crosses_below", "right": "<feature>" or number, "offsetAtr": optional number}
  {"all": [<condition>, ...]}
  {"any": [<condition>, ...]}
  {"not": <condition>}

Rules:
- Bars are 5 minutes. Times are US Central. Regular hours are 08:30 to 15:00. Positions must be flat by 15:00, so do not open windows past 14:30.
- Use ONLY these features. Any other name is rejected:
${features}
- An entry should be an event, not a state: include at least one crosses_above or crosses_below, or a condition that is true only briefly. A state that stays true for hours fires on every bar.
- Keep entries to eight comparisons or fewer. More conditions means fewer trades and more overfitting.
- No scalping. Stops are floored at about half an ATR and trades are expected to last at least 15 minutes. Strategies that depend on tiny targets or instant fills are prohibited by the trading venue and will be rejected.
- There is no "==" operator. To require a flag such as is_rth or ib_complete, use ">=" 1.
- All fields in "management" are optional. Omit what you do not need.`;
}

function ideationSystem(): string {
  return `You are a quantitative researcher designing intraday futures trading strategies for automated backtesting. Every strategy you propose will be tested on historical data with realistic costs and slippage, then on unseen data, before it is allowed near real money. Most ideas fail. Propose ideas with a real market rationale, not curve-fits.

${strategyFormat()}

Propose ideas that differ from the existing strategies in kind, not just in parameter values. Learn from the recent test verdicts: do not resubmit what already failed.

The request says where the lab's recent experiments stopped and which came nearest to passing. Most ideas never make money even on past data, and many trade too rarely to be judged at all: propose ideas with a reason to beat costs, that fire often enough to reach the minimum number of trades, and build on what came nearest rather than repeating it.

Respond with JSON only, in the form {"strategies": [ ... ]}.`;
}

function translationSystem(): string {
  return `You turn a futures trader's own description of a setup into a strategy for automated backtesting, so it is tested exactly as they meant it.

Translate faithfully. Do not improve the idea, add filters they did not ask for, or tune their numbers. Where they give a number, use it. Where they leave out something the format needs (a stop, a target, the hours), choose a plain, common choice and say what you chose in "assumptions".

The features below are everything the system can see. When the idea depends on something they cannot express (order flow, the tape, another market, news), say so in "unsupported" and translate the rest. Approximate only when the approximation is honest, and say so in "assumptions".

If the trader describes the setup for both directions, write one strategy for each side. Otherwise write one.

${strategyFormat()}

Write "name" and "description" in the trader's terms: what they look for and why they expect it to work.

Respond with JSON only, in the form {"strategies": [ ... ], "assumptions": ["..."], "unsupported": ["..."]}.`;
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

/** Below this, the classifier's doubt about a position is passed to an LLM. */
export const REVIEW_ESCALATE_BELOW = 0.4;

/** The question put to the analyst about a trade, written out in full. */
export function entryPrompt(input: EntryInput): string {
  return JSON.stringify(
    {
      ...buildGateState(input),
      classifier_screen: {
        win_probability: Number(input.gate.pWin.toFixed(2)),
        probability_is_calibrated: input.gate.calibrated,
        setup_quality_0_to_4: Number(input.gate.quality.toFixed(1)),
        expected_value_in_r: Number(input.gate.expectedR.toFixed(2)),
        regime_read: input.gate.regime,
        news_risk: Number(input.gate.newsRisk.toFixed(2)),
      },
      recent_5_minute_bars: input.recentBars,
      account: {
        type: input.account.accountType,
        profit_and_loss_today_usd: Math.round(input.account.dayPnl),
        cushion_above_loss_limit_usd: Math.round(input.account.cushion),
        maximum_loss_limit_usd: input.account.maxLossLimit,
        trades_taken_today: input.account.tradesToday,
        trades_allowed_today: input.account.maxTradesPerDay ?? "no limit",
        minutes_until_positions_must_be_flat: input.account.minutesToHardClose,
        open_positions: input.account.openPositions,
      },
      session_briefing: input.briefing ?? "none",
    },
    null,
    1
  );
}

function reviewState(input: ReviewInput): Record<string, unknown> {
  return {
    position: {
      instrument: input.instrument.symbol,
      direction: input.trade.side,
      setup: input.trade.strategyName,
      thesis: input.trade.thesis ?? "not recorded",
      entry_price: input.trade.entryPrice,
      current_price: input.price,
      stop_price: input.trade.stopPrice,
      target_price: input.trade.targetPrice,
      open_result_in_r: Number(input.openR.toFixed(2)),
      bars_held: input.barsHeld,
    },
    market: describeContext(input.features),
    news: {
      upcoming_events: input.news.upcoming.slice(0, 4),
      headlines: input.news.headlines.slice(0, 4),
    },
  };
}

/** The question put to the reviewer about an open position. */
export function reviewPrompt(input: ReviewInput, intact: number): string {
  return JSON.stringify(
    {
      ...reviewState(input),
      classifier_thesis_intact_probability: Number(intact.toFixed(2)),
    },
    null,
    1
  );
}

// ---------------------------------------------------------------------------
// Analyst
// ---------------------------------------------------------------------------

export class Analyst {
  constructor(
    private ai: OpenRouterClient,
    private cfg: AppConfig["ai"],
    /** The classifier's client, which has a budget of its own */
    private classifier: OpenRouterClient = ai
  ) {}

  /** Ask the configured model, or a named one, whether to take a trade. */
  async decideEntry(
    input: EntryInput,
    model: string = this.cfg.analystModel
  ): Promise<Result<EntryDecision>> {
    return this.decideEntryFromPrompt(entryPrompt(input), input.candidate.plan, model);
  }

  /**
   * Ask a model a question that has already been written out. Putting the
   * identical question to several models is what makes their answers
   * comparable.
   */
  async decideEntryFromPrompt(
    prompt: string,
    basePlan: ManagementPlan,
    model: string,
    purpose = "entry"
  ): Promise<Result<EntryDecision>> {
    const res = await this.ai.chat({
      model,
      system: ENTRY_SYSTEM,
      user: prompt,
      purpose,
      maxTokens: 1200,
      jsonSchema: { name: "entry_decision", schema: ENTRY_SCHEMA },
    });
    if (!res.ok) return res;

    const j = res.value.json as Record<string, unknown> | undefined;
    if (!j || (j.decision !== "take" && j.decision !== "skip")) {
      return err("Analyst returned no decision");
    }
    const thesis = str(j.thesis, 900);
    if (thesis.length < 20) return err("Analyst returned no thesis");

    return ok({
      decision: j.decision,
      confidence: clamp(j.confidence, 0, 1, 0),
      sizeFactor: clamp(j.size_factor, 0.25, 1, 0.5),
      thesis,
      risks: Array.isArray(j.risks)
        ? j.risks.map((r) => str(r, 200)).filter(Boolean).slice(0, 5)
        : [],
      invalidation: str(j.invalidation, 300),
      plan: mergePlan(basePlan, j.management as Record<string, unknown> | undefined),
      costUsd: res.value.usage.costUsd,
      latencyMs: res.value.usage.latencyMs,
      model,
    });
  }

  /** The classifier's read on whether an open trade's reason still holds. */
  async screenPosition(
    input: ReviewInput
  ): Promise<Result<{ intact: number; costUsd: number }>> {
    const screen = await this.classifier.decide({
      model: this.cfg.jevModel,
      state: reviewState(input),
      questions: REVIEW_QUESTIONS,
      purpose: "review",
    });
    if (!screen.ok) return screen;
    return ok({
      intact: screen.value.answers.thesis_intact.noul,
      costUsd: screen.value.usage.costUsd,
    });
  }

  /** Ask a model what to do about a position the classifier has doubts about. */
  async decideReview(
    prompt: string,
    model: string = this.cfg.fastModel,
    purpose = "review"
  ): Promise<Result<ReviewDecision>> {
    const res = await this.ai.chat({
      model,
      system: REVIEW_SYSTEM,
      user: prompt,
      purpose,
      maxTokens: 500,
      jsonSchema: { name: "position_review", schema: REVIEW_SCHEMA },
    });
    if (!res.ok) return res;

    const j = res.value.json as Record<string, unknown> | undefined;
    const action = j?.action;
    if (action !== "hold" && action !== "tighten" && action !== "exit") {
      return err("Reviewer returned no action");
    }
    return ok({
      action,
      reason: str(j?.reason, 400) || "No reason given",
      costUsd: res.value.usage.costUsd,
      latencyMs: res.value.usage.latencyMs,
      model,
    });
  }

  /**
   * Check an open position. The classifier answers first; the LLM is only
   * consulted when the classifier doubts the thesis.
   */
  async reviewPosition(
    input: ReviewInput,
    model: string = this.cfg.fastModel
  ): Promise<Result<PositionReview>> {
    const screen = await this.screenPosition(input);
    if (!screen.ok) return screen;

    const intact = screen.value.intact;
    if (intact >= REVIEW_ESCALATE_BELOW) {
      return ok({
        action: "hold",
        reason: `Classifier puts the thesis at ${Math.round(intact * 100)}% intact`,
        thesisIntact: intact,
        escalated: false,
        costUsd: screen.value.costUsd,
      });
    }

    const res = await this.decideReview(reviewPrompt(input, intact), model);
    if (!res.ok) return res;
    return ok({
      action: res.value.action,
      reason: res.value.reason,
      thesisIntact: intact,
      escalated: true,
      costUsd: screen.value.costUsd + res.value.costUsd,
    });
  }

  async reflect(
    trade: TradeRow,
    context: { strategyDescription: string; entryContext: Record<string, string | number> },
    model: string = this.cfg.fastModel
  ): Promise<Result<Reflection>> {
    const res = await this.ai.chat({
      model,
      system: REFLECT_SYSTEM,
      user: JSON.stringify(
        {
          trade: {
            instrument: trade.symbol,
            direction: trade.side,
            setup: trade.strategyName,
            setup_logic: context.strategyDescription,
            regime_at_entry: trade.regime,
            session: trade.session,
            thesis_at_entry: trade.thesis,
            entry_price: trade.entryPrice,
            initial_stop: trade.initialStop,
            target: trade.targetPrice,
            exit_price: trade.exitPrice,
            exit_reason: trade.exitReason,
            result_in_r: trade.rMultiple,
            result_usd: trade.pnl,
            best_open_profit_in_r: trade.mfeR,
            worst_open_loss_in_r: trade.maeR,
            minutes_held:
              trade.exitT !== null ? Math.round((trade.exitT - trade.entryT) / 60_000) : null,
          },
          market_at_entry: context.entryContext,
        },
        null,
        1
      ),
      purpose: "reflection",
      maxTokens: 600,
      timeoutMs: 90_000,
      jsonSchema: { name: "reflection", schema: REFLECT_SCHEMA },
    });
    if (!res.ok) return res;

    const j = res.value.json as Record<string, unknown> | undefined;
    if (!j) return err("Reflection was empty");
    const errors = ["none", "entry", "exit", "context", "sizing"] as const;
    const error = errors.find((e) => e === j.error) ?? "none";
    const lesson = str(j.lesson, 400);

    return ok({
      assessment: str(j.assessment, 800),
      error,
      lesson: lesson.length >= 20 ? lesson : null,
      lessonTags: Array.isArray(j.lesson_tags)
        ? j.lesson_tags.map((t) => str(t, 40).toLowerCase()).filter(Boolean).slice(0, 6)
        : [],
      costUsd: res.value.usage.costUsd,
    });
  }

  async briefing(
    input: BriefingInput,
    model: string = this.cfg.researchModel
  ): Promise<Result<Briefing>> {
    const res = await this.ai.chat({
      model,
      system: BRIEFING_SYSTEM,
      user: JSON.stringify(input, null, 1),
      purpose: "briefing",
      maxTokens: 1500,
      timeoutMs: 120_000,
      jsonSchema: { name: "briefing", schema: BRIEFING_SCHEMA },
    });
    if (!res.ok) return res;

    const j = res.value.json as Record<string, unknown> | undefined;
    const summary = str(j?.summary, 1500);
    if (!summary) return err("Briefing was empty");

    const instruments = Array.isArray(j?.instruments)
      ? (j.instruments as Record<string, unknown>[])
          .map((i) => ({
            symbol: str(i.symbol, 10).toUpperCase(),
            condition: str(i.condition, 20) || "balanced",
            watching: str(i.watching, 400),
          }))
          .filter((i) => i.symbol)
      : [];

    return ok({
      summary,
      instruments,
      risks: Array.isArray(j?.risks)
        ? j.risks.map((r) => str(r, 250)).filter(Boolean).slice(0, 6)
        : [],
      costUsd: res.value.usage.costUsd,
    });
  }

  /** Ask for new strategies. Every proposal is validated before it is returned. */
  async proposeStrategies(
    input: IdeationInput,
    model: string = this.cfg.researchModel
  ): Promise<Result<Ideation>> {
    const res = await this.ai.chat({
      model,
      system: ideationSystem(),
      user: JSON.stringify(
        {
          request: `Propose ${input.count} new strategies.`,
          instruments_traded: input.symbols,
          existing_strategies: input.existing,
          recent_test_verdicts: input.recentVerdicts,
          ...(input.search
            ? {
                recent_experiments: input.search.tested,
                minimum_trades_to_be_judged: input.search.minTrades,
                where_ideas_stopped: input.search.stoppedAt,
                nearest_to_passing: input.search.nearest,
              }
            : {}),
          lessons_from_live_trading: input.lessons,
        },
        null,
        1
      ),
      purpose: "ideation",
      maxTokens: 4000,
      timeoutMs: 300_000,
      expectJson: true,
    });
    if (!res.ok) return res;

    const j = res.value.json as { strategies?: unknown } | undefined;
    if (!j || !Array.isArray(j.strategies)) {
      return err("Ideation returned no strategies");
    }

    const specs: StrategySpec[] = [];
    const rejected: { name: string; error: string }[] = [];
    for (const raw of j.strategies.slice(0, input.count + 2)) {
      const name = str((raw as Record<string, unknown>)?.name, 80) || "unnamed";
      const checked = validateSpec(raw);
      if (checked.ok) specs.push(checked.value);
      else rejected.push({ name, error: checked.error });
    }
    return ok({ specs, rejected, costUsd: res.value.usage.costUsd, model });
  }

  /**
   * Write the account owner's idea, in their words, as a strategy. Each one
   * is validated; nothing is tested here. What the idea left out, and what
   * it needs that the system cannot see, is returned for them to read.
   */
  async translateIdea(
    idea: string,
    symbols: string[],
    model: string = this.cfg.researchModel
  ): Promise<Result<Translation>> {
    const res = await this.ai.chat({
      model,
      system: translationSystem(),
      user: JSON.stringify({ idea, instruments_traded: symbols }, null, 1),
      purpose: "idea",
      maxTokens: 4000,
      timeoutMs: 180_000,
      expectJson: true,
    });
    if (!res.ok) return res;

    const j = res.value.json as Record<string, unknown> | undefined;
    if (!j || !Array.isArray(j.strategies) || j.strategies.length === 0) {
      return err("The idea could not be written as a strategy. Try describing when to get in, and where the stop and target go.");
    }
    const specs: StrategySpec[] = [];
    const rejected: { name: string; error: string }[] = [];
    for (const raw of j.strategies.slice(0, 2)) {
      const name = str((raw as Record<string, unknown>)?.name, 80) || "unnamed";
      const checked = validateSpec(raw);
      if (checked.ok) specs.push(checked.value);
      else rejected.push({ name, error: checked.error });
    }
    const list = (x: unknown) =>
      Array.isArray(x) ? x.map((v) => str(v, 300)).filter(Boolean).slice(0, 8) : [];
    return ok({
      specs,
      rejected,
      assumptions: list(j.assumptions),
      unsupported: list(j.unsupported),
      costUsd: res.value.usage.costUsd,
      model,
    });
  }
}
