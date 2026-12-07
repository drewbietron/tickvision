/**
 * Dashboard server.
 *
 * Serves the dashboard and a read-only JSON API, plus a handful of control
 * actions (halt, resume, kill switch, approve). It binds to loopback by
 * default. Because a browser on this machine can be made to send requests to
 * localhost by any web page, control actions need a token that only the
 * dashboard page is given, and every request's Host is checked.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { computeMetrics, type Metrics } from "../backtest/metrics";
import type { AppConfig } from "../core/config";
import { getInstrument } from "../core/instruments";
import { errorMessage, type ScopedLogger } from "../core/logger";
import {
  RTH_CLOSE_MIN,
  RTH_OPEN_MIN,
  ctDateString,
  ctParts,
  ctTimeString,
  isTradableTime,
  minutesSinceSessionOpen,
  parseHm,
  tradingDay,
} from "../core/time";
import type { Timeframe } from "../core/types";
import type { Engine } from "../engine/engine";
import { OpenRouterClient } from "../clients/openrouter";
import { ASK_PURPOSE, askMessages, parseAsk } from "../intelligence/ask";
import { DEFAULT_VOICE, SpeechStream, VOICES, findVoice, takeSentences, type Voice } from "../intelligence/speech";
import { reliabilityBins, type LabeledPoint } from "../learning/calibration";
import { DEFAULT_ARENA_OPTIONS } from "../learning/arena";
import {
  NEAR_MISS_STAGES,
  compareNoise,
  contenders,
  gateSentence,
  gradeGate,
  nearMisses,
  noiseSentence,
  searchStats,
  summarize,
} from "../learning/edge";
import { judge, type BacktestSummary, type IdeaReport } from "../learning/lab";
import { headline, opportunity } from "../learning/opportunity";
import { DEFAULT_PRODUCTION, judgeProduction } from "../learning/production";
import { rulesFor } from "../topstep/rules";
import { SESSION_WINDOWS, profileSeries, type SessionWindow } from "../market/profile";
import { healthOf } from "./health";
import type { AccountSettings, StrategyRecord, TradeRow } from "../storage/journal";
import { describeSpec, validateSpec } from "../strategies/dsl";

const DASHBOARD_DIR = join(import.meta.dir, "dashboard");
const VENDOR_CHART = join(
  import.meta.dir,
  "../../node_modules/lightweight-charts/dist/lightweight-charts.standalone.production.js"
);

const CSS = "text/css; charset=utf-8";
const JS = "text/javascript; charset=utf-8";
const dashboardFile = (file: string, type: string) => ({ path: join(DASHBOARD_DIR, file), type });

// The console at / changes nothing about trading: a question asked on it is
// answered from a snapshot, and an idea added on it joins the lab's forward
// test, which never trades until the idea proves itself. The controls
// (account, settings, payouts, halt and kill switch) are on the classic
// dashboard at /classic.
const STATIC: Record<string, { path: string; type: string }> = {
  "/styles.css": dashboardFile("styles.css", CSS),
  "/app.js": dashboardFile("app.js", JS),
  "/lib.js": dashboardFile("lib.js", JS),
  "/profile.js": dashboardFile("profile.js", JS),
  "/views.js": dashboardFile("views.js", JS),
  "/edge.js": dashboardFile("edge.js", JS),
  "/ask.js": dashboardFile("ask.js", JS),
  "/hypothetical.js": dashboardFile("hypothetical.js", JS),
  "/classic/styles.css": dashboardFile("classic/styles.css", CSS),
  "/classic/app.js": dashboardFile("classic/app.js", JS),
  "/classic/charts.js": dashboardFile("classic/charts.js", JS),
  "/vendor/lightweight-charts.js": { path: VENDOR_CHART, type: JS },
};

const PAGES: Record<string, string> = {
  "/": "index.html",
  "/index.html": "index.html",
  "/classic": "classic/index.html",
  "/classic/": "classic/index.html",
};

const SECURITY_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...SECURITY_HEADERS },
  });
}

const intParam = (url: URL, name: string, fallback: number, max: number): number => {
  const raw = Number(url.searchParams.get(name));
  return Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), max) : fallback;
};

/** Read account settings sent from the dashboard, keeping only what is valid. */
export function parseSettings(raw: unknown): { settings: AccountSettings } | { error: string } {
  if (typeof raw !== "object" || raw === null) return { error: "No settings were sent" };
  const r = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const clear = (v: unknown) => v === null || v === "";

  if ("type" in r) {
    if (clear(r.type)) out.type = undefined;
    else if (["combine", "xfa", "practice"].includes(String(r.type))) out.type = r.type;
    else return { error: "The kind of account must be combine, xfa or practice" };
  }
  if ("size" in r) {
    if (clear(r.size)) out.size = undefined;
    else if ([50_000, 100_000, 150_000].includes(Number(r.size))) out.size = Number(r.size);
    else return { error: "The account size must be 50000, 100000 or 150000" };
  }
  if ("payoutPath" in r) {
    if (clear(r.payoutPath)) out.payoutPath = undefined;
    else if (["standard", "consistency"].includes(String(r.payoutPath))) out.payoutPath = r.payoutPath;
    else return { error: "The payout path must be standard or consistency" };
  }
  for (const key of ["payoutCapDoubled", "dailyLossLimit"] as const) {
    if (!(key in r)) continue;
    if (clear(r[key])) out[key] = undefined;
    else if (typeof r[key] === "boolean") out[key] = r[key];
    else return { error: `${key} must be true or false` };
  }
  if ("lossFloor" in r) {
    if (clear(r.lossFloor)) out.lossFloor = undefined;
    else if (Number.isFinite(Number(r.lossFloor))) out.lossFloor = Number(r.lossFloor);
    else return { error: "The loss limit level must be a number" };
  }
  return { settings: out as AccountSettings };
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Performance summary over closed trades. */
function performance(trades: TradeRow[]) {
  const closed = trades.filter((t) => t.status === "closed" && t.rMultiple !== null);
  const m = computeMetrics(
    closed.map((t) => ({ r: t.rMultiple as number, tradingDay: t.tradingDay }))
  );
  const pnl = closed.reduce((a, t) => a + (t.pnl ?? 0), 0);
  const fees = closed.reduce((a, t) => a + (t.fees ?? 0), 0);
  const wins = closed.filter((t) => (t.pnl ?? 0) > 0);
  const losses = closed.filter((t) => (t.pnl ?? 0) <= 0);
  const avg = (xs: TradeRow[]) =>
    xs.length ? xs.reduce((a, t) => a + (t.pnl ?? 0), 0) / xs.length : 0;
  return {
    trades: closed.length,
    wins: wins.length,
    losses: losses.length,
    winRate: m.winRate,
    avgR: m.avgR,
    totalR: m.totalR,
    profitFactor: m.profitFactor,
    maxDrawdownR: m.maxDrawdownR,
    pnl,
    fees,
    avgWin: avg(wins),
    avgLoss: avg(losses),
  };
}

/** The figures the console shows from a set of backtest results. */
const brief = (m: Metrics) => ({
  trades: m.trades,
  winRate: m.winRate,
  avgR: m.avgR,
  profitFactor: m.profitFactor,
  tStat: m.tStat,
  avgBarsHeld: m.avgBarsHeld,
});

function ideaResult(r: IdeaReport) {
  const bt = r.backtest;
  const best = r.variations.best;
  return {
    id: r.id,
    name: r.name,
    verdict: r.verdict,
    backtest: {
      symbols: bt.symbols,
      from: bt.from,
      to: bt.to,
      all: brief(bt.all),
      inSample: brief(bt.inSample),
      outSample: brief(bt.outSample),
    },
    variations: {
      tested: r.variations.tested,
      admitted: r.variations.admitted,
      best: best
        ? { ...best, inSample: brief(best.inSample), outSample: brief(best.outSample) }
        : null,
    },
  };
}

/** Longest idea the console sends to be written as a strategy */
const MAX_IDEA = 2000;
/**
 * About a month of order flow: enough for a strategy firing once or twice a
 * day across the markets to reach the 30 trades the lab needs to judge it.
 */
const FLOW_DAYS_WANTED = 20;

export interface DashboardServer {
  url: string;
  port: number;
  stop(): void;
}

export function startServer(
  engine: Engine,
  config: AppConfig,
  log: ScopedLogger
): DashboardServer {
  const token = randomBytes(24).toString("hex");
  const journal = engine.journal;
  const mode = () => engine.trades.mode;

  /** Projections already made, by strategy; the record of nine years does not change in a quarter of an hour. */
  const projections = new Map<string, { at: number; value: unknown }>();
  const projecting = new Map<string, { startedAt: number; done: boolean }>();
  const PROJECTION_TTL_MS = 15 * 60_000;

  function state() {
    const status = engine.status();
    const now = status.now;
    // The account in use only. Another account's results are its own.
    const all = journal.closedTrades({ mode: mode(), account: journal.account });
    const today = tradingDay(now);

    return {
      status,
      account: engine.risk.snapshot(now),
      program: engine.desk.program(),
      limits: engine.limits(),
      positions: engine.trades.openTrades().map((t) => ({
        ...t,
        openR: engine.trades.openR(t.symbol),
        barsHeld: engine.trades.barsHeld(t.symbol),
      })),
      approvals: engine.pendingApprovals().map((a) => ({
        candidateId: a.candidateId,
        symbol: a.candidate.symbol,
        side: a.candidate.side,
        strategy: a.candidate.strategyName,
        entry: a.candidate.entry,
        stop: a.candidate.stop,
        target: a.candidate.target,
        targetR: a.candidate.targetR,
        qty: a.qty,
        contract: a.vehicle,
        riskUsd: a.riskUsd,
        thesis: a.thesis,
        confidence: a.confidence,
        expiresAt: a.expiresAt,
      })),
      watchlist: engine.watchlist(),
      performance: {
        all: performance(all),
        today: performance(all.filter((t) => t.tradingDay === today)),
      },
      accounts: accounts(now),
    };
  }

  /**
   * Every allowed account, for the console's account switcher: the one the
   * engine runs on, the real-money accounts traded beside it with their own
   * numbers, and the rest with the balance Topstep reports.
   */
  function accounts(now: number) {
    const today = tradingDay(now);
    return engine.desk.allowedListing().map((a) => {
      const main = a.id === engine.desk.selectedId;
      const book = engine.books.find((b) => b.id === a.id);
      const role = a.type === "practice" ? "practice" : "real";
      if (main) {
        const detail =
          mode() !== "live"
            ? "On paper: every setup, on simulated fills"
            : role === "practice"
              ? "Takes every setup as a real order, to learn"
              : "Takes cleared strategies only";
        return { id: a.id, name: a.name, role, kind: a.type, main: true, traded: true, balance: engine.risk.state.balance, detail };
      }
      if (book) {
        const closed = book.journal.closedTrades({ mode: mode(), account: book.journal.account });
        return {
          id: a.id,
          name: a.name,
          role,
          kind: a.type,
          main: false,
          traded: book.ready,
          balance: book.risk.state.balance,
          detail: book.ready ? "Takes cleared strategies only, beside the Practice account" : book.desk.detail,
          view: {
            account: book.risk.snapshot(now),
            positions: book.trades.openTrades().map((t) => ({ ...t, openR: book.trades.openR(t.symbol), barsHeld: book.trades.barsHeld(t.symbol) })),
            performance: { all: performance(closed), today: performance(closed.filter((t) => t.tradingDay === today)) },
          },
        };
      }
      return {
        id: a.id,
        name: a.name,
        role,
        kind: a.type,
        main: false,
        traded: false,
        balance: a.balance,
        detail:
          mode() !== "live"
            ? "Not traded: the engine is on paper"
            : role === "practice"
              ? "Not traded: one Practice account is traded at a time"
              : "Not traded: real-money accounts are traded beside a Practice account",
      };
    });
  }

  function funnel(day: string) {
    const row = journal.db
      .query<
        { found: number; scored: number; screened: number; analyzed: number; taken: number; traded: number },
        [string]
      >(
        `SELECT COUNT(*) AS found,
                SUM(CASE WHEN jev_p IS NOT NULL THEN 1 ELSE 0 END) AS scored,
                SUM(CASE WHEN gate_pass = 1 THEN 1 ELSE 0 END) AS screened,
                SUM(CASE WHEN llm_decision IS NOT NULL THEN 1 ELSE 0 END) AS analyzed,
                SUM(CASE WHEN llm_decision = 'take' THEN 1 ELSE 0 END) AS taken,
                SUM(CASE WHEN action = 'traded' THEN 1 ELSE 0 END) AS traded
         FROM candidates WHERE trading_day = ?`
      )
      .get(day);
    return {
      day,
      analyzed: row?.analyzed ?? 0,
      stages: [
        { key: "found", label: "Found by scouts", n: row?.found ?? 0 },
        { key: "scored", label: "Scored by classifier", n: row?.scored ?? 0 },
        { key: "screened", label: "Passed classifier", n: row?.screened ?? 0 },
        { key: "taken", label: "Approved by analyst", n: row?.taken ?? 0 },
        { key: "traded", label: "Traded", n: row?.traded ?? 0 },
      ],
    };
  }

  function strategies() {
    const production = new Map(engine.refreshProduction().map((v) => [v.id, v]));
    return journal.listStrategies().map((s) => {
      const bt = s.backtest as BacktestSummary | null;
      const prod = production.get(s.id);
      const fwd = journal.shadowStats(s.id, 200);
      const real = performance(journal.closedTrades({ mode: mode(), strategyId: s.id }));
      const posterior = engine.bandit.strategyPosterior(s.id);
      return {
        id: s.id,
        name: s.name,
        status: s.status,
        origin: s.origin,
        side: s.spec.side,
        description: s.spec.description,
        notes: s.notes,
        createdAt: s.createdAt,
        backtest: bt
          ? {
              trades: bt.all.trades,
              winRate: bt.all.winRate,
              avgR: bt.all.avgR,
              profitFactor: bt.all.profitFactor,
              inSampleAvgR: bt.inSample.avgR,
              outSampleAvgR: bt.outSample.avgR,
              outSampleTrades: bt.outSample.trades,
              avgBarsHeld: bt.all.avgBarsHeld,
            }
          : null,
        forward: {
          n: fwd.n,
          winRate: fwd.n ? fwd.wins / fwd.n : null,
          avgR: fwd.n ? fwd.sumR / fwd.n : null,
        },
        real: { trades: real.trades, pnl: real.pnl, avgR: real.avgR },
        realOrders: prod ? { cleared: prod.cleared, reason: prod.reason } : null,
        belief: {
          mean: posterior.mean,
          sd: posterior.sd,
          n: posterior.n,
          probPositive: engine.bandit.strategyProbPositive(s.id),
        },
        contexts: engine.bandit.contexts(s.id).map((c) => ({
          regime: c.regime,
          session: c.session,
          mean: c.posterior.mean,
          n: c.posterior.n,
          probPositive: c.probPositive,
        })),
      };
    });
  }

  /**
   * How close the system is to an edge: the verdict, what is nearest to
   * trading, where the search's ideas die, and the owner's own ideas.
   * See src/learning/edge.ts.
   */
  /**
   * When real money could start, and for how much; see opportunity.ts.
   * Strategies still in shadow testing are judged as if promoted, so the
   * view shows everything else they would need.
   */
  function realMoney() {
    const now = Date.now();
    const experiments = journal.experimentCount();
    const ctx = {
      lab: engine.lab.criteria,
      production: DEFAULT_PRODUCTION,
      experiments,
      minAvgHoldBars: config.compliance.minAvgHoldBars,
      now,
    };
    const target = engine.desk.realMoneyAccount();
    // A fresh account's room is its whole loss limit.
    const rules = target?.rules ?? rulesFor("combine", 50_000);
    const account = {
      name: target?.name ?? "a 50K Trading Combine",
      riskUsd: Math.min(config.risk.riskPerTradePct * rules.maxLossLimit, config.risk.maxRiskPerTradeUsd),
      assumed: !target,
    };
    const days = journal.tradingDays();
    const daysSince = (t: number) => days.filter((d) => d.firstT >= t).length;

    const historyMet = (o: ReturnType<typeof opportunity>) => Number(o.checks.find((c) => c.key === "history")?.met ?? false);
    const list = journal
      .listStrategies(["live", "shadow"])
      .map((r) => {
        const fwd = journal.shadowStats(r.id, 200);
        return opportunity({
          verdict: judgeProduction(r, journal.forwardDays(r.id), ctx),
          status: r.status,
          side: r.spec.side,
          backtest: r.backtest as BacktestSummary | null,
          liveAvgR: fwd.n ? fwd.sumR / fwd.n : null,
          daysWatched: daysSince(r.createdAt),
          minDays: DEFAULT_PRODUCTION.minDays,
          minOutcomes: DEFAULT_PRODUCTION.minOutcomes,
          account,
          maxTradesPerDay: config.risk.maxTradesPerDay > 0 ? config.risk.maxTradesPerDay : Infinity,
        });
      })
      .sort(
        (a, b) =>
          Number(b.cleared) - Number(a.cleared) ||
          (a.etaDays ?? Infinity) - (b.etaDays ?? Infinity) ||
          historyMet(b) - historyMet(a) ||
          (b.byHistory?.avgR ?? -Infinity) - (a.byHistory?.avgR ?? -Infinity)
      );
    return { account, headline: headline(list, experiments), strategies: list, criteria: DEFAULT_PRODUCTION };
  }

  function edge() {
    const st = engine.status();
    const now = st.now;
    const lab = engine.lab;
    const c = lab.criteria;
    const minHold = config.compliance.minAvgHoldBars;
    const experiments = journal.experimentCount();
    const records = journal.listStrategies();
    const inPlay = records.filter((r) => r.status === "shadow" || r.status === "live");
    const forwardOf = (r: StrategyRecord) => journal.shadowStats(r.id, 60);
    const days = journal.tradingDays();
    const daysSince = (t: number) => days.filter((d) => d.firstT >= t).length;

    const list = contenders(
      inPlay.map((r) => ({
        id: r.id,
        name: r.name,
        origin: r.origin,
        status: r.status,
        side: r.spec.side,
        symbols: r.spec.symbols ?? null,
        backtest: r.backtest as BacktestSummary | null,
        forward: forwardOf(r),
        forwardDays: daysSince(r.createdAt),
        probPositive: engine.bandit.strategyProbPositive(r.id),
      })),
      c,
      experiments,
      minHold
    );
    const search = searchStats(journal.experimentStages(), journal.experimentCount(now - 86_400_000), c);
    const misses = nearMisses(journal.experimentsAt(NEAR_MISS_STAGES, 400), 12);
    const champion = engine.arena.championInfo("entry").model;
    const steps = journal.stepOutcomes(champion);
    const gate = gradeGate(journal.gateCases(), {
      evidence: config.arena.evidence,
      scale: DEFAULT_ARENA_OPTIONS.effectScale,
      minCases: 30,
    });
    // The last 30 days: the history and the lab's ideas have moved on since before that.
    const noise = compareNoise(journal.noiseTests(now - 30 * 86_400_000), {
      evidence: config.arena.evidence,
      scale: DEFAULT_ARENA_OPTIONS.effectScale,
      minCases: 30,
    });
    const verdict = summarize({ contenders: list, nearMisses: misses, search, steps, gate, noise, production: engine.refreshProduction() });

    // The strategy nearest to trading, not the one with the most outcomes:
    // a long record of losing is not progress.
    const nearest = list.find((x) => x.status === "shadow");
    const graded = engine.arena.stats("entry").find((m) => m.model === champion)?.graded ?? 0;
    const calibrated = st.calibration?.n ?? 0;
    const milestones = [
      {
        key: "forward",
        label: "Nearest strategy's forward test",
        have: nearest?.forward.n ?? 0,
        need: c.promoteMinForward,
        good: nearest?.met === 3,
        note: nearest ? `${nearest.name}. ${nearest.next}.` : "Nothing is forward-testing",
      },
      {
        key: "calibration",
        label: "Classifier outcomes graded",
        have: calibrated,
        need: config.pipeline.calibrationMinSamples,
        good: calibrated >= config.pipeline.calibrationMinSamples,
        note: st.calibration
          ? `AUC ${st.calibration.auc.toFixed(2)} (0.50 is a coin flip); ${st.calibration.trusted ? "its probabilities are trusted" : "not trusted yet"}`
          : "Grading starts when outcomes arrive",
      },
      {
        key: "models",
        label: "Model decisions graded",
        have: graded,
        need: config.arena.minSamples,
        good: graded >= config.arena.minSamples,
        note: "Before the models can be compared on their results",
      },
      (() => {
        const flow = journal.flowDays();
        return {
          key: "flow",
          label: "Order flow recorded, trading days",
          have: flow.days,
          need: FLOW_DAYS_WANTED,
          good: flow.days >= FLOW_DAYS_WANTED,
          note: flow.since
            ? `Since ${ctDateString(flow.since)}. Strategies that read order flow can only be backtested on days it was recorded`
            : "Starts when the engine is next connected to the live trade stream",
        };
      })(),
      {
        key: "replay",
        label: "History replayed to the models",
        have: st.replay.decided,
        need: st.replay.target,
        good: st.replay.target > 0 && st.replay.decided >= st.replay.target,
        note: "Past opportunities put to every model, graded on what happened",
      },
    ];

    const ideas = records
      .filter((r) => r.origin === "user")
      .reverse()
      .map((r) => {
        const bt = r.backtest as BacktestSummary | null;
        const fwd = forwardOf(r);
        return {
          id: r.id,
          name: r.name,
          status: r.status,
          side: r.spec.side,
          description: r.spec.description,
          createdAt: r.createdAt,
          notes: r.notes,
          rules: describeSpec(r.spec),
          backtest: bt
            ? {
                verdict: judge(bt, c, experiments, minHold),
                inSample: brief(bt.inSample),
                outSample: brief(bt.outSample),
                all: brief(bt.all),
              }
            : null,
          forward: { n: fwd.n, avgR: fwd.n ? fwd.sumR / fwd.n : null, need: c.promoteMinForward },
          probPositive: engine.bandit.strategyProbPositive(r.id),
          next: list.find((x) => x.id === r.id)?.next ?? r.notes ?? "",
          variations: journal.variationsOf(r.id),
        };
      });

    return {
      now,
      ...verdict,
      milestones,
      lab: {
        enabled: config.lab.enabled,
        running: st.lab.running,
        lastAt: st.lab.last?.at ?? null,
        everyMin: config.lab.intervalMinutes,
        ideationDueAt: lab.ideationDueAt || null,
        // Where the pass under way has got to, and what the last one did
        progress: st.lab.progress,
        last: st.lab.last
          ? {
              at: st.lab.last.at,
              tested: st.lab.last.tested,
              admitted: st.lab.last.passed.length,
              repeats: st.lab.last.repeats,
              refreshed: st.lab.last.evaluated,
              skipped: st.lab.last.skipped,
            }
          : null,
        history: st.lab.history,
      },
      criteria: c,
      search,
      contenders: list,
      nearMisses: misses,
      steps,
      gate: { ...gate, sentence: gateSentence(gate) },
      noise: { ...noise, sentence: noiseSentence(noise) },
      champion,
      ideas,
    };
  }

  function learning() {
    const points: LabeledPoint[] = journal
      .labeledCandidates({ requireJev: true, limit: 2000 })
      .filter((c) => c.jevP !== null && c.outcomeR !== null)
      .map((c) => ({
        p: c.jevP as number,
        win: (c.outcomeR as number) > 0,
        r: c.outcomeR as number,
      }));
    const model = engine.calibrationModel();
    return {
      calibration: model
        ? {
            n: model.n,
            auc: model.auc,
            baseRate: model.baseRate,
            trusted: model.trusted,
            brierRaw: model.brierRaw,
            brierCalibrated: model.brierCalibrated,
            avgWinR: model.avgWinR,
            avgLossR: model.avgLossR,
            blocks: model.blocks,
          }
        : null,
      bins: reliabilityBins(points, 10),
      minSamples: config.pipeline.calibrationMinSamples,
      lessons: engine.lessons.all(100),
      experiments: journal.recentExperiments(60),
      experimentCount: journal.experimentCount(),
      lab: engine.status().lab,
    };
  }

  function models() {
    const a = config.arena;
    const ideation = a.enabled ? a.ideationModels : [config.ai.researchModel];
    const role = (r: "entry" | "review") => {
      const stats = engine.arena.stats(r);
      const champion = engine.arena.championInfo(r);
      const best = [...stats]
        .filter((s) => s.graded >= a.minSamples)
        .sort((x, y) => y.netValue - x.netValue)[0];
      return {
        champion,
        minSamples: a.minSamples,
        equalSamples: a.equalSamples,
        evidence: a.evidence,
        marginR: a.marginR,
        // The bar every model has to clear: doing without an LLM at all.
        baseline: stats.find((s) => s.model === champion.model)?.baseline ?? 0,
        best: best?.model ?? null,
        models: stats.map((s) => ({
          ...s,
          vsChampion: s.vsChampion
            ? {
                n: s.vsChampion.n,
                diff: s.vsChampion.diff,
                disagreement: s.vsChampion.disagreement,
                pBetter: s.vsChampion.pBetter,
                evidenceBetter: s.vsChampion.evidenceBetter,
                evidenceNotWorse: s.vsChampion.evidenceNotWorse,
              }
            : null,
        })),
      };
    };
    return {
      comparing: a.enabled,
      entry: role("entry"),
      review: role("review"),
      ideation: engine.arena.ideationStats(ideation),
      changes: engine.arena.changes(30),
      replay: { progress: engine.replay.progress(), classifier: engine.replay.classifier() },
    };
  }

  function costs() {
    const now = engine.status().now;
    const day = 86_400_000;
    const daily = journal.aiDailySpend(30);
    const last7 = daily.slice(-7);
    const avgDaily = last7.length
      ? last7.reduce((a, d) => a + d.cost, 0) / last7.length
      : 0;
    return {
      ai: engine.status().ai,
      classifier: engine.status().classifier,
      today: journal.aiBreakdown(now - day),
      month: journal.aiBreakdown(now - 30 * day),
      daily,
      // Markets trade about 21.7 days a month; research also runs on weekends.
      projectedMonthly: avgDaily * 30,
      simulated: config.ai.stub,
      ask: askStatus(),
    };
  }

  /**
   * Bars for profiles, running on to now: later trade decides whether a point
   * of control is still naked. Five-minute bars are stored when they close;
   * the minute bars since then fill in the one still forming.
   */
  function profileBars(symbol: string, start: number, now: number) {
    const spec = getInstrument(symbol);
    const bars = journal.series(spec.symbol, "5m", start, now, spec.tickSize);
    const last5 = bars.at(-1)?.t;
    if (last5 !== undefined) {
      bars.push(...journal.series(spec.symbol, "1m", last5 + 300_000, now, spec.tickSize));
    }
    return bars;
  }

  /** Market profiles for a run of sessions. See src/market/profile.ts. */
  function profile(url: URL): Response {
    const q = url.searchParams;
    const symbol = (q.get("symbol") ?? "").toUpperCase();
    if (!config.symbols.includes(symbol)) return json({ error: "Unknown symbol" }, 400);

    const session = q.get("session") ?? "rth";
    let window: SessionWindow;
    if (session === "custom") {
      try {
        window = { startMin: parseHm(q.get("start") ?? ""), endMin: parseHm(q.get("end") ?? "") };
      } catch (e) {
        return json({ error: errorMessage(e) }, 400);
      }
      if (window.startMin === window.endMin) return json({ error: "The session must not start and end at the same time" }, 400);
    } else if (session in SESSION_WINDOWS) {
      window = SESSION_WINDOWS[session as keyof typeof SESSION_WINDOWS];
    } else {
      return json({ error: "The session must be rth, eth, on or custom" }, 400);
    }

    const periodMin = Number(q.get("period") ?? 30);
    if (![5, 10, 15, 30, 60].includes(periodMin)) {
      return json({ error: "The period must be 5, 10, 15, 30 or 60 minutes" }, 400);
    }
    const isDay = (d: string | undefined) => d === undefined || /^\d{4}-\d{2}-\d{2}$/.test(d);
    const from = q.get("from") || undefined;
    const to = q.get("to") || undefined;
    if (!isDay(from) || !isDay(to)) return json({ error: "Days are written YYYY-MM-DD" }, 400);
    const rowRaw = q.get("rowTicks");
    const rowTicks = rowRaw && rowRaw !== "auto" ? Number(rowRaw) : null;
    if (rowTicks !== null && !(Number.isInteger(rowTicks) && rowTicks >= 1 && rowTicks <= 10_000)) {
      return json({ error: "The row height must be a whole number of ticks" }, 400);
    }

    const now = engine.status().now;
    const DAY = 86_400_000;
    const count = intParam(url, "days", 1, 60);
    const toMs = to ? Date.parse(`${to}T12:00:00Z`) : now;
    // Room for the session before the first one, across a weekend or holiday.
    const start = from ? Date.parse(`${from}T12:00:00Z`) - 5 * DAY : toMs - (Math.ceil(count * 1.5) + 7) * DAY;
    if (toMs - start > 100 * DAY) return json({ error: "Ask for at most about 90 days at a time" }, 400);

    const bars = profileBars(symbol, start, now);
    const spec = getInstrument(symbol);
    const series = profileSeries(bars, {
      tickSize: spec.tickSize,
      rowTicks,
      targetRows: Math.max(intParam(url, "rows", 80, 400), 10),
      periodMin,
      window,
      from,
      to,
      count: from ? undefined : count,
      composite: q.get("mode") === "composite",
      classify: session === "rth",
      now,
    });
    const first = journal.seriesFirstTime(spec.symbol, "5m");
    const last = bars.at(-1);
    return json({
      symbol,
      name: spec.name,
      tickSize: spec.tickSize,
      session,
      window,
      periodMin,
      rowTicks: series.rowTicks,
      rowSize: series.rowSize,
      available: { first: first ? tradingDay(first) : null, last: last ? tradingDay(last.t) : null },
      last: last ? { t: last.t, price: last.c } : null,
      sessions: series.sessions,
      composite: series.composite,
      now,
    });
  }

  // ---------------------------------------------------------------- asking

  // Its own client and budget: the ledger it checks counts only questions
  // and their speech, and the trading AI's ledger leaves them out.
  const askLedger = journal.ledger({ only: ASK_PURPOSE });
  const asker = new OpenRouterClient({
    apiKey: config.ai.stub ? "" : config.ai.apiKey,
    baseUrl: config.ai.baseUrl,
    clock: { now: () => Date.now() },
    ledger: askLedger,
    dailyBudgetUsd: config.ask.dailyBudgetUsd,
    monthlyBudgetUsd: config.ask.monthlyBudgetUsd,
  });
  let asking = false;
  let translating = false;

  // Spoken answers: each is an MP3 stream the console fetches by an id
  // handed out with the answer, unguessable and dropped after two minutes.
  const speeches = new Map<string, SpeechStream>();
  function speechFor(voice: Voice): { id: string; speech: SpeechStream } {
    const id = randomBytes(18).toString("hex");
    const speech = new SpeechStream({
      apiKey: config.ai.apiKey,
      baseUrl: config.ai.baseUrl,
      voice,
      ledger: askLedger,
      clock: { now: () => Date.now() },
      allowed: () => asker.status().available,
      onError: (message) => log.warn(`Speech failed: ${message}`),
    });
    speeches.set(id, speech);
    // Long enough to be played, and replayed by a media player asking twice.
    setTimeout(() => speeches.delete(id), 120_000);
    return { id, speech };
  }
  const voiceOf = (id: string | undefined) => findVoice(id) ?? findVoice(config.ask.voice) ?? (findVoice(DEFAULT_VOICE) as Voice);

  function askStatus() {
    const st = asker.status();
    return {
      model: config.ask.model,
      voice: voiceOf(undefined).id,
      simulated: config.ai.stub,
      available: config.ai.stub || st.available,
      reason: config.ai.stub ? null : st.reason,
      spentToday: st.spentToday,
      spentMonth: st.spentMonth,
      dailyBudgetUsd: st.dailyBudgetUsd,
      monthlyBudgetUsd: st.monthlyBudgetUsd,
    };
  }

  /** What the engine sees right now, in terms a model can read back aloud. */
  function askSnapshot() {
    const s = state();
    const now = s.status.now;
    const today = tradingDay(now);
    const at = (t: number | null | undefined) => (t ? `${ctDateString(t)} ${ctTimeString(t)} CT` : null);
    const m = ctParts(now).minuteOfDay;
    const session = { hardCloseMin: config.risk.hardCloseMin, holidays: new Set(config.risk.holidays) };
    const a = s.account;
    const DAY = 86_400_000;

    const profiles = s.status.symbols.map((symbol) => {
      const spec = getInstrument(symbol);
      const bars = profileBars(symbol, now - 16 * DAY, now);
      const common = { tickSize: spec.tickSize, rowTicks: null, targetRows: 120, periodMin: 30, now };
      const rth = profileSeries(bars, { ...common, window: SESSION_WINDOWS.rth, count: 8, classify: true });
      const eth = profileSeries(bars, { ...common, window: SESSION_WINDOWS.eth, count: 1 });
      const prior = rth.sessions.filter((x) => x.complete).at(-1);
      const globex = eth.sessions.at(-1);
      return {
        symbol,
        lastRegularHours: prior
          ? { day: prior.key, poc: prior.value.poc, valueHigh: prior.value.vah, valueLow: prior.value.val, high: prior.high, low: prior.low, close: prior.close, shape: prior.dayType }
          : null,
        globexToday: globex
          ? { day: globex.key, developing: !globex.complete, poc: globex.value.poc, valueHigh: globex.value.vah, valueLow: globex.value.val, high: globex.high, low: globex.low, openedVsPriorValue: globex.openedVs?.value ?? null }
          : null,
        nakedRegularHoursPOCs: rth.sessions.filter((x) => x.naked && x.complete).map((x) => ({ day: x.key, poc: x.value.poc })),
      };
    });

    return {
      time: at(now),
      market: !isTradableTime(now, session) ? "closed to this account" : m >= RTH_OPEN_MIN && m < RTH_CLOSE_MIN ? "regular trading hours" : "overnight Globex session",
      mode: s.status.mode === "live" ? "live orders to Topstep" : "paper trading, simulated fills",
      autonomy: s.status.autonomy === "approve" ? "each trade waits for the user's approval" : "trades on its own",
      account: {
        name: s.status.account.selected?.name ?? null,
        kind: a.accountType,
        size: a.accountSize,
        balance: a.balance,
        pnlToday: a.dayPnl,
        realizedToday: a.dayRealized,
        openPnl: a.unrealized,
        dailyLossBudget: a.dailyLossBudget,
        cushionAboveLossLimit: a.cushion,
        profitTarget: a.profitTarget,
        totalProfit: a.totalProfit,
        tradesToday: a.maxTradesPerDay ? `${a.tradesToday} of ${a.maxTradesPerDay}` : `${a.tradesToday}, no cap`,
        halted: a.halted ? a.haltReason ?? "yes" : false,
        minutesUntilPositionsMustBeFlat: a.tradable ? a.minutesToHardClose : null,
      },
      program: s.program?.objective ?? null,
      tradingAi: s.status.ai.available ? "available" : `unavailable: ${s.status.ai.reason}`,
      marketData: s.status.feed.connected ? (s.status.feed.streaming ? "live" : "one-minute bars") : "offline",
      openPositions: s.positions.map((p) => ({
        symbol: p.symbol,
        side: p.side,
        contracts: p.qty,
        strategy: p.strategyName,
        entry: p.entryPrice,
        stop: p.stopPrice,
        target: p.targetPrice,
        openR: p.openR,
        opened: at(p.entryT),
        thesis: p.thesis?.slice(0, 400) ?? null,
      })),
      waitingForApproval: s.approvals.map((x) => ({ symbol: x.symbol, side: x.side, strategy: x.strategy, entry: x.entry, stop: x.stop, target: x.target, contracts: x.qty, thesis: x.thesis?.slice(0, 300) })),
      markets: s.watchlist.map((w) => ({
        symbol: w.symbol,
        name: w.name,
        price: w.price,
        stale: w.stale || undefined,
        conditions: w.context
          ? { regime: w.context.regime, trendShort: w.context.trend_short, trendMedium: w.context.trend_medium, trendHigher: w.context.trend_higher_timeframe, atrFromVwap: w.context.price_vs_vwap_atr, rsi: w.context.momentum_rsi, relativeVolume: w.context.relative_volume }
          : "warming up",
        today: { high: w.levels?.dayHigh, low: w.levels?.dayLow, vwap: w.levels?.vwap },
        priorDay: { high: w.levels?.priorHigh, low: w.levels?.priorLow },
        newsBlackout: w.news.blackout || undefined,
        inPosition: w.holding || undefined,
      })),
      profiles,
      briefing: s.status.briefing ? { written: at(s.status.briefing.at), ...s.status.briefing } : null,
      opportunitiesToday: {
        funnel: funnel(today).stages.map((x) => `${x.label}: ${x.n}`),
        latest: journal
          .recentCandidates(300)
          .filter((c) => c.tradingDay === today)
          .slice(0, 25)
          .map((c) => ({
            time: at(c.t),
            symbol: c.symbol,
            side: c.side,
            strategy: c.strategyName,
            conditions: c.regime,
            stoppedAt: c.stage,
            result: c.action,
            why: c.reason,
            classifierChance: c.pCal ?? c.jevP,
            analyst: c.llmDecision,
            outcomeR: c.outcomeR,
          })),
      },
      upcomingReleases: journal
        .calendarBetween(now - 3_600_000, now + 2 * DAY)
        .filter((e) => e.country === "USD" && (e.impact === "High" || e.impact === "Medium"))
        .slice(0, 6)
        .map((e) => ({ time: at(e.t), title: e.title, impact: e.impact, forecast: e.forecast, previous: e.previous })),
      performance: { today: s.performance.today, allTime: s.performance.all },
      research: (() => {
        const e = edge();
        return {
          howCloseToAnEdge: e.headline,
          detail: e.lines,
          closestToTrading: e.contenders.slice(0, 3).map((c) => ({
            strategy: c.name,
            status: c.status === "live" ? "trading" : c.status === "shadow" ? "forward-testing" : c.status,
            forwardOutcomes: `${c.forward.n} of ${c.forward.need}`,
            forwardAverageR: c.forward.avgR,
            chanceProfitable: c.probPositive,
            needs: c.next,
          })),
          yourIdeas: e.ideas.map((i) => ({
            idea: i.name,
            status: i.status,
            backtest: i.backtest ? (i.backtest.verdict.pass ? "passed" : i.backtest.verdict.reason) : null,
            forwardOutcomes: `${i.forward.n} of ${i.forward.need}`,
            forwardAverageR: i.forward.avgR,
            variationsTested: i.variations.tested,
          })),
        };
      })(),
    };
  }

  /**
   * Answer a question, streamed as the model writes it: one JSON object per
   * line, {t} for text, {ping} while waiting, then {done} or {error}.
   */
  function ask(body: Record<string, unknown>, signal: AbortSignal): Response {
    const req = parseAsk(body);
    if ("error" in req) return json({ error: req.error }, 400);
    if (asking) return json({ error: "Still answering the last question" }, 429);
    const gate = askStatus();
    if (!gate.available) return json({ error: gate.reason ?? "Asking is unavailable" }, 503);

    asking = true;
    const spoken = req.speak && !config.ai.stub ? speechFor(voiceOf(req.voice)) : null;
    let unsaid = "";
    let begun = false;
    const encoder = new TextEncoder();
    let open = true;
    const stream = new ReadableStream<Uint8Array>({
      start: async (controller) => {
        const send = (o: unknown) => {
          if (open) controller.enqueue(encoder.encode(`${JSON.stringify(o)}\n`));
        };
        // Keep the connection alive while the model thinks.
        const ping = setInterval(() => send({ ping: 1 }), 4000);
        try {
          send({ status: "thinking", model: config.ask.model, audio: spoken ? `/api/ask/audio/${spoken.id}` : null });
          if (config.ai.stub) {
            const text = "This is a simulated run, so there is no model to ask. Everything on the console is synthetic.";
            for (const word of text.split(/(?<= )/)) {
              send({ t: word });
              await Bun.sleep(30);
            }
            send({ done: true, cost: 0 });
            return;
          }
          const messages = askMessages(askSnapshot(), req.history, req.question);
          const res = await asker.chatStream(
            { model: config.ask.model, messages, purpose: ASK_PURPOSE, maxTokens: 400, reasoningEffort: config.ask.reasoningEffort, timeoutMs: 60_000 },
            (piece) => {
              send({ t: piece });
              if (!spoken) return;
              // Each sentence goes to the speech model as soon as it is whole;
              // the first may go at a comma, so the answer starts sooner.
              const cut = takeSentences(unsaid + piece, begun ? undefined : 15);
              for (const sentence of cut.sentences) spoken.speech.push(sentence);
              if (cut.sentences.length) begun = true;
              unsaid = cut.rest;
            },
            signal
          );
          spoken?.speech.push(unsaid);
          const st = asker.status();
          send(
            res.ok
              ? { done: true, model: res.value.model, cost: res.value.usage.costUsd, spentToday: st.spentToday, dailyBudgetUsd: st.dailyBudgetUsd }
              : { error: res.error }
          );
        } catch (e) {
          log.error("Answering a question failed", { error: errorMessage(e) });
          send({ error: "The answer failed" });
        } finally {
          spoken?.speech.end();
          clearInterval(ping);
          asking = false;
          if (open) {
            open = false;
            controller.close();
          }
        }
      },
      cancel: () => {
        open = false;
      },
    });
    return new Response(stream, {
      headers: { "Content-Type": "application/x-ndjson; charset=utf-8", ...SECURITY_HEADERS },
    });
  }

  async function control(path: string, body: Record<string, unknown>): Promise<Response> {
    const approval = /^\/api\/approvals\/(\d+)\/(approve|reject)$/.exec(path);
    if (approval) {
      const id = Number(approval[1]);
      if (approval[2] === "reject") {
        return json({ ok: engine.rejectApproval(id) });
      }
      const res = await engine.approve(id);
      return json(res.ok ? { ok: true, tradeId: res.value.id } : { ok: false, error: res.error });
    }

    switch (path) {
      case "/api/control/halt":
        engine.halt();
        return json({ ok: true });
      case "/api/control/resume":
        engine.resume();
        return json({ ok: true });
      case "/api/control/arm":
        engine.arm();
        return json({ ok: true });
      case "/api/control/disarm":
        engine.disarm();
        return json({ ok: true });
      case "/api/control/kill": {
        const failed = await engine.killSwitch();
        return json({ ok: failed.length === 0, failed });
      }
      case "/api/accounts/select": {
        const id = typeof body.id === "string" ? body.id : "";
        if (!id) return json({ ok: false, error: "No account was named" }, 400);
        const res = await engine.selectAccount(id);
        if (res.ok) log.info(`Account changed to ${res.value.name} from the dashboard`);
        return json(res.ok ? { ok: true, account: res.value } : { ok: false, error: res.error });
      }
      case "/api/accounts/settings": {
        const id = typeof body.id === "string" ? body.id : "";
        if (!id) return json({ ok: false, error: "No account was named" }, 400);
        const parsed = parseSettings(body.settings);
        if ("error" in parsed) return json({ ok: false, error: parsed.error }, 400);
        const res = await engine.saveAccountSettings(id, parsed.settings);
        return json(res.ok ? { ok: true, account: res.value } : { ok: false, error: res.error });
      }
      case "/api/accounts/payout": {
        const res = await engine.recordPayout(Number(body.amount));
        return json(res.ok ? { ok: true, payout: res.value } : { ok: false, error: res.error });
      }
      case "/api/lab/run":
        void engine.lab.runCycle();
        return json({ ok: true });
      case "/api/ideas/translate": {
        const text = typeof body.text === "string" ? body.text.trim() : "";
        if (text.length < 12) return json({ ok: false, error: "Describe the setup in a sentence or two" }, 400);
        if (text.length > MAX_IDEA) return json({ ok: false, error: `Describe it in under ${MAX_IDEA} characters` }, 400);
        if (config.ai.stub) {
          return json({ ok: false, error: "This is a simulated run with no model to write it. Write the rules as JSON instead." }, 503);
        }
        const ai = engine.status().ai;
        if (!ai.available) return json({ ok: false, error: ai.reason ?? "The AI is unavailable" }, 503);
        if (translating) return json({ ok: false, error: "Still writing the last idea" }, 429);
        translating = true;
        try {
          const res = await engine.analyst.translateIdea(text, config.symbols);
          if (!res.ok) return json({ ok: false, error: res.error }, 502);
          const t = res.value;
          if (t.specs.length === 0) {
            return json({
              ok: false,
              error: `The model's version did not fit the format: ${t.rejected.map((r) => r.error).join("; ")}. Try saying it another way.`,
              unsupported: t.unsupported,
            }, 422);
          }
          return json({
            ok: true,
            model: t.model,
            cost: t.costUsd,
            assumptions: t.assumptions,
            unsupported: t.unsupported,
            drafts: t.specs.map((spec) => ({ spec, rules: describeSpec(spec) })),
          });
        } finally {
          translating = false;
        }
      }
      case "/api/ideas/check": {
        const checked = validateSpec(body.spec);
        if (!checked.ok) return json({ ok: false, error: checked.error }, 400);
        return json({ ok: true, spec: checked.value, rules: describeSpec(checked.value) });
      }
      case "/api/ideas/test": {
        const checked = validateSpec(body.spec);
        if (!checked.ok) return json({ ok: false, error: checked.error }, 400);
        const res = await engine.lab.testIdea(checked.value);
        if (!res.ok) return json({ ok: false, error: res.error }, 409);
        log.info(`Idea added from the console: ${res.value.name}`);
        return json({ ok: true, result: ideaResult(res.value), rules: describeSpec(checked.value) });
      }
      case "/api/ideas/withdraw": {
        const id = typeof body.id === "string" ? body.id : "";
        const res = engine.lab.withdrawIdea(id);
        return json(res.ok ? { ok: true } : { ok: false, error: res.error }, res.ok ? 200 : 404);
      }
      case "/api/models/review": {
        const changes = (["entry", "review"] as const)
          .map((r) => engine.arena.review(r))
          .filter((c) => c !== null);
        return json({ ok: true, changes });
      }
      default:
        return json({ error: "Not found" }, 404);
    }
  }

  async function api(url: URL): Promise<Response> {
    const now = engine.status().now;
    const audio = /^\/api\/ask\/audio\/([a-f0-9]{36})$/.exec(url.pathname);
    if (audio) {
      const id = audio[1] as string;
      const speech = speeches.get(id);
      if (!speech) return json({ error: "Not found" }, 404);
      return new Response(speech.open(), {
        headers: { "Content-Type": "audio/mpeg", ...SECURITY_HEADERS },
      });
    }
    switch (url.pathname) {
      case "/api/token":
        // The page's control token, for a page that has outlived the engine
        // start that minted its own. Readable only by pages of this origin,
        // as the token in the page itself is; the host check above still
        // applies, and a page from anywhere else cannot read the answer.
        return json({ token, startedAt: engine.status().startedAt });
      case "/api/state":
        return json({ ...state(), ask: askStatus() });
      case "/api/health": {
        // For the watchdog: 503 means "restart me". See src/server/health.ts.
        const s = engine.status();
        const session = { hardCloseMin: config.risk.hardCloseMin, holidays: new Set(config.risk.holidays) };
        const h = healthOf({
          now,
          startedAt: s.startedAt,
          sessionOpenForMs: isTradableTime(now, session) ? minutesSinceSessionOpen(now) * 60_000 : null,
          feed: { connected: s.feed.connected, streaming: s.feed.streaming, lastBarAt: s.feed.lastBarAt },
          broker: { connected: s.broker.connected },
        });
        return json(h, h.ok ? 200 : 503);
      }
      case "/api/accounts":
        return json(await engine.accounts(url.searchParams.get("refresh") === "1"));
      case "/api/program":
        return json(engine.desk.program());
      case "/api/candidates":
        return json(journal.recentCandidates(intParam(url, "limit", 100, 500)).map((c) => ({
          ...c,
          // Feature maps are large and the feed does not show them.
          features: undefined,
        })));
      case "/api/funnel":
        return json(funnel(url.searchParams.get("day") ?? tradingDay(now)));
      case "/api/trades":
        return json(
          journal.recentTrades(intParam(url, "limit", 200, 1000), mode(), journal.account)
        );
      case "/api/equity":
        return json(journal.equitySeries(now - intParam(url, "days", 30, 365) * 86_400_000));
      case "/api/daily":
        return json(journal.dailyRows(intParam(url, "limit", 60, 365)).reverse());
      case "/api/bars": {
        const symbol = (url.searchParams.get("symbol") ?? "").toUpperCase();
        const tf = url.searchParams.get("tf") ?? "5m";
        if (!config.symbols.includes(symbol)) return json({ error: "Unknown symbol" }, 400);
        if (!["1m", "5m"].includes(tf)) return json({ error: "Unknown timeframe" }, 400);
        const spec = getInstrument(symbol);
        const bars = journal.lastSeries(spec.symbol, tf as Timeframe, intParam(url, "limit", 300, 2000), spec.tickSize);
        const from = bars[0]?.t ?? now;
        const trades = journal
          .recentTrades(200, mode(), journal.account)
          .filter((t) => t.symbol === symbol && (t.exitT ?? now) >= from);
        return json({ symbol, tf, bars, trades });
      }
      case "/api/profile":
        return profile(url);
      case "/api/ask/voices":
        return json({ voices: VOICES.map((v) => ({ id: v.id, label: v.label, group: v.group })), default: voiceOf(undefined).id });
      case "/api/projection": {
        // A strategy's record over the whole history. Strategies in play have
        // one ready from the lab's daily pass; anything else is streamed,
        // which takes longer than a request may wait, so the page is told
        // "working" and asks again.
        const id = url.searchParams.get("strategy") ?? "";
        const rec = journal.getStrategy(id);
        if (!rec) return json({ error: "Unknown strategy" }, 404);
        const cached = projections.get(id);
        if (cached && now - cached.at < PROJECTION_TTL_MS) return json(cached.value);
        if (engine.lab.hasRecord(id)) {
          const value = await engine.lab.project(rec.spec);
          projections.set(id, { at: now, value });
          return json(value);
        }
        let pending = projecting.get(id);
        if (!pending) {
          pending = { startedAt: now, done: false };
          projecting.set(id, pending);
          engine.lab
            .project(rec.spec)
            .then((value) => projections.set(id, { at: Date.now(), value }))
            .catch((e) => log.warn(`Record of ${id} failed`, { error: errorMessage(e) }))
            .finally(() => projecting.delete(id));
        }
        return json({ working: true, startedAt: pending.startedAt }, 202);
      }
      case "/api/strategies":
        return json(strategies());
      case "/api/learning":
        return json(learning());
      case "/api/edge":
        return json(edge());
      case "/api/real-money":
        return json(realMoney());
      case "/api/costs":
        return json(costs());
      case "/api/models":
        return json(models());
      case "/api/news":
        return json({
          context: engine.news.context(now),
          calendar: journal
            .calendarBetween(now - 3_600_000, now + 3 * 86_400_000)
            .filter((e) => e.country === "USD" && e.impact !== "Low" && e.impact !== "Holiday"),
          headlines: journal.recentNews(now - 12 * 3_600_000, 40, 0),
        });
      case "/api/events":
        return json(journal.recentEvents(intParam(url, "limit", 150, 1000)));
      default:
        return json({ error: "Not found" }, 404);
    }
  }

  const server = Bun.serve({
    hostname: config.server.host,
    port: config.server.port,
    // A spoken answer streams for a while; pings keep it well inside this.
    idleTimeout: 30,
    async fetch(req) {
      const url = new URL(req.url);
      try {
        // Reject requests addressed to any other name (DNS rebinding).
        const host = (req.headers.get("host") ?? "").toLowerCase();
        const name = host.replace(/:\d+$/, "");
        const allowed = ["127.0.0.1", "localhost", "[::1]", config.server.host.toLowerCase()];
        if (!allowed.includes(name)) return json({ error: "Forbidden" }, 403);

        if (req.method === "POST") {
          const origin = req.headers.get("origin");
          if (origin && new URL(origin).host.toLowerCase() !== host) {
            return json({ error: "Forbidden" }, 403);
          }
          const given = req.headers.get("x-control-token") ?? "";
          if (!sameSecret(given, token)) return json({ error: "Forbidden" }, 403);
          let body: Record<string, unknown> = {};
          const text = await req.text();
          if (text.trim()) {
            try {
              const parsed: unknown = JSON.parse(text);
              if (typeof parsed === "object" && parsed !== null) {
                body = parsed as Record<string, unknown>;
              }
            } catch {
              return json({ error: "The request could not be read" }, 400);
            }
          }
          if (url.pathname === "/api/ask") return ask(body, req.signal);
          if (url.pathname === "/api/ask/preview") {
            if (config.ai.stub || !asker.status().available) return json({ error: askStatus().reason ?? "Speech is unavailable" }, 503);
            const voice = findVoice(typeof body.voice === "string" ? body.voice : undefined);
            if (!voice) return json({ error: "Unknown voice" }, 400);
            const { id, speech } = speechFor(voice);
            speech.push("Hi. This is how I'll sound when I answer you.");
            speech.end();
            return json({ audio: `/api/ask/audio/${id}` });
          }
          return await control(url.pathname, body);
        }
        if (req.method !== "GET") return json({ error: "Method not allowed" }, 405);

        const page = PAGES[url.pathname];
        if (page) {
          const html = await Bun.file(join(DASHBOARD_DIR, page)).text();
          return new Response(html.replace("__CONTROL_TOKEN__", token), {
            headers: { "Content-Type": "text/html; charset=utf-8", ...SECURITY_HEADERS },
          });
        }
        const asset = STATIC[url.pathname];
        if (asset) {
          const file = Bun.file(asset.path);
          if (!(await file.exists())) return json({ error: "Not found" }, 404);
          return new Response(file, {
            headers: { "Content-Type": asset.type, ...SECURITY_HEADERS },
          });
        }
        if (url.pathname.startsWith("/api/")) return await api(url);
        return json({ error: "Not found" }, 404);
      } catch (e) {
        log.error(`Request failed: ${url.pathname}`, { error: errorMessage(e) });
        return json({ error: "Internal error" }, 500);
      }
    },
  });

  const shown = config.server.host === "0.0.0.0" ? "localhost" : config.server.host;
  const address = `http://${shown}:${server.port}`;
  log.info(`Dashboard at ${address}`);
  if (config.server.host !== "127.0.0.1" && config.server.host !== "localhost") {
    log.warn(
      "The dashboard is reachable from other machines on the network. It includes halt and kill-switch controls."
    );
  }

  return {
    url: address,
    port: Number(server.port),
    stop: () => server.stop(true),
  };
}
