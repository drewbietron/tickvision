/**
 * AI backtest: grading the classifier and the models on price history.
 *
 * Live trading produces a handful of graded decisions a day, so measuring
 * which model decides best would take weeks. Price history already contains
 * hundreds of opportunities whose outcomes are known. This rebuilds them,
 * puts each to Jev and to every model exactly as a live opportunity would
 * be, and grades the answers at once.
 *
 * Every question is built only from what was knowable at the time: a case's
 * track record and similar past setups come from cases that had already
 * resolved before it.
 *
 * What a replay cannot reproduce:
 *  - News. No headlines or calendar are attached to historical cases.
 *  - Lessons and briefings, which did not exist yet.
 *  - A model may have been trained on the period being replayed. It cannot
 *    look up a five-minute bar, but the risk is not zero. Live results are
 *    free of it, and the dashboard keeps the two counts apart.
 */

import {
  marketExitPrice,
  openSimPosition,
  settle,
  stepPosition,
  type ExitEvent,
  type FillModel,
} from "../backtest/simPosition";
import { computeSnapshots } from "../backtest/engine";
import type { Clock } from "../core/clock";
import type { AppConfig } from "../core/config";
import { roundToTick } from "../core/instruments";
import { errorMessage, type ScopedLogger } from "../core/logger";
import {
  ctTimeString,
  isTradableTime,
  minutesToHardClose,
  type SessionRules,
  sessionFor,
} from "../core/time";
import {
  TIMEFRAME_MS,
  type Bar,
  type Candidate,
  type Features,
  type InstrumentSpec,
  type ManagementPlan,
} from "../core/types";
import { entryPrompt, type Analyst } from "../intelligence/analyst";
import { decideGate, type GateInput, type JevGate } from "../intelligence/jevGate";
import type { AccountRules } from "../topstep/rules";
import { parseJson } from "../storage/db";
import type { Journal, StrategyRecord } from "../storage/journal";
import { buildCandidate } from "../strategies/dsl";
import type { ModelArena } from "./arena";
import { computeAuc, fitCalibration, type CalibrationModel, type LabeledPoint } from "./calibration";
import { findSimilar, type PastCase } from "./similar";

const TF = "5m" as const;
const BAR_MS = TIMEFRAME_MS[TF];
const MAX_HOLD_BARS = 288;

export interface HistoryCase {
  id: number;
  t: number;
  symbol: string;
  strategyId: string;
  strategyName: string;
  side: "long" | "short";
  targetR: number;
  regime: string | null;
  session: string | null;
  features: Features;
  outcome: "win" | "loss" | "timeout";
  outcomeR: number;
  outcomeT: number;
  jevP: number | null;
  jevQuality: number | null;
  jevNewsRisk: number | null;
  /** Null until the case has been put through the gate */
  gatePass: boolean | null;
  /** The opportunity as stored: entry, stop, target, plan and recent bars */
  context: string | null;
  /** The question put to the models, once the gate has passed the case */
  prompt: string | null;
}

export interface ReplayProgress {
  cases: number;
  scored: number;
  /** Cases the gate has judged, with the calibration of their day */
  gated: number;
  passed: number;
  /** Passed cases every model has answered */
  decided: number;
  target: number;
  done: boolean;
}

export interface ReplayStep {
  built: number;
  scored: number;
  asked: number;
  spentUsd: number;
  stoppedBy: "done" | "budget" | "unavailable" | "limit" | "no history";
}

export interface ClassifierReport {
  n: number;
  auc: number;
  winRate: number;
  passRate: number;
  /** Average outcome of everything, and of what the classifier passed */
  avgR: number;
  avgRPassed: number;
}

export interface AiBacktestDeps {
  journal: Journal;
  arena: ModelArena;
  gate: JevGate;
  analyst: Analyst;
  instruments: Map<string, InstrumentSpec>;
  rules: AccountRules;
  session: SessionRules;
  clock: Clock;
  log: ScopedLogger;
  risk: AppConfig["risk"];
  /** Replay only opportunities after this time */
  notBefore?: number;
  /** Passed cases to put to the models */
  target: number;
  /** Whether a model is answering at the moment; one that is not is left out */
  modelUp?: (model: string) => boolean;
  /** Told whether each model answered, so that failures can be tracked */
  onAnswer?: (model: string, answered: boolean) => void;
}

type Row = Record<string, unknown>;

/** What is kept of an opportunity so that its question can be rebuilt. */
interface StoredCase {
  entry: number;
  stop: number;
  target: number;
  riskTicks: number;
  plan: ManagementPlan;
  recent: { time: string; o: number; h: number; l: number; c: number; v: number }[];
}

const fromRow = (r: Row): HistoryCase => ({
  id: r.id as number,
  t: r.t as number,
  symbol: r.symbol as string,
  strategyId: r.strategy_id as string,
  strategyName: r.strategy_name as string,
  side: r.side as "long" | "short",
  targetR: r.target_r as number,
  regime: (r.regime as string) ?? null,
  session: (r.session as string) ?? null,
  features: parseJson<Features>(r.features as string, {}),
  outcome: r.outcome as "win" | "loss" | "timeout",
  outcomeR: r.outcome_r as number,
  outcomeT: r.outcome_t as number,
  jevP: (r.jev_p as number) ?? null,
  jevQuality: (r.jev_quality as number) ?? null,
  jevNewsRisk: (r.jev_news_risk as number) ?? null,
  gatePass: r.gate_pass === null || r.gate_pass === undefined ? null : r.gate_pass === 1,
  context: (r.context as string) ?? null,
  prompt: (r.prompt as string) ?? null,
});

const asPast = (c: HistoryCase): PastCase => ({
  t: c.t,
  symbol: c.symbol,
  features: c.features,
  regime: c.regime,
  session: c.session,
  action: "shadow",
  outcome: c.outcome,
  outcomeR: c.outcomeR,
  outcomeT: c.outcomeT,
});

/** Follow a candidate through the bars after its signal to its outcome. */
export function resolveOutcome(
  bars: Bar[],
  signalIndex: number,
  c: Candidate,
  instrument: InstrumentSpec,
  session: SessionRules,
  flattenMinutes: number,
  atrAt: (i: number) => number
): { outcome: "win" | "loss" | "timeout"; r: number; t: number } | null {
  const fill: FillModel = {
    tickSize: instrument.tickSize,
    slippageTicks: 1,
    limitNeedsTradeThrough: true,
  };
  const dir = c.side === "long" ? 1 : -1;
  const entry = roundToTick(c.entry + dir * instrument.tickSize, instrument.tickSize);
  if ((entry - c.stop) * dir <= 0 || (c.target - entry) * dir <= 0) return null;

  const pos = openSimPosition({
    side: c.side,
    entry,
    stop: c.stop,
    target: c.target,
    entryT: c.t,
    plan: c.plan,
  });

  for (let i = signalIndex + 1; i < bars.length; i++) {
    const bar = bars[i] as Bar;
    const prev = bars[i - 1] as Bar;
    const closeT = bar.t + BAR_MS;

    let exit: ExitEvent | null;
    if (bar.t - prev.t > BAR_MS * 3) {
      // The market closed with the trade open: out at the last price before the break.
      exit = {
        price: marketExitPrice(pos, prev.c, fill),
        reason: "session_end",
        t: prev.t + BAR_MS,
      };
    } else {
      exit = stepPosition(pos, bar, BAR_MS, atrAt(i), fill);
      const flatten = minutesToHardClose(closeT, session) <= flattenMinutes;
      if (!exit && (flatten || i - signalIndex >= MAX_HOLD_BARS)) {
        exit = { price: marketExitPrice(pos, bar.c, fill), reason: "flatten", t: closeT };
      }
    }
    if (!exit) continue;

    const out = settle(
      pos,
      exit.price,
      instrument.tickSize,
      instrument.tickValue,
      instrument.feeRoundTurn
    );
    return {
      outcome:
        exit.reason === "target"
          ? "win"
          : exit.reason === "stop"
            ? out.r > 0
              ? "win"
              : "loss"
            : "timeout",
      r: Number(out.r.toFixed(4)),
      t: exit.t,
    };
  }
  // The data ended with the trade still open; its outcome is not known.
  return null;
}

export class AiBacktest {
  private spent = 0;

  constructor(private deps: AiBacktestDeps) {}

  private get db() {
    return this.deps.journal.db;
  }

  private all(): HistoryCase[] {
    return this.db
      .query<Row, []>("SELECT * FROM history_cases ORDER BY t, id")
      .all()
      .map(fromRow);
  }

  /**
   * Rebuild opportunities from stored price history. Safe to call again as
   * history grows; cases already built are left alone.
   */
  build(): number {
    const { journal, instruments, session, risk, notBefore } = this.deps;
    const strategies = journal.listStrategies(["shadow", "live"]);
    const insert = this.db.query(
      `INSERT INTO history_cases
        (t, symbol, strategy_id, strategy_name, side, target_r, regime, session,
         features, outcome, outcome_r, outcome_t, context)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(symbol, strategy_id, t) DO NOTHING`
    );
    let built = 0;

    for (const instrument of instruments.values()) {
      // The market's own hours, where it keeps them
      const session = sessionFor(this.deps.session, instrument.hours);
      const bars = journal.series(instrument.symbol, TF, notBefore ?? 0, undefined, instrument.tickSize);
      if (bars.length < 500) continue;
      const snapshots = computeSnapshots(bars, instrument.symbol, TF);
      const atrAt = (i: number) => snapshots[i]?.f.atr ?? 0;
      const lastSignal = new Map<string, number>();

      const rows: (string | number | null)[][] = [];
      for (let i = 0; i < bars.length; i++) {
        const snap = snapshots[i];
        if (!snap) continue;
        if (!isTradableTime(snap.closeT, session)) continue;
        if (minutesToHardClose(snap.closeT, session) <= risk.noEntryMinutesBeforeClose) continue;

        for (const s of strategies) {
          const last = lastSignal.get(s.id) ?? -Infinity;
          if (i - last < s.spec.cooldownBars) continue;
          const c = buildCandidate(s.spec, snap, instrument).candidate;
          if (!c) continue;
          lastSignal.set(s.id, i);

          const out = resolveOutcome(
            bars,
            i,
            c,
            instrument,
            session,
            risk.flattenMinutesBeforeClose,
            atrAt
          );
          if (!out) continue;

          // Kept with the case so the question can be written later, in order.
          const recent = bars.slice(Math.max(0, i - 11), i + 1).map((b) => ({
            time: ctTimeString(b.t),
            o: b.o,
            h: b.h,
            l: b.l,
            c: b.c,
            v: b.v,
          }));
          rows.push([
            c.t,
            c.symbol,
            c.strategyId,
            c.strategyName,
            c.side,
            c.targetR,
            c.regime,
            c.session,
            JSON.stringify(c.features),
            out.outcome,
            out.r,
            out.t,
            JSON.stringify({
              pending: true,
              entry: c.entry,
              stop: c.stop,
              target: c.target,
              riskTicks: c.riskTicks,
              plan: c.plan,
              recent,
            }),
          ]);
        }
      }

      const tx = this.db.transaction((items: (string | number | null)[][]) => {
        for (const r of items) built += insert.run(...r).changes;
      });
      tx(rows);
    }
    return built;
  }

  /** The models that can be asked right now. */
  private models(): string[] {
    const up = this.deps.modelUp ?? (() => true);
    return this.deps.arena.models("entry").filter(up);
  }

  /** Passed cases that every model has answered. A model that is down is
   *  left out, and asked what it missed when it comes back. */
  private decided(): number {
    const models = this.models();
    if (models.length === 0) return 0;
    const marks = models.map(() => "?").join(", ");
    return (
      this.db
        .query<{ n: number }, (string | number)[]>(
          `SELECT COUNT(*) AS n FROM (
             SELECT case_id FROM model_decisions
             WHERE role = 'entry' AND case_kind = 'history' AND model IN (${marks})
             GROUP BY case_id HAVING COUNT(DISTINCT model) >= ?
           )`
        )
        .get(...models, models.length)?.n ?? 0
    );
  }

  progress(): ReplayProgress {
    const row = this.db
      .query<{ cases: number; scored: number; gated: number; passed: number }, []>(
        `SELECT COUNT(*) AS cases,
                SUM(CASE WHEN jev_p IS NOT NULL THEN 1 ELSE 0 END) AS scored,
                SUM(CASE WHEN gate_pass IS NOT NULL THEN 1 ELSE 0 END) AS gated,
                SUM(CASE WHEN gate_pass = 1 THEN 1 ELSE 0 END) AS passed
         FROM history_cases`
      )
      .get();
    const cases = row?.cases ?? 0;
    const scored = row?.scored ?? 0;
    const gated = row?.gated ?? 0;
    const passed = row?.passed ?? 0;
    const decided = this.decided();
    return {
      cases,
      scored,
      gated,
      passed,
      decided,
      target: this.deps.target,
      done:
        cases > 0 &&
        (decided >= this.deps.target || (scored >= cases && gated >= cases && decided >= passed)),
    };
  }

  /** How the classifier did on history: can it tell winners from losers? */
  classifier(): ClassifierReport {
    const scored = this.all().filter((c) => c.jevP !== null);
    const points: LabeledPoint[] = scored.map((c) => ({
      p: c.jevP as number,
      win: c.outcomeR > 0,
      r: c.outcomeR,
    }));
    const passed = scored.filter((c) => c.gatePass);
    const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
    return {
      n: scored.length,
      auc: computeAuc(points),
      winRate: avg(points.map((p) => (p.win ? 1 : 0))),
      passRate: scored.length ? passed.length / scored.length : 0,
      avgR: avg(scored.map((c) => c.outcomeR)),
      avgRPassed: avg(passed.map((c) => c.outcomeR)),
    };
  }

  /** Graded classifier scores from history, for calibration before live data exists. */
  labeledPoints(): LabeledPoint[] {
    return this.all()
      .filter((c) => c.jevP !== null)
      .map((c) => ({ p: c.jevP as number, win: c.outcomeR > 0, r: c.outcomeR }));
  }

  /**
   * The classifier's input for a case, built only from what had already
   * resolved when the opportunity appeared.
   */
  private gateInput(
    c: HistoryCase,
    cases: HistoryCase[],
    strategies: Map<string, StrategyRecord>
  ): { input: GateInput; stored: StoredCase } | null {
    const instrument = this.deps.instruments.get(c.symbol);
    const strategy = strategies.get(c.strategyId);
    const stored = parseJson<StoredCase | null>(c.context, null);
    if (!instrument || !strategy || !stored) return null;

    const earlier = cases.filter((x) => x.strategyId === c.strategyId && x.outcomeT < c.t);
    const candidate: Candidate = {
      t: c.t,
      symbol: c.symbol,
      strategyId: c.strategyId,
      strategyName: c.strategyName,
      side: c.side,
      entry: stored.entry,
      stop: stored.stop,
      target: stored.target,
      riskTicks: stored.riskTicks,
      targetR: c.targetR,
      regime: (c.regime ?? "unknown") as Candidate["regime"],
      session: c.session ?? "unknown",
      features: c.features,
      plan: stored.plan,
    };
    const wins = earlier.filter((x) => x.outcomeR > 0).length;
    const sumR = earlier.reduce((a, x) => a + x.outcomeR, 0);
    const here = earlier.filter((x) => x.regime === c.regime && x.session === c.session);
    return {
      stored,
      input: {
        candidate,
        instrument,
        strategyDescription: strategy.spec.description,
        track: {
          samples: earlier.length,
          winRate: earlier.length ? wins / earlier.length : null,
          avgR: earlier.length ? sumR / earlier.length : null,
          probPositiveHere: 0.5,
          observationsHere: here.length,
        },
        similar: findSimilar(c.features, earlier.map(asPast), c.t),
        lessons: [],
        news: { available: false, upcoming: [], headlines: [] },
        calibration: null,
      },
    };
  }

  /**
   * Do some of the replay, in three stages:
   *
   *   1. Score every case with the classifier. This is cheap, and comes
   *      first because the next stage needs all of it.
   *   2. Put each case through the gate as the engine would have on the
   *      day: with a calibration built from the cases resolved before it,
   *      once there are enough, and the raw thresholds until then.
   *   3. Put the cases that passed to the models, newest first, since recent
   *      history is the most relevant and the least likely to have been
   *      seen in training.
   *
   * Stops when `canSpend` says so or the limits are reached, and picks up
   * where it left off next time.
   */
  async step(limits: {
    maxScored: number;
    maxAsked: number;
    budgetUsd?: number;
    canSpend: () => boolean;
  }): Promise<ReplayStep> {
    const { journal, arena, gate, analyst, rules, session, risk, log } = this.deps;
    const out: ReplayStep = { built: 0, scored: 0, asked: 0, spentUsd: 0, stoppedBy: "done" };
    const start = this.spent;
    const overBudget = () =>
      limits.budgetUsd !== undefined && this.spent - start >= limits.budgetUsd;
    const finish = (why: ReplayStep["stoppedBy"]) => {
      out.stoppedBy = why;
      out.spentUsd = this.spent - start;
      return out;
    };

    out.built = this.build();
    const cases = this.all();
    if (cases.length === 0) return finish("no history");
    if (this.progress().done) return finish("done");

    const strategies = new Map(journal.listStrategies().map((s) => [s.id, s]));
    const newestFirst = [...cases].sort((a, b) => b.t - a.t);

    // -- 1. the classifier ----------------------------------------------
    for (const c of newestFirst) {
      if (c.jevP !== null) continue;
      if (out.scored >= limits.maxScored) return finish("limit");
      if (!limits.canSpend()) return finish("unavailable");
      if (overBudget()) return finish("budget");
      const built = this.gateInput(c, cases, strategies);
      if (!built) continue;

      const g = await gate.evaluate(built.input);
      if (!g.ok) {
        log.debug("Replay stopped: classifier unavailable", { error: g.reason });
        return finish("unavailable");
      }
      this.spent += g.costUsd;
      out.scored++;
      this.db
        .query("UPDATE history_cases SET jev_p = ?, jev_quality = ?, jev_news_risk = ? WHERE id = ?")
        .run(g.pRaw, g.quality, g.newsRisk, c.id);
      c.jevP = g.pRaw;
      c.jevQuality = g.quality;
      c.jevNewsRisk = g.newsRisk;
    }
    // A case is judged with the calibration of its day, built from the
    // cases resolved before it. Those are scored last, so nothing is judged
    // until everything is scored.
    if (cases.some((c) => c.jevP === null)) return finish("limit");

    // -- 2. the gate -----------------------------------------------------
    const min = gate.cfg.calibrationMinSamples;
    const oldestFirst = [...cases].sort((a, b) => a.t - b.t);
    let calibration: CalibrationModel | null = null;
    let fittedOn = -1;
    for (const c of oldestFirst) {
      if (c.gatePass !== null) continue;
      const resolved = cases.filter((x) => x.outcomeT < c.t && x.jevP !== null);
      // Refit as the record grows, not for every case.
      if (resolved.length >= min && resolved.length - fittedOn >= 20) {
        calibration = fitCalibration(
          resolved.map((x) => ({ p: x.jevP as number, win: x.outcomeR > 0, r: x.outcomeR })),
          min
        );
        fittedOn = resolved.length;
      }
      const g = decideGate(
        {
          pRaw: c.jevP as number,
          quality: c.jevQuality ?? 0,
          newsRisk: c.jevNewsRisk ?? 0,
          targetR: c.targetR,
        },
        calibration,
        gate.cfg
      );

      let prompt: string | null = null;
      if (g.pass) {
        const built = this.gateInput(c, cases, strategies);
        if (built) {
          prompt = entryPrompt({
            ...built.input,
            gate: { ...g, ok: true, regime: c.regime ?? "unknown", answers: null, costUsd: 0, latencyMs: 0 },
            account: {
              accountType: rules.type,
              dayPnl: 0,
              cushion: rules.maxLossLimit,
              maxLossLimit: rules.maxLossLimit,
              tradesToday: 0,
              maxTradesPerDay: risk.maxTradesPerDay > 0 ? risk.maxTradesPerDay : null,
              minutesToHardClose: minutesToHardClose(c.t, sessionFor(session, this.deps.instruments.get(c.symbol)?.hours)),
              openPositions: [],
            },
            recentBars: built.stored.recent,
            briefing: null,
          });
        }
      }
      const pass = g.pass && prompt !== null;
      this.db
        .query("UPDATE history_cases SET gate_pass = ?, prompt = ? WHERE id = ?")
        .run(pass ? 1 : 0, prompt, c.id);
      c.gatePass = pass;
      c.prompt = prompt;
    }

    // -- 3. the models ---------------------------------------------------
    for (const c of newestFirst) {
      if (!c.gatePass || !c.prompt) continue;
      if (this.progress().decided >= this.deps.target) return finish("done");
      const plan = parseJson<StoredCase | null>(c.context, null)?.plan ?? {};

      for (const model of this.models()) {
        if (arena.has("entry", model, "history", c.id)) continue;
        if (out.asked >= limits.maxAsked) return finish("limit");
        if (!limits.canSpend()) return finish("unavailable");
        if (overBudget()) return finish("budget");

        let res;
        try {
          res = await analyst.decideEntryFromPrompt(c.prompt, plan, model, "entry-replay");
        } catch (e) {
          log.debug(`Replay: ${model} failed`, { error: errorMessage(e) });
          this.deps.onAnswer?.(model, false);
          continue;
        }
        this.deps.onAnswer?.(model, res.ok);
        if (!res.ok) continue;
        this.spent += res.value.costUsd;
        out.asked++;
        arena.record({
          role: "entry",
          model,
          caseKind: "history",
          caseId: c.id,
          t: this.deps.clock.now(),
          decision: res.value.decision,
          confidence: res.value.confidence,
          detail: res.value.thesis,
          costUsd: res.value.costUsd,
          latencyMs: res.value.latencyMs,
          acted: false,
          outcomeR: c.outcomeR,
        });
      }
    }
    return finish("done");
  }
}
