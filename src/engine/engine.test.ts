import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryLedger, OpenRouterClient, type AiLedger } from "../clients/openrouter";
import { SimClock } from "../core/clock";
import { loadConfig, type AppConfig } from "../core/config";
import { getInstrument } from "../core/instruments";
import { Logger } from "../core/logger";
import { ctParts, isTradableTime } from "../core/time";
import type { Bar, InstrumentSpec } from "../core/types";
import {
  describeAccount,
  FixedDirectory,
  type AccountDirectory,
} from "../execution/accounts";
import type { Broker } from "../execution/broker";
import { PaperBroker } from "../execution/paperBroker";
import type { HeldElsewhere } from "../topstep/rules";
import { ReplayFeed } from "../market/feed";
import { generateBars } from "../market/synthetic";
import { seedStrategies } from "../strategies/library";
import { rulesFor } from "../topstep/rules";
import { KvStore, openDb, type Db } from "../storage/db";
import { Journal } from "../storage/journal";
import { EMPTY_METRICS, type Metrics } from "../backtest/metrics";
import {
  detectHost,
  detectVpn,
  parseDefaultInterface,
  parseLinuxDefaultInterface,
  parseScutil,
} from "./compliance";
import { Engine } from "./engine";
import { stubFetch } from "./stubAi";

// Replay starts Monday 2026-09-21 00:00 CT after two weeks of history.
const HISTORY_FROM = Date.parse("2026-09-07T00:00:00Z");
const LIVE_FROM = Date.parse("2026-09-21T05:00:00Z");
const LIVE_TO = Date.parse("2026-09-24T05:00:00Z");

function bars(symbol: string, seed: number, price: number, tick: number): Bar[] {
  return generateBars({
    symbol,
    tf: "1m",
    from: HISTORY_FROM,
    to: LIVE_TO,
    startPrice: price,
    tickSize: tick,
    barVol: 0.00028,
    seed,
  });
}

interface World {
  engine: Engine;
  feed: ReplayFeed;
  broker: PaperBroker;
  clock: SimClock;
  db: Db;
  calls: { url: string; body: Record<string, unknown>; t: number }[];
  config: AppConfig;
}

type Fetch = typeof fetch;

function world(
  opts: {
    env?: Record<string, string>;
    ai?: Fetch | "down" | "none";
    symbols?: string[];
    db?: Db;
    to?: number;
    /** The accounts on the login. Left out, there is one. */
    directory?: AccountDirectory;
    /** Ids the engine may trade on that login */
    allowed?: string[];
    startAccount?: string;
    /** Give the classifier its own client and budget, as production does */
    classifierBudget?: number;
    /** Run the engine's live-mode paths, on the paper broker reporting itself as live */
    live?: boolean;
    /**
     * A database file, and real-money accounts traded beside the account in
     * use: each gets a paper broker that tells the engine it is live.
     */
    file?: string;
    books?: boolean;
  } = {}
): World {
  const symbols = opts.symbols ?? ["NQ", "GC"];
  const config = loadConfig({
    FEED: "sim",
    SYMBOLS: symbols.join(","),
    LAB_ENABLED: "false",
    // The replay of history has its own tests; here it would only blur
    // what the live pipeline did.
    ARENA_HISTORY_CASES: "0",
    // The stand-in AI answers from a hash of the question, which states the
    // cap; these replays were built against a cap of 8, so they keep it.
    MAX_TRADES_PER_DAY: "8",
    ...opts.env,
  });
  const clock = new SimClock(LIVE_FROM);
  const db = opts.db ?? openDb(opts.file ?? ":memory:");
  const logger = new Logger(clock, "warn", true);
  logger.attachDb(db);

  const instruments = new Map<string, InstrumentSpec>(
    symbols.map((s) => [s, getInstrument(s)])
  );
  const data = new Map<string, Bar[]>();
  symbols.forEach((s, i) => {
    const spec = instruments.get(s)!;
    const all = bars(s, 100 + i, s === "GC" ? 2500 : 20000, spec.tickSize);
    data.set(s, opts.to ? all.filter((b) => b.t < opts.to!) : all);
  });

  const calls: World["calls"] = [];
  const base: Fetch =
    opts.ai === "down"
      ? ((async () => new Response("{}", { status: 503 })) as unknown as Fetch)
      : typeof opts.ai === "function"
        ? opts.ai
        : stubFetch;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)), t: clock.now() });
    return base(url, init);
  }) as unknown as Fetch;

  const ledger = opts.ai === "none" ? new MemoryLedger() : new JournalLedger(db, clock);
  const split = opts.classifierBudget !== undefined;
  const ai = new OpenRouterClient({
    apiKey: opts.ai === "none" ? "" : "sim",
    clock,
    ledger: split ? scoped(ledger, (c) => c.kind !== "jev") : ledger,
    dailyBudgetUsd: config.ai.dailyBudgetUsd,
    monthlyBudgetUsd: config.ai.monthlyBudgetUsd,
    maxRetries: 0,
    sleep: async () => {},
    fetchImpl,
  });
  const classifier = split
    ? new OpenRouterClient({
        apiKey: "sim",
        clock,
        ledger: scoped(ledger, (c) => c.kind === "jev"),
        dailyBudgetUsd: opts.classifierBudget as number,
        monthlyBudgetUsd: 100,
        maxRetries: 0,
        sleep: async () => {},
        fetchImpl,
      })
    : undefined;

  const rules = rulesFor("combine", 50_000);
  // The broker holds contracts, which it knows by their exchange roots.
  const tradables = new Map([...instruments.values()].map((i) => [i.root, i] as const));
  const broker = new PaperBroker(tradables, new KvStore(db, () => clock.now()), clock, {
    startingBalance: rules.startingBalance,
  });
  const feed = new ReplayFeed(data, clock, { startAt: LIVE_FROM });

  const engine = new Engine({
    config,
    clock,
    db,
    feed,
    broker: opts.live ? asLive(broker) : broker,
    ...(opts.books && opts.file
      ? {
          bookBroker: (id: string) => ({
            broker: asLive(
              new PaperBroker(tradables, new KvStore(db, () => clock.now()), clock, { startingBalance: 50_000, accountName: id })
            ),
          }),
          openDb: () => openDb(opts.file as string),
        }
      : {}),
    ...(opts.live ? { vpnCheck: async () => ({ active: false, checked: true, detail: "No VPN in the test" }) } : {}),
    ai,
    classifier,
    logger,
    instruments,
    rules,
    directory: opts.directory,
    allowedAccounts: opts.allowed,
    startAccount: opts.startAccount,
    awaitJobs: true,
  });
  // The replay must never reach the network for news.
  engine.news.refreshCalendar = async () => 0;
  engine.news.refreshHeadlines = async () => 0;

  return { engine, feed, broker, clock, db, calls, config };
}

/** The paper broker under another name: it fills as paper does but tells the engine it is live. */
function asLive(broker: PaperBroker): Broker {
  return new Proxy(broker, {
    get(target, prop) {
      if (prop === "mode") return "live";
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  }) as Broker;
}

/** A view of a ledger that counts only some calls, as a separate budget does. */
function scoped(base: MemoryLedger, keep: (c: MemoryLedger["calls"][number]) => boolean): AiLedger {
  return {
    record: (c) => base.record(c),
    spentSince: (since) => base.calls.filter((c) => c.t >= since && keep(c)).reduce((a, c) => a + c.costUsd, 0),
  };
}

/** Ledger backed by the engine's own database, as in production. */
class JournalLedger extends MemoryLedger {
  constructor(
    private db: Db,
    private simClock: SimClock
  ) {
    super();
  }
  override record(call: Parameters<MemoryLedger["record"]>[0]): void {
    super.record(call);
    this.db
      .query(
        `INSERT INTO ai_calls (t, kind, model, purpose, input_tokens, output_tokens, cost, latency_ms, ok, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        this.simClock.now(),
        call.kind,
        call.model,
        call.purpose,
        call.inputTokens,
        call.outputTokens,
        call.costUsd,
        call.latencyMs,
        call.ok ? 1 : 0,
        call.error ?? null
      );
  }
}

type Call = World["calls"][number];

/** Requests asking an LLM whether to take a trade. */
const entryCalls = (w: World): Call[] =>
  w.calls.filter(
    (c) =>
      c.url.includes("/chat/completions") &&
      (c.body.response_format as { json_schema?: { name?: string } })?.json_schema?.name ===
        "entry_decision"
  );
const promptOf = (c: Call) => (c.body.messages as { content: string }[])[1]!.content;

async function run(w: World): Promise<void> {
  await w.engine.start();
  await w.feed.finished();
  await w.engine.idle();
}

describe("Engine, end to end on replayed data", () => {
  it("runs the whole pipeline: scouts, classifier, analyst, risk, paper fills", async () => {
    const w = world();
    await run(w);
    const j = w.engine.journal;

    const candidates = j.recentCandidates(5000);
    expect(candidates.length).toBeGreaterThan(20);

    // Every opportunity records how far it got and why it stopped there.
    for (const c of candidates) {
      expect(["scout", "jev", "llm", "risk", "approval", "executed"]).toContain(c.stage);
      expect(typeof c.reason).toBe("string");
      expect((c.reason as string).length).toBeGreaterThan(5);
    }
    const stages = new Set(candidates.map((c) => c.stage));
    expect(stages.has("jev")).toBe(true);
    expect(stages.has("executed")).toBe(true);

    // The classifier scored them all; an LLM saw only those that passed.
    const scored = candidates.filter((c) => c.jevP !== null);
    const passed = candidates.filter((c) => c.gatePass === true);
    const analyzed = candidates.filter((c) => c.llmDecision !== null);
    expect(scored.length).toBe(candidates.length);
    expect(passed.length).toBeLessThan(scored.length / 2);
    expect(analyzed.length).toBeGreaterThan(0);
    expect(analyzed.length).toBeLessThanOrEqual(passed.length);

    const questions = new Set(entryCalls(w).map((c) => promptOf(c)));
    expect(questions.size).toBe(passed.length);
    for (const c of passed) expect(questions.has(c.context as string)).toBe(true);

    // Trades happened, closed, and carry their reasons.
    const trades = j.recentTrades(500);
    expect(trades.length).toBeGreaterThan(0);
    for (const t of trades) {
      expect(t.mode).toBe("paper");
      expect(t.thesis).toContain("[SIMULATED]");
      expect(t.qty).toBeGreaterThanOrEqual(1);
      if (t.status === "closed") {
        expect(t.exitReason).not.toBeNull();
        expect(Number.isFinite(t.pnl)).toBe(true);
        expect(Number.isFinite(t.rMultiple)).toBe(true);
      }
    }
    const traded = candidates.filter((c) => c.action === "traded");
    expect(traded.length).toBe(trades.length);
    expect(traded.every((c) => c.tradeId !== null)).toBe(true);
  }, 60_000);

  it("keeps the books straight: balance equals starting balance plus closed P&L", async () => {
    const w = world();
    await run(w);

    const closed = w.engine.journal.closedTrades({ mode: "paper" });
    const pnl = closed.reduce((a, t) => a + (t.pnl ?? 0), 0);
    const acct = await w.broker.account();
    const open = w.engine.journal.openTrades();

    expect(closed.length).toBeGreaterThan(0);
    expect(acct.ok && acct.value.balance).toBeCloseTo(50_000 + pnl, 1);
    if (open.length === 0) {
      expect(w.engine.risk.state.balance).toBeCloseTo(50_000 + pnl, 1);
    }

    // Every trade paid fees and none was free
    for (const t of closed) expect(t.fees).toBeGreaterThan(0);
  }, 60_000);

  it("never holds a position through the daily close", async () => {
    const w = world();
    await run(w);
    const session = w.engine.risk.session;

    for (const t of w.engine.journal.closedTrades({})) {
      expect(isTradableTime(t.entryT, session)).toBe(true);
      const exit = ctParts(t.exitT as number);
      const inClosedWindow = exit.minuteOfDay > 15 * 60 + 10 && exit.minuteOfDay < 17 * 60;
      expect(inClosedWindow).toBe(false);
      // and no entry inside the no-entry window before the close
      const entry = ctParts(t.entryT).minuteOfDay;
      expect(entry > 15 * 60 + 10 - 25 && entry < 17 * 60).toBe(false);
    }
  }, 60_000);

  it("respects position and correlation limits at every moment", async () => {
    const w = world({ symbols: ["NQ", "ES", "GC"] });
    await run(w);
    const trades = w.engine.journal.recentTrades(1000);
    const index = new Set(["NQ", "ES"]);

    const events = trades
      .flatMap((t) => [
        { t: t.entryT, d: 1, s: t.symbol },
        ...(t.exitT !== null ? [{ t: t.exitT, d: -1, s: t.symbol }] : []),
      ])
      // at an identical timestamp, an exit frees the slot before the next entry
      .sort((a, b) => a.t - b.t || a.d - b.d);

    let open = 0;
    let openIndex = 0;
    for (const e of events) {
      open += e.d;
      if (index.has(e.s)) openIndex += e.d;
      expect(open).toBeLessThanOrEqual(w.config.risk.maxConcurrentPositions);
      // MNQ and MES are the same bet and may not be held together
      expect(openIndex).toBeLessThanOrEqual(1);
    }

    const perDay = new Map<string, number>();
    for (const t of trades) perDay.set(t.tradingDay, (perDay.get(t.tradingDay) ?? 0) + 1);
    // No cap by default; when one is set it holds (see the risk tests).
    if (w.config.risk.maxTradesPerDay > 0) {
      for (const n of perDay.values()) expect(n).toBeLessThanOrEqual(w.config.risk.maxTradesPerDay);
    }
  }, 60_000);

  it("follows every opportunity to an outcome, traded or not", async () => {
    const w = world();
    await run(w);
    const candidates = w.engine.journal.recentCandidates(5000);
    const resolved = candidates.filter((c) => c.outcome !== null);
    const skippedButGraded = resolved.filter((c) => c.action !== "traded");

    expect(resolved.length / candidates.length).toBeGreaterThan(0.9);
    expect(skippedButGraded.length).toBeGreaterThan(10);
    for (const c of resolved.filter((x) => x.outcome !== "expired")) {
      expect(Number.isFinite(c.outcomeR)).toBe(true);
      expect(c.outcomeT as number).toBeGreaterThan(c.t);
    }
  }, 60_000);

  it("learns: outcomes reach the bandit and calibration", async () => {
    const w = world();
    await run(w);
    const strategies = w.engine.journal.listStrategies();
    const observed = strategies.filter(
      (s) => w.engine.bandit.strategyPosterior(s.id).n > 0
    );
    expect(observed.length).toBeGreaterThan(3);

    const status = w.engine.status();
    expect(status.calibration?.n).toBeGreaterThan(10);
    // The stand-in's scores are arbitrary, so they must not be found predictive.
    expect(status.calibration?.auc).toBeGreaterThan(0.3);
    expect(status.calibration?.auc).toBeLessThan(0.7);
  }, 60_000);

  it("records what the AI cost", async () => {
    const w = world();
    await run(w);
    const rows = w.engine.journal.aiBreakdown(0);
    const gate = rows.find((r) => r.purpose === "gate");
    const entry = rows.find((r) => r.purpose === "entry");
    expect(gate?.kind).toBe("jev");
    expect(entry?.kind).toBe("llm");
    expect(gate!.calls).toBeGreaterThan(entry!.calls);
    // the classifier handles most of the volume for a sliver of the cost
    expect(gate!.cost).toBeLessThan(entry!.cost / 20);
    expect(gate!.cost / gate!.calls).toBeLessThan(0.0002);
  }, 60_000);
});

describe("Engine, measuring which model to use", () => {
  it("asks every model the same question and grades them on the same outcome", async () => {
    const w = world();
    await run(w);
    const models = w.config.arena.entryModels;
    expect(models.length).toBeGreaterThanOrEqual(4);
    expect(models[0]).toBe(w.config.ai.analystModel);

    // Each question went to every model, word for word.
    const askedBy = new Map<string, Set<string>>();
    for (const c of entryCalls(w)) {
      const set = askedBy.get(promptOf(c)) ?? new Set<string>();
      set.add(String(c.body.model));
      askedBy.set(promptOf(c), set);
    }
    expect(askedBy.size).toBeGreaterThan(5);
    for (const set of askedBy.values()) expect([...set].sort()).toEqual([...models].sort());

    const rows = w.db
      .query<
        { model: string; case_id: number; acted: number; outcome_r: number | null; value_r: number | null; decision: string },
        []
      >(
        "SELECT model, case_id, acted, outcome_r, value_r, decision FROM model_decisions WHERE role = 'entry' AND case_kind = 'live'"
      )
      .all();

    const byCase = new Map<number, typeof rows>();
    for (const r of rows) byCase.set(r.case_id, [...(byCase.get(r.case_id) ?? []), r]);
    let graded = 0;
    for (const [caseId, list] of byCase) {
      expect(list.map((r) => r.model).sort()).toEqual([...models].sort());
      // at most one answer per opportunity is ever acted on
      expect(list.filter((r) => r.acted === 1).length).toBeLessThanOrEqual(1);

      const candidate = w.engine.journal.getCandidate(caseId)!;
      if (candidate.outcomeR === null || candidate.outcome === "expired") continue;
      graded++;
      for (const r of list) {
        expect(r.outcome_r).toBeCloseTo(candidate.outcomeR, 3);
        expect(r.value_r).toBeCloseTo(r.decision === "take" ? candidate.outcomeR : 0, 3);
        // and identically to each other, to the last digit
        expect(r.outcome_r).toBe(list[0]!.outcome_r);
      }
    }
    expect(graded).toBeGreaterThan(5);
  }, 60_000);

  it("acts only on the answer of the model currently trusted", async () => {
    const w = world();
    await run(w);
    const trusted = w.engine.arena.champion("entry");
    const acted = w.db
      .query<{ model: string; case_id: number; decision: string }, []>(
        "SELECT model, case_id, decision FROM model_decisions WHERE role = 'entry' AND acted = 1"
      )
      .all();
    expect(acted.length).toBeGreaterThan(0);
    for (const a of acted) {
      expect(a.model).toBe(trusted);
      const c = w.engine.journal.getCandidate(a.case_id)!;
      expect(c.llmDecision).toBe(a.decision);
    }
    // every trade traces back to an answer that said take
    for (const t of w.engine.journal.recentTrades(100)) {
      const a = acted.find((x) => x.case_id === t.candidateId);
      expect(a?.decision).toBe("take");
    }
  }, 60_000);

  it("also measures on opportunities it could not trade", async () => {
    // Halted from the start: nothing can be traded, but everything that
    // passes the classifier still has an outcome to grade against.
    const w = world();
    await w.engine.start();
    w.engine.halt("test");
    await w.feed.finished();
    await w.engine.idle();

    expect(w.engine.journal.recentTrades(10)).toHaveLength(0);
    const stats = w.engine.arena.stats("entry");
    for (const s of stats) {
      expect(s.graded).toBeGreaterThan(5);
      expect(s.live).toBe(s.graded);
    }
    const acted = w.db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM model_decisions WHERE acted = 1")
      .get();
    expect(acted?.n).toBe(0);
  }, 60_000);

  it("does not change model on the strength of noise", async () => {
    // The stand-in answers at random, so no model is better than another.
    const w = world();
    await run(w);
    expect(w.engine.arena.changes()).toEqual([]);
    expect(w.engine.arena.champion("entry")).toBe(w.config.ai.analystModel);
    expect(w.engine.status().models.entry.reason).toMatch(
      /not because it was measured|Kept after measurement/
    );
  }, 60_000);

  it("books comparisons separately from decisions, and caps what they may spend", async () => {
    const w = world({ env: { AI_DAILY_BUDGET_USD: "0.40", ARENA_BUDGET_SHARE: "0.5" } });
    await run(w);
    const byDay = new Map<string, { compare: number; decide: number; decisions: number }>();
    for (const r of w.db
      .query<{ t: number; purpose: string; cost: number }, []>(
        "SELECT t, purpose, cost FROM ai_calls ORDER BY t"
      )
      .all()) {
      const day = new Date(r.t - 5 * 3_600_000).toISOString().slice(0, 10);
      const d = byDay.get(day) ?? { compare: 0, decide: 0, decisions: 0 };
      if (r.purpose.endsWith("-compare")) d.compare += r.cost;
      else {
        d.decide += r.cost;
        if (r.purpose === "entry") d.decisions++;
      }
      byDay.set(day, d);
    }
    const days = [...byDay.values()];
    expect(days.some((d) => d.compare > 0)).toBe(true);
    for (const d of days) {
      // comparisons stop at half the day's budget, give or take one question
      expect(d.compare).toBeLessThan(0.2 + 0.08);
    }
  }, 60_000);

  it("asks only the configured model when comparison is switched off", async () => {
    const w = world({ env: { MODEL_ARENA: "false" } });
    await run(w);
    const asked = new Set(entryCalls(w).map((c) => String(c.body.model)));
    expect([...asked]).toEqual([w.config.ai.analystModel]);
    expect(w.engine.arena.models("entry")).toEqual([w.config.ai.analystModel]);
    expect(w.engine.status().models.comparing).toBe(false);
  }, 60_000);

  it("falls back to the next model when the trusted one does not answer", async () => {
    const down = "anthropic/claude-fable-5.1";
    const flaky = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { model?: string };
      if (body.model === down && String(url).includes("/chat/completions")) {
        return new Response(JSON.stringify({ error: { message: "model unavailable" } }), {
          status: 404,
        });
      }
      return stubFetch(url, init);
    }) as unknown as typeof fetch;

    const w = world({ ai: flaky });
    await run(w);
    const acted = w.db
      .query<{ model: string; t: number }, []>(
        "SELECT model, t FROM model_decisions WHERE role = 'entry' AND acted = 1 ORDER BY t"
      )
      .all();
    expect(acted.length).toBeGreaterThan(3);
    expect(acted.some((a) => a.model === down)).toBe(false);
    // until the models have been measured, the next in configured order steps in
    expect(acted[0]!.model).toBe(w.config.arena.entryModels[1] as string);
    expect(w.engine.journal.recentTrades(100).length).toBeGreaterThan(0);

    // and it stops asking the model that is down, rather than failing before every decision
    const attempts = entryCalls(w).filter((c) => c.body.model === down).length;
    const questions = new Set(entryCalls(w).map(promptOf)).size;
    expect(questions).toBeGreaterThan(10);
    expect(attempts).toBeGreaterThanOrEqual(3);
    // three days of waits that double from half an hour
    expect(attempts).toBeLessThanOrEqual(12);
  }, 60_000);
});

describe("Engine, replaying history", () => {
  it("grades the models on history before and alongside live trading", async () => {
    const w = world({ env: { ARENA_HISTORY_CASES: "40" } });
    await run(w);

    const p = w.engine.status().replay;
    expect(p.cases).toBeGreaterThan(50);
    // Every passed case is put to the models, up to the target. The gate,
    // calibrated as it would have been on the day, may pass fewer than that.
    expect(p.decided).toBe(Math.min(40, p.passed));
    expect(p.decided).toBeGreaterThan(20);
    expect(p.done).toBe(true);

    for (const s of w.engine.arena.stats("entry")) {
      expect(s.history).toBe(p.decided);
      expect(s.live).toBeGreaterThan(0);
      expect(s.graded).toBe(s.history + s.live);
    }
    // replayed history never appears among the live opportunities
    const live = w.engine.journal.recentCandidates(5000).length;
    const funnelTotal = w.db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM candidates")
      .get()!.n;
    expect(funnelTotal).toBe(live);
    // and is booked separately
    const purposes = w.engine.journal.aiBreakdown(0).map((r) => r.purpose);
    expect(purposes).toContain("entry-replay");
    expect(purposes).toContain("entry-compare");
  }, 90_000);

  it("uses the classifier's record on history until live results can carry it", async () => {
    const env = { ARENA_HISTORY_CASES: "40", CALIBRATION_MIN_SAMPLES: "30" };
    // Stopped on the first morning: only a handful of live results so far.
    const w = world({ env, to: Date.parse("2026-09-21T16:00:00Z") });
    await run(w);
    const graded = (x: World) =>
      x.engine.journal.labeledCandidates({ requireJev: true, limit: 5000 }).length;
    expect(graded(w)).toBeLessThan(30);
    const c = w.engine.status().calibration!;
    expect(c.source).toBe("history");
    expect(c.n).toBeGreaterThanOrEqual(30);

    // Three days on, there are enough live results to stand on their own.
    const long = world({ env });
    await run(long);
    expect(graded(long)).toBeGreaterThanOrEqual(30);
    expect(long.engine.status().calibration!.source).toBe("live");
  }, 90_000);

  it("stops replaying when it is switched off", async () => {
    const w = world({ env: { ARENA_HISTORY_CASES: "0" } });
    await run(w);
    expect(w.engine.status().replay).toMatchObject({ cases: 0, decided: 0 });
  }, 60_000);
});

describe("Engine safety behavior", () => {
  it("does not trade when the AI is down", async () => {
    const w = world({ ai: "down" });
    await run(w);
    expect(w.engine.journal.recentTrades(10)).toHaveLength(0);
    const candidates = w.engine.journal.recentCandidates(2000);
    expect(candidates.length).toBeGreaterThan(10);
    expect(candidates.every((c) => c.action !== "traded")).toBe(true);
    expect(
      candidates.some((c) => /unavailable/i.test(c.reason ?? ""))
    ).toBe(true);

    // And it backs off instead of hammering a failing service. Requests
    // already on their way when the third failure lands cannot be recalled,
    // so allow a small burst; after that it is one attempt per pause.
    expect(w.calls.length).toBeGreaterThan(3);
    const times = w.calls.map((c) => c.t);
    for (let i = 0; i < times.length; i++) {
      const inNextMinute = times.filter((t) => t >= times[i]! && t < times[i]! + 60_000).length;
      expect(inNextMinute).toBeLessThanOrEqual(6);
    }
    const hours = (times.at(-1)! - times[0]!) / 3_600_000;
    // the pause grows to ten minutes, so at most about six attempts an hour
    expect(w.calls.length).toBeLessThan(hours * 7 + 10);
  }, 60_000);

  it("does not trade, or call out, without an API key", async () => {
    const w = world({ ai: "none" });
    await run(w);
    expect(w.calls).toHaveLength(0);
    expect(w.engine.journal.recentTrades(10)).toHaveLength(0);
    expect(w.engine.status().ai).toMatchObject({ configured: false, available: false });
  }, 60_000);

  it("still grades opportunities while the AI is down, so nothing is lost", async () => {
    const w = world({ ai: "down" });
    await run(w);
    const graded = w.engine.journal
      .recentCandidates(2000)
      .filter((c) => c.outcome === "win" || c.outcome === "loss" || c.outcome === "timeout");
    expect(graded.length).toBeGreaterThan(10);
  }, 60_000);

  it("stops spending when the AI budget is reached", async () => {
    const w = world({ env: { AI_DAILY_BUDGET_USD: "0.05" } });
    await run(w);
    const byDay = w.engine.journal.aiDailySpend(30);
    expect(byDay.length).toBeGreaterThan(0);
    for (const d of byDay) {
      // one call may straddle the limit; the next is refused
      expect(d.cost).toBeLessThan(0.05 + 0.06);
    }
    expect(
      w.engine.journal.recentCandidates(3000).some((c) => /budget/i.test(c.reason ?? ""))
    ).toBe(true);
  }, 60_000);

  it("keeps the classifier scoring after the models' budget is spent", async () => {
    const w = world({ env: { AI_DAILY_BUDGET_USD: "0.05" }, classifierBudget: 1 });
    await run(w);
    const all = w.engine.journal.recentCandidates(3000);
    const stopped = all.filter((c) => /budget/i.test(c.reason ?? ""));
    // The models ran out of budget ...
    expect(stopped.length).toBeGreaterThan(0);
    expect(stopped.every((c) => /^Passed the classifier; AI unavailable/.test(c.reason ?? ""))).toBe(true);
    // ... but every opportunity they could not decide had been scored, so the
    // classifier is graded on it, and none was turned away unscored.
    expect(stopped.every((c) => c.jevP !== null)).toBe(true);
    expect(all.some((c) => /Classifier unavailable/.test(c.reason ?? ""))).toBe(false);
  }, 60_000);

  it("halts on the kill switch and takes no further trades", async () => {
    const w = world();
    await w.engine.start();
    w.engine.halt("test");
    await w.feed.finished();
    await w.engine.idle();

    expect(w.engine.journal.recentTrades(10)).toHaveLength(0);
    const reasons = w.engine.journal.recentCandidates(2000).map((c) => c.reason ?? "");
    expect(reasons.some((r) => r.includes("Halted: test"))).toBe(true);
  }, 60_000);

  it("stops for the day at the daily loss budget", async () => {
    // A tiny budget is exhausted by the first losing trade.
    const w = world({ env: { DAILY_LOSS_PCT_OF_CUSHION: "0.02" } });
    await run(w);
    const byDay = new Map<string, number>();
    for (const t of w.engine.journal.closedTrades({})) {
      byDay.set(t.tradingDay, (byDay.get(t.tradingDay) ?? 0) + (t.pnl ?? 0));
    }
    // Budget is $40 (2% of the $2,000 cushion). A day can overshoot by one
    // trade's risk, never by a run of losses.
    for (const pnl of byDay.values()) expect(pnl).toBeGreaterThan(-40 - 125);
  }, 60_000);

  it("in approval mode, places nothing until a trade is approved", async () => {
    const w = world({ env: { AUTONOMY: "approve", APPROVAL_TIMEOUT_SEC: "120" } });
    await run(w);

    expect(w.engine.journal.recentTrades(10)).toHaveLength(0);
    const candidates = w.engine.journal.recentCandidates(3000);
    const offered = candidates.filter((c) => c.stage === "approval");
    expect(offered.length).toBeGreaterThan(0);
    // offers that were never answered expire
    const lapsed = offered.filter((c) => c.reason === "Approval was not given in time");
    expect(lapsed.length).toBeGreaterThanOrEqual(offered.length - 1);
  }, 60_000);

  it("in approval mode, an approved trade is placed and a rejected one is not", async () => {
    const w = world({
      env: { AUTONOMY: "approve", APPROVAL_TIMEOUT_SEC: "100000" },
      to: Date.parse("2026-09-22T18:00:00Z"),
    });
    await run(w);

    const pending = w.engine.pendingApprovals();
    expect(pending.length).toBeGreaterThan(0);
    const [first, second] = pending;

    if (second) {
      expect(w.engine.rejectApproval(second.candidateId)).toBe(true);
      expect(w.engine.journal.getCandidate(second.candidateId)).toMatchObject({
        action: "skipped",
        reason: "Rejected by you",
      });
      expect((await w.engine.approve(second.candidateId)).ok).toBe(false);
    }

    const res = await w.engine.approve(first!.candidateId);
    const row = w.engine.journal.getCandidate(first!.candidateId)!;
    if (res.ok) {
      expect(row).toMatchObject({ action: "traded", stage: "executed" });
      expect(w.engine.journal.recentTrades(10)).toHaveLength(1);
    } else {
      // conditions changed while the offer waited; it must say why
      expect(row.action).toBe("skipped");
      expect((row.reason as string).length).toBeGreaterThan(5);
      expect(w.engine.journal.recentTrades(10)).toHaveLength(0);
    }
    // an approval cannot be replayed
    expect((await w.engine.approve(first!.candidateId)).ok).toBe(false);
  }, 60_000);

  it("resumes open trades and its risk state after a restart", async () => {
    const db = openDb(":memory:");
    // Stop mid-session, while a trade is likely to be open
    const first = world({ db, to: Date.parse("2026-09-22T16:00:00Z") });
    await run(first);
    const openBefore = first.engine.journal.openTrades();
    const stateBefore = { ...first.engine.risk.state };
    const closedBefore = first.engine.journal.closedTrades({}).length;
    await first.engine.stop();

    const second = world({ db });
    second.clock.set(Date.parse("2026-09-22T16:00:00Z"));
    await second.engine.start();

    expect(second.engine.trades.openTrades().map((t) => t.id)).toEqual(
      openBefore.map((t) => t.id)
    );
    expect(second.engine.risk.state.lossFloor).toBe(stateBefore.lossFloor);
    expect(second.engine.risk.state.tradesToday).toBe(stateBefore.tradesToday);
    expect(second.engine.journal.listStrategies()).toHaveLength(seedStrategies().length);

    await second.feed.finished();
    await second.engine.idle();
    expect(second.engine.journal.closedTrades({}).length).toBeGreaterThanOrEqual(
      closedBefore + openBefore.length
    );
  }, 90_000);
});

describe("Engine, on a login that holds several accounts", () => {
  const MINE = describeAccount({ id: "101", name: "50KTC-V2-11111-001", balance: 50_000, canTrade: true });
  const NEXT = describeAccount({ id: "202", name: "50KTC-V2-22222-002", balance: 50_000, canTrade: true });
  const THEIRS = describeAccount({ id: "303", name: "50KTC-V2-33333-003", balance: 50_000, canTrade: true });
  const theirs = (root: string, side: "long" | "short"): HeldElsewhere => ({
    accountName: THEIRS.name,
    root,
    side,
    size: 2,
  });

  it("trades only the account on its list, on a login that holds others", async () => {
    let looked = 0;
    const fixed = new FixedDirectory([MINE, THEIRS]);
    const w = world({
      directory: {
        list: () => fixed.list(),
        positionsElsewhere: async () => {
          looked++;
          return { ok: true, value: [] };
        },
      },
      allowed: ["101"],
    });
    await run(w);
    const j = w.engine.journal;

    // One account on the list, so there was nothing to choose
    expect(w.engine.desk.selectedId).toBe("101");
    const trades = j.recentTrades(500);
    expect(trades.length).toBeGreaterThan(0);
    expect(j.closedTrades({}).length).toBe(j.closedTrades({ account: "paper:101" }).length);
    expect(j.dayResults("paper:303")).toEqual([]);
    // It was not asked to look at the other account, and did not
    expect(looked).toBe(0);

    await w.engine.killSwitch();
    await w.engine.idle();
    const r = await w.engine.selectAccount("303");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/Not on the list of accounts this engine may trade/);
    expect(w.engine.desk.selectedId).toBe("101");
  });

  it("trades nothing when no account is on its list", async () => {
    const w = world({ directory: new FixedDirectory([MINE, THEIRS]), allowed: [] });
    await run(w);
    expect(w.engine.journal.recentTrades(10)).toEqual([]);
    expect(w.engine.status().account).toMatchObject({ ready: false, selected: null });
    const reasons = w.engine.journal.recentCandidates(5000).map((c) => c.reason ?? "");
    expect(reasons.some((x) => /TOPSTEP_ALLOWED_ACCOUNTS/.test(x))).toBe(true);
  });

  it("trades nothing until an account has been chosen, when several are on its list", async () => {
    const w = world({ directory: new FixedDirectory([MINE, THEIRS]), allowed: ["101", "303"] });
    await run(w);
    const j = w.engine.journal;
    expect(j.recentTrades(10)).toEqual([]);
    expect(w.engine.status().account).toMatchObject({ ready: false, selected: null });
    const stopped = j.recentCandidates(5000).filter((c) => /accounts may be traded/.test(c.reason ?? ""));
    expect(stopped.length).toBeGreaterThan(0);
    // It goes on following opportunities to their outcomes, so nothing is lost to learning
    expect(j.recentCandidates(5000).some((c) => c.outcome !== null)).toBe(true);
  });

  it("when asked to check, never takes the opposite side of a position in another account", async () => {
    // The other program is short the Nasdaq throughout
    const w = world({
      directory: new FixedDirectory([MINE, THEIRS], () => [theirs("MNQ", "short")]),
      allowed: ["101"],
      env: { CROSS_ACCOUNT_GUARD: "true" },
    });
    await run(w);
    const j = w.engine.journal;
    const trades = j.recentTrades(500);
    expect(trades.length).toBeGreaterThan(0);
    expect(trades.filter((t) => t.symbol === "NQ" && t.side === "long")).toEqual([]);

    const refused = j
      .recentCandidates(5000)
      .filter((c) => /hedging across accounts/.test(c.reason ?? ""));
    expect(refused.length).toBeGreaterThan(0);
    expect(refused.every((c) => c.symbol === "NQ" && c.side === "long")).toBe(true);
    expect(refused[0]?.reason).toMatch(/50KTC-V2-33333-003 is short 2 MNQ/);
  });

  it("trades as usual beside an account that holds nothing opposite", async () => {
    const alone = world();
    await run(alone);
    const beside = world({
      directory: new FixedDirectory([MINE, THEIRS], () => [theirs("CL", "long")]),
      allowed: ["101"],
      env: { CROSS_ACCOUNT_GUARD: "true" },
    });
    await run(beside);
    expect(beside.engine.journal.recentTrades(500).length).toBe(
      alone.engine.journal.recentTrades(500).length
    );
  });

  it("closes its own position when another account moves opposite to it", async () => {
    let engine: Engine | null = null;
    let clock: SimClock | null = null;
    // Ten minutes after the engine opens a position, the other program
    // takes the other side of the same market.
    const directory = new FixedDirectory([MINE, THEIRS], () =>
      (engine?.trades.openTrades() ?? [])
        .filter((t) => (clock as SimClock).now() - t.entryT >= 10 * 60_000)
        .map((t) => theirs(t.symbol, t.side === "long" ? "short" : "long"))
    );
    const w = world({
      directory,
      allowed: ["101"],
      env: { CROSS_ACCOUNT_GUARD: "true", CROSS_ACCOUNT_POLL_SEC: "15" },
    });
    engine = w.engine;
    clock = w.clock;
    await run(w);

    const trades = w.engine.journal.recentTrades(500).filter((t) => t.status === "closed");
    expect(trades.length).toBeGreaterThan(0);
    const long = trades.filter((t) => (t.exitT as number) - t.entryT > 12 * 60_000);
    expect(long).toEqual([]);
    expect(trades.some((t) => t.exitReason === "hedge_guard")).toBe(true);
  });

  it("refuses to trade while the other accounts cannot be read", async () => {
    const fixed = new FixedDirectory([MINE, THEIRS]);
    const w = world({
      directory: {
        list: () => fixed.list(),
        positionsElsewhere: async () => ({ ok: false, error: "Position search: timeout" }),
      },
      allowed: ["101"],
      env: { CROSS_ACCOUNT_GUARD: "true" },
    });
    await run(w);
    expect(w.engine.journal.recentTrades(10)).toEqual([]);
    const reasons = w.engine.journal.recentCandidates(5000).map((c) => c.reason ?? "");
    expect(reasons.some((r) => /could not be read/.test(r))).toBe(true);
  });

  it("starts a new account's books from nothing, and keeps the old ones", async () => {
    const w = world({
      directory: new FixedDirectory([MINE, NEXT]),
      allowed: ["101", "202"],
      startAccount: "101",
    });
    await run(w);
    const j = w.engine.journal;
    await w.engine.killSwitch();
    await w.engine.idle();
    const first = j.closedTrades({ account: "paper:101" });
    expect(first.length).toBeGreaterThan(0);
    const balance = w.engine.risk.state.balance;
    expect(balance).not.toBe(50_000);

    const r = await w.engine.selectAccount("202");
    expect(r.ok).toBe(true);
    expect(j.account).toBe("paper:202");
    expect(w.engine.risk.state.balance).toBe(50_000);
    expect(j.closedTrades({ account: j.account })).toEqual([]);
    expect(j.equitySeries(0)).toEqual([]);
    // Strategies are judged on everything they have done, whichever account it was in
    expect(j.closedTrades({}).length).toBe(first.length);

    const back = await w.engine.selectAccount("101");
    expect(back.ok).toBe(true);
    expect(w.engine.risk.state.balance).toBeCloseTo(balance, 6);
  });

  it("will not change account from the dashboard while a position is open", async () => {
    const w = world({
      directory: new FixedDirectory([MINE, NEXT]),
      allowed: ["101", "202"],
      startAccount: "101",
      // Stop mid-session, where a position is likely to be open
      to: Date.parse("2026-09-22T15:30:00Z"),
    });
    await run(w);
    if (w.engine.trades.openTrades().length === 0) return;
    const r = await w.engine.selectAccount("202");
    expect(r.ok).toBe(false);
    expect(w.engine.desk.selectedId).toBe("101");
  });
});

describe("Engine, real orders only for strategies cleared for them", () => {
  const DAY = 86_400_000;
  const metrics = (over: Partial<Metrics>): Metrics => ({ ...EMPTY_METRICS, ...over });

  /**
   * Every seed promoted. With `cleared`, each also has a history that passes
   * the lab's test and twelve earlier days of live results that agree.
   */
  function promoted(cleared: boolean, file = ":memory:"): Db {
    const db = openDb(file);
    const journal = new Journal(db, new SimClock(LIVE_FROM));
    for (const spec of seedStrategies()) {
      journal.upsertStrategy({
        spec,
        status: "live",
        origin: "seed",
        backtest: cleared
          ? {
              at: LIVE_FROM + DAY,
              symbols: ["NQ", "GC"],
              bars: 100_000,
              from: 0,
              to: LIVE_FROM,
              all: metrics({ trades: 400, avgR: 0.2, tStat: 3.5, avgBarsHeld: 12 }),
              inSample: metrics({ trades: 280, avgR: 0.22, profitFactor: 1.4 }),
              outSample: metrics({ trades: 120, avgR: 0.16, profitFactor: 1.25 }),
              bySymbol: {},
            }
          : undefined,
      });
      if (!cleared) continue;
      // Two results a day for twelve days: enough days and enough results.
      for (let d = 1; d <= 12; d++) {
        for (let k = 0; k < 2; k++) {
          const t = LIVE_FROM - d * DAY - 5 * 3_600_000 + k * 3_600_000;
          const id = journal.insertCandidate(
            {
              t, symbol: "NQ", strategyId: spec.id, strategyName: spec.name, side: spec.side,
              entry: 20000, stop: 19990, target: 20020, riskTicks: 40, targetR: 2,
              regime: "trend", session: "rth", features: {}, plan: null,
            } as never,
            { stage: "scout", action: "shadow", reason: "earlier live result" }
          );
          const r = d % 2 === 0 ? 0.9 : -0.3;
          journal.updateCandidate(id, { outcome: r > 0 ? "win" : "loss", outcomeR: r, outcomeT: t + 1_800_000 } as never);
        }
      }
    }
    return db;
  }

  const count = (db: Db, sql: string): number => (db.query(sql).get() as { n: number }).n;

  it("sends nothing for a strategy that is promoted but not cleared", async () => {
    const w = world({ db: promoted(false), live: true });
    expect(w.engine.refreshProduction(true).some((v) => v.cleared)).toBe(false);
    await run(w);
    expect(count(w.db, "SELECT COUNT(*) AS n FROM trades")).toBe(0);
    expect(count(w.db, "SELECT COUNT(*) AS n FROM candidates WHERE reason LIKE '%Not cleared for real orders%'")).toBeGreaterThan(0);
  }, 60_000);

  it("trades the same strategies on paper, so the replay does offer setups", async () => {
    const w = world({ db: promoted(false), env: { PAPER_TRADES_SHADOW: "false" } });
    await run(w);
    expect(count(w.db, "SELECT COUNT(*) AS n FROM trades")).toBeGreaterThan(0);
  }, 60_000);

  it("sends orders for strategies that clear the bar", async () => {
    const w = world({ db: promoted(true), live: true });
    const verdicts = w.engine.refreshProduction(true);
    expect(verdicts.filter((v) => !v.cleared).map((v) => v.reason)).toEqual([]);
    await run(w);
    expect(count(w.db, "SELECT COUNT(*) AS n FROM trades WHERE mode = 'live'")).toBeGreaterThan(0);
  }, 60_000);

  // A Practice account holds no money, so it takes every setup paper would,
  // as real orders, and the order path is tried on every trade.
  const PRACTICE = describeAccount({ id: "p1", name: "PRAC-V2-0000-00000001", balance: 50_000, canTrade: true });
  const COMBINE = describeAccount({ id: "c1", name: "50KTC-V2-0000-00000002", balance: 50_000, canTrade: true });

  it("on a Practice account, sends orders for every strategy, cleared or not", async () => {
    const w = world({ db: promoted(false), live: true, directory: new FixedDirectory([PRACTICE]), allowed: ["p1"] });
    await run(w);
    expect(w.engine.desk.selectedId).toBe("p1");
    expect(w.engine.realMoney).toBe(false);
    expect(count(w.db, "SELECT COUNT(*) AS n FROM trades WHERE mode = 'live' AND account = 'live:p1'")).toBeGreaterThan(0);
    expect(count(w.db, "SELECT COUNT(*) AS n FROM candidates WHERE reason LIKE '%Not cleared%'")).toBe(0);
  }, 60_000);

  it("on a Combine, the same strategies send nothing", async () => {
    const w = world({ db: promoted(false), live: true, directory: new FixedDirectory([COMBINE]), allowed: ["c1"] });
    await run(w);
    expect(w.engine.desk.selectedId).toBe("c1");
    expect(w.engine.realMoney).toBe(true);
    expect(count(w.db, "SELECT COUNT(*) AS n FROM trades")).toBe(0);
  }, 60_000);

  // ---- A Practice account and a Combine at once ---------------------------

  const tmpFile = () => join(mkdtempSync(join(tmpdir(), "mai-books-")), "engine.db");
  const both = (cleared: boolean) => {
    const file = tmpFile();
    promoted(cleared, file);
    return world({
      file,
      live: true,
      books: true,
      directory: new FixedDirectory([PRACTICE, COMBINE]),
      allowed: ["p1", "c1"],
      startAccount: "p1",
    });
  };

  /** Pairs of trades on the same market, in different accounts, open at the same time on opposite sides. */
  const opposite = (db: Db): number =>
    count(
      db,
      `SELECT COUNT(*) AS n FROM trades a JOIN trades b
         ON a.symbol = b.symbol AND a.account < b.account AND a.side != b.side
        AND a.entry_t < COALESCE(b.exit_t, 9e15) AND b.entry_t < COALESCE(a.exit_t, 9e15)`
    );

  it("trades a Combine beside the Practice account, and sends it nothing that is not cleared", async () => {
    const w = both(false);
    await run(w);
    expect(w.engine.desk.selectedId).toBe("p1");
    expect(w.engine.books.map((b) => b.id)).toEqual(["c1"]);
    expect(w.engine.books[0]?.ready).toBe(true);
    expect(count(w.db, "SELECT COUNT(*) AS n FROM trades WHERE account = 'live:p1'")).toBeGreaterThan(0);
    expect(count(w.db, "SELECT COUNT(*) AS n FROM trades WHERE account = 'live:c1'")).toBe(0);
    // The Combine's desk remembers its account apart from the engine's own.
    expect(w.engine.kv.get<string>("selected_account")).toBe("p1");
  }, 90_000);

  it("sends cleared strategies to the Combine too, and never holds opposite sides across the two", async () => {
    const w = both(true);
    await run(w);
    expect(count(w.db, "SELECT COUNT(*) AS n FROM trades WHERE account = 'live:p1'")).toBeGreaterThan(0);
    expect(count(w.db, "SELECT COUNT(*) AS n FROM trades WHERE account = 'live:c1'")).toBeGreaterThan(0);
    expect(opposite(w.db)).toBe(0);
    // The Combine's books are its own: its journal reads its trades and only those.
    const c1 = w.engine.books[0] as NonNullable<(typeof w.engine.books)[0]>;
    expect(c1.journal.account).toBe("live:c1");
    expect(w.engine.journal.account).toBe("live:p1");
    expect(c1.journal.closedTrades({ account: c1.journal.account }).length).toBe(
      count(w.db, "SELECT COUNT(*) AS n FROM trades WHERE account = 'live:c1' AND status = 'closed'")
    );
  }, 90_000);
});

describe("compliance checks", () => {
  it("reads connected VPN services from scutil", () => {
    const out = [
      "Available network connection services in the current set (*=enabled):",
      '* (Disconnected)   11111111-2222 IPSec              "Office VPN"             [IPSec]',
      '* (Connected)      33333333-4444 VPN (com.nordvpn)  "NordVPN NordLynx"       [VPN:com.nordvpn]',
    ].join("\n");
    expect(parseScutil(out)).toEqual(["NordVPN NordLynx"]);
    expect(parseScutil("")).toEqual([]);
  });

  it("reads the default route's interface", () => {
    expect(parseDefaultInterface("   route to: default\n  interface: en0\n")).toBe("en0");
    expect(parseDefaultInterface("nothing")).toBeNull();
  });

  const runner =
    (scutil: string, iface: string) =>
    async (cmd: string[]) => ({
      ok: true,
      stdout: cmd[0]!.includes("scutil") ? scutil : `  interface: ${iface}\n`,
    });

  it("flags a connected VPN service", async () => {
    const s = await detectVpn("darwin", runner('* (Connected) x "Proton VPN" [VPN]', "en0"));
    expect(s).toMatchObject({ active: true, checked: true });
    expect(s.detail).toContain("Proton VPN");
  });

  it("flags traffic routed through a tunnel even with no listed service", async () => {
    const s = await detectVpn("darwin", runner("", "utun4"));
    expect(s.active).toBe(true);
    expect(s.detail).toContain("utun4");
  });

  it("is clear on an ordinary connection", async () => {
    expect(await detectVpn("darwin", runner("", "en0"))).toMatchObject({
      active: false,
      checked: true,
    });
  });

  it("says when it could not check, rather than reporting all clear", async () => {
    const failing = async () => ({ ok: false, stdout: "" });
    expect(await detectVpn("darwin", failing)).toMatchObject({ checked: false });
    expect(await detectVpn("linux", failing)).toMatchObject({ checked: false });
  });

  it("reads a Linux default route and flags a tunnel", async () => {
    expect(parseLinuxDefaultInterface("default via 192.168.1.1 dev wlan0 proto dhcp metric 600\n")).toBe("wlan0");
    expect(parseLinuxDefaultInterface("")).toBeNull();
    const linux = (route: string, win = "") => async (cmd: string[]) => ({
      ok: true,
      stdout: cmd[0] === "ip" ? route : win,
    });
    expect(await detectVpn("linux", linux("default dev wg0 scope link\n"), {})).toMatchObject({ active: true, checked: true });
    expect(await detectVpn("linux", linux("default via 10.0.0.1 dev eth0\n"), {})).toMatchObject({ active: false, checked: true });
  });

  it("asks Windows for VPN adapters under WSL", async () => {
    const wsl = { WSL_DISTRO_NAME: "Ubuntu" };
    const run = (win: string) => async (cmd: string[]) => ({
      ok: true,
      stdout: cmd[0] === "ip" ? "default via 172.20.0.1 dev eth0\n" : win,
    });
    const on = await detectVpn("linux", run("Wi-Fi | Intel Wi-Fi 6\nNordLynx | NordLynx Tunnel\n"), wsl);
    expect(on).toMatchObject({ active: true, checked: true });
    expect(on.detail).toContain("NordLynx");
    expect(await detectVpn("linux", run("Wi-Fi | Intel Wi-Fi 6\n"), wsl)).toMatchObject({ active: false, checked: true });
    const noWindows = async (cmd: string[]) => ({ ok: cmd[0] === "ip", stdout: "default via 172.20.0.1 dev eth0\n" });
    expect(await detectVpn("linux", noWindows, wsl)).toMatchObject({ checked: false });
  });

  it("recognizes server environments", () => {
    expect(detectHost("darwin", {}).looksLikeServer).toBe(false);
    expect(detectHost("darwin", { KUBERNETES_SERVICE_HOST: "10.0.0.1" }).looksLikeServer).toBe(true);
    expect(detectHost("linux", { FLY_APP_NAME: "bot" }).looksLikeServer).toBe(true);
    expect(detectHost("linux", {}).looksLikeServer).toBe(true);
    expect(detectHost("linux", { DISPLAY: ":0" }).looksLikeServer).toBe(false);
    expect(detectHost("linux", { WSL_DISTRO_NAME: "Ubuntu" }).looksLikeServer).toBe(false);
  });

  it("does not mistake a developer's laptop for a server", () => {
    // Cloud tooling is configured through variables like these on personal machines.
    const laptop = {
      GOOGLE_CLOUD_PROJECT: "my-project",
      AWS_REGION: "us-east-1",
      AWS_PROFILE: "default",
      AZURE_SUBSCRIPTION_ID: "abc",
    };
    expect(detectHost("darwin", laptop).looksLikeServer).toBe(false);
  });
});

describe("config interlocks", () => {
  it("refuses placeholder AI anywhere near a real market", () => {
    expect(() => loadConfig({ AI_STUB: "true" })).toThrow("only allowed with FEED=sim");
    expect(() => loadConfig({ AI_STUB: "true", FEED: "projectx" })).toThrow();
    expect(loadConfig({ AI_STUB: "true", FEED: "sim" }).ai.stub).toBe(true);
  });

  it("refuses simulated data with live orders", () => {
    expect(() =>
      loadConfig({
        FEED: "sim",
        TRADING_MODE: "live",
      })
    ).toThrow("cannot be combined");
  });
});
