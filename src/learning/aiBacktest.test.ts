import { describe, expect, it } from "bun:test";
import { MemoryLedger, OpenRouterClient } from "../clients/openrouter";
import { SimClock } from "../core/clock";
import { loadConfig } from "../core/config";
import { getInstrument } from "../core/instruments";
import { Logger } from "../core/logger";
import { hashString, seededRng } from "../core/random";
import type { Bar, Candidate, InstrumentSpec } from "../core/types";
import { Analyst } from "../intelligence/analyst";
import { JevGate } from "../intelligence/jevGate";
import { generateBars } from "../market/synthetic";
import { rulesFor } from "../topstep/rules";
import { openDb, type Db } from "../storage/db";
import { Journal } from "../storage/journal";
import { seedStrategies } from "../strategies/library";
import { AiBacktest, resolveOutcome } from "./aiBacktest";
import { ModelArena } from "./arena";

const NOW = Date.parse("2026-09-26T05:00:00Z");
const cfg = loadConfig({});
const MNQ = getInstrument("NQ");
const SESSION = { hardCloseMin: 15 * 60 + 10, holidays: new Set<string>() };
const SHARP = "lab/sharp";
const DULL = "lab/dull";

interface Asked {
  url: string;
  model: string;
  body: Record<string, unknown>;
}

/**
 * A stand-in AI. "dull" answers at random. "sharp" is given real skill the
 * only way a test can: it is told the outcome and gets it right 80% of the
 * time. How a model comes by its skill is not what is under test; whether
 * the replay can measure it is.
 */
function fakeAi(opts: { fail?: boolean; passAll?: boolean; db?: () => Db } = {}) {
  const asked: Asked[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const raw = String(init.body);
    const body = JSON.parse(raw) as Record<string, unknown>;
    asked.push({ url: String(url), model: String(body.model), body });
    if (opts.fail) return new Response("{}", { status: 503 });

    if (String(url).includes("/alpha/decisions")) {
      const rng = seededRng(hashString(raw));
      return new Response(
        JSON.stringify({
          model: body.model,
          answers: {
            win: { type: "noul", noul: opts.passAll ? 0.7 : 0.3 + rng() * 0.5 },
            quality: { type: "score", score: opts.passAll ? 3 : rng() * 4, confidence: 0.7, probabilities: {} },
            regime: { type: "choice", choice: "ranging", confidence: 0.7, probabilities: {} },
            news_risk: { type: "noul", noul: 0.1 },
          },
          usage: { input_tokens: 800, output_tokens: 40, cost: 0.0000336 },
        })
      );
    }

    const prompt = (body.messages as { content: string }[])[1]!.content;
    const rng = seededRng(hashString(raw));
    const known = opts.db?.()
      .query<{ outcome_r: number }, [string]>(
        "SELECT outcome_r FROM history_cases WHERE prompt = ?"
      )
      .get(prompt);
    const right = rng() < 0.8;
    const take =
      body.model === SHARP && known
        ? (known.outcome_r > 0) === right
        : rng() < 0.5;
    return new Response(
      JSON.stringify({
        model: body.model,
        choices: [
          {
            message: {
              content: JSON.stringify({
                decision: take ? "take" : "skip",
                confidence: 0.6,
                size_factor: 0.5,
                thesis: "A test answer derived from how stretched price is from its mean.",
                risks: [],
                invalidation: "n/a",
                management: { breakeven_at_r: null, trail_atr_mult: null, max_hold_bars: null },
              }),
            },
          },
        ],
        usage: {
          prompt_tokens: 1900,
          completion_tokens: 400,
          cost: body.model === SHARP ? 0.04 : 0.003,
        },
      })
    );
  }) as unknown as typeof fetch;
  return { fetchImpl, asked };
}

function world(opts: { ai?: ReturnType<typeof fakeAi>; target?: number; notBefore?: number; db?: Db } = {}) {
  const clock = new SimClock(NOW);
  const db = opts.db ?? openDb(":memory:");
  const journal = new Journal(db, clock);
  const ai = opts.ai ?? fakeAi({ passAll: true, db: () => db });
  const client = new OpenRouterClient({
    apiKey: "k",
    clock,
    ledger: new MemoryLedger(),
    dailyBudgetUsd: 1000,
    monthlyBudgetUsd: 10000,
    maxRetries: 0,
    fetchImpl: ai.fetchImpl,
  });
  const arena = new ModelArena(db, clock, { entry: [DULL, SHARP], review: [] });
  const instruments = new Map<string, InstrumentSpec>([["NQ", getInstrument("NQ")]]);

  if (journal.listStrategies().length === 0) {
    for (const spec of seedStrategies()) {
      journal.upsertStrategy({ spec, status: "shadow", origin: "seed" });
    }
    journal.upsertBars(
      "NQ",
      "5m",
      generateBars({
        symbol: "NQ",
        tf: "5m",
        from: NOW - 45 * 86_400_000,
        to: NOW,
        startPrice: 20000,
        tickSize: 0.25,
        barVol: 0.0006,
        seed: 9,
      })
    );
    journal.setRolls("NQ", [{ t: 0, from: null, to: "NQ", offset: 0 }]);
  }

  const replay = new AiBacktest({
    journal,
    arena,
    gate: new JevGate(client, "typesafe/jev-1.13", cfg.pipeline),
    analyst: new Analyst(client, cfg.ai),
    instruments,
    rules: rulesFor("combine", 50_000),
    session: SESSION,
    clock,
    log: new Logger(clock, "error", true).scope("replay"),
    risk: cfg.risk,
    notBefore: opts.notBefore,
    target: opts.target ?? 100,
  });
  return { replay, arena, journal, db, asked: ai.asked, clock };
}

const free = { maxScored: 100_000, maxAsked: 100_000, canSpend: () => true };

describe("resolveOutcome", () => {
  const T0 = Date.parse("2026-09-22T14:00:00Z"); // 09:00 CT
  const flat = (i: number, o: number, h: number, l: number, c: number): Bar => ({
    t: T0 + i * 300_000,
    o,
    h,
    l,
    c,
    v: 100,
  });
  const c: Candidate = {
    t: T0 + 300_000,
    symbol: "NQ",
    strategyId: "s",
    strategyName: "S",
    side: "long",
    entry: 20000,
    stop: 19980,
    target: 20040,
    riskTicks: 80,
    targetR: 2,
    regime: "ranging",
    session: "rth_open",
    features: {},
    plan: {},
  };
  const atr = () => 20;

  it("follows the bars after the signal, never the signal bar itself", () => {
    const bars = [
      flat(0, 20000, 20100, 19900, 20000), // the signal bar: both levels inside it
      flat(1, 20000, 20010, 19995, 20005),
      flat(2, 20005, 20045, 20000, 20040),
    ];
    expect(resolveOutcome(bars, 0, c, MNQ, SESSION, 10, atr)).toMatchObject({
      outcome: "win",
      t: T0 + 3 * 300_000,
    });
  });

  it("returns nothing when the data ends before the trade does", () => {
    const bars = [flat(0, 20000, 20001, 19999, 20000), flat(1, 20000, 20005, 19995, 20000)];
    expect(resolveOutcome(bars, 0, c, MNQ, SESSION, 10, atr)).toBeNull();
  });

  it("closes at the last price before a break in the data", () => {
    const bars = [
      flat(0, 20000, 20001, 19999, 20000),
      flat(1, 20000, 20012, 19995, 20010),
      flat(200, 20300, 20310, 20290, 20300), // hours later, far above the target
    ];
    const out = resolveOutcome(bars, 0, c, MNQ, SESSION, 10, atr);
    expect(out?.outcome).toBe("timeout");
    // out at 20010 less slippage, not at the price after the break
    expect(out?.r).toBeLessThan(0.6);
    expect(out?.t).toBe(T0 + 2 * 300_000);
  });

  it("is flat before the daily close", () => {
    // 14:55 CT bar closes at 15:00, ten minutes before the hard close
    const late = Date.parse("2026-09-22T19:50:00Z");
    const bars = [0, 1, 2].map((i) => ({
      t: late + i * 300_000, o: 20000, h: 20005, l: 19995, c: 20002, v: 1,
    }));
    const out = resolveOutcome(bars, 0, { ...c, t: late + 300_000 }, MNQ, SESSION, 10, atr);
    expect(out).toMatchObject({ outcome: "timeout", t: late + 2 * 300_000 });
  });
});

describe("AiBacktest.build", () => {
  it("rebuilds opportunities from price history, each with a known outcome", () => {
    const { replay, db } = world();
    const built = replay.build();
    expect(built).toBeGreaterThan(100);

    const rows = db
      .query<{ t: number; outcome_t: number; outcome_r: number; outcome: string }, []>(
        "SELECT t, outcome_t, outcome_r, outcome FROM history_cases"
      )
      .all();
    for (const r of rows) {
      expect(r.outcome_t).toBeGreaterThan(r.t);
      expect(Number.isFinite(r.outcome_r)).toBe(true);
      expect(["win", "loss", "timeout"]).toContain(r.outcome);
    }
    // costs are charged: a full stop-out is worse than -1R
    expect(Math.min(...rows.map((r) => r.outcome_r))).toBeLessThan(-1);
  });

  it("does not build the same case twice", () => {
    const { replay } = world();
    const first = replay.build();
    expect(replay.build()).toBe(0);
    expect(replay.progress().cases).toBe(first);
  });

  it("can be limited to recent history", () => {
    const all = world().replay.build();
    const recent = world({ notBefore: NOW - 10 * 86_400_000 });
    const built = recent.replay.build();
    expect(built).toBeGreaterThan(0);
    expect(built).toBeLessThan(all / 2);
    const oldest = recent.db
      .query<{ t: number }, []>("SELECT MIN(t) AS t FROM history_cases")
      .get()!.t;
    expect(oldest).toBeGreaterThan(NOW - 10 * 86_400_000);
  });

  it("keeps replayed history out of the record of live results", () => {
    const { replay, journal } = world();
    replay.build();
    expect(journal.recentCandidates(10)).toHaveLength(0);
    expect(journal.shadowStats("orb-long").n).toBe(0);
  });
});

describe("AiBacktest.step", () => {
  it("puts each opportunity to every model, word for word, and grades at once", async () => {
    const { replay, arena, asked } = world({ target: 40 });
    const step = await replay.step(free);
    expect(step.stoppedBy).toBe("done");
    expect(replay.progress()).toMatchObject({ decided: 40, done: true });

    const byPrompt = new Map<string, string[]>();
    for (const a of asked.filter((x) => x.url.includes("/chat/completions"))) {
      const prompt = (a.body.messages as { content: string }[])[1]!.content;
      byPrompt.set(prompt, [...(byPrompt.get(prompt) ?? []), a.model]);
    }
    expect(byPrompt.size).toBe(40);
    for (const models of byPrompt.values()) expect(models.sort()).toEqual([DULL, SHARP]);

    for (const s of arena.stats("entry")) {
      expect(s).toMatchObject({ graded: 40, pending: 0, history: 40, live: 0 });
    }
  });

  it("scores newest first", async () => {
    const { replay, db } = world({ target: 25 });
    const step = await replay.step({ ...free, maxScored: 40 });
    expect(step).toMatchObject({ stoppedBy: "limit", scored: 40, asked: 0 });
    const scored = db
      .query<{ t: number }, []>("SELECT t FROM history_cases WHERE jev_p IS NOT NULL")
      .all()
      .map((r) => r.t);
    const unscoredNewest = db
      .query<{ t: number | null }, []>("SELECT MAX(t) AS t FROM history_cases WHERE jev_p IS NULL")
      .get()!.t as number;
    expect(Math.min(...scored)).toBeGreaterThanOrEqual(unscoredNewest);
  });

  it("builds each question only from what was already known", async () => {
    const { replay, db } = world({ target: 60 });
    await replay.step(free);
    const rows = db
      .query<{ t: number; strategy_id: string; prompt: string }, []>(
        "SELECT t, strategy_id, prompt FROM history_cases WHERE gate_pass = 1"
      )
      .all();
    expect(rows.length).toBeGreaterThanOrEqual(60);

    for (const r of rows) {
      const q = JSON.parse(r.prompt) as {
        track_record: { outcomes_observed: number };
        similar_past_setups: string | { cases: { days_ago: number }[] };
        news: { headlines: unknown[] };
      };
      // outcomes counted are exactly those that had resolved by then
      const known = db
        .query<{ n: number }, [string, number]>(
          "SELECT COUNT(*) AS n FROM history_cases WHERE strategy_id = ? AND outcome_t < ?"
        )
        .get(r.strategy_id, r.t)!.n;
      expect(q.track_record.outcomes_observed).toBe(known);
      if (typeof q.similar_past_setups !== "string") {
        for (const s of q.similar_past_setups.cases) expect(s.days_ago).toBeGreaterThanOrEqual(0);
      }
      expect(q.news.headlines).toEqual([]);
    }
  });

  it("asks the models only about what the classifier passed", async () => {
    const { replay, db, asked } = world({ ai: fakeAi(), target: 30 });
    await replay.step(free);
    const p = replay.progress();
    expect(p.passed).toBeLessThan(p.scored);
    const questions = new Set(
      asked
        .filter((a) => a.url.includes("/chat/completions"))
        .map((a) => (a.body.messages as { content: string }[])[1]!.content)
    );
    const passed = db
      .query<{ prompt: string }, []>("SELECT prompt FROM history_cases WHERE gate_pass = 1")
      .all()
      .map((r) => r.prompt);
    for (const q of questions) expect(passed).toContain(q);
  });

  it("scores everything before it judges anything, so each case is judged with the calibration of its day", async () => {
    const { replay, db } = world({ target: 30 });
    const first = await replay.step({ ...free, maxScored: 50 });
    expect(first.stoppedBy).toBe("limit");
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM history_cases WHERE gate_pass IS NOT NULL").get()!.n).toBe(0);
    expect(replay.progress()).toMatchObject({ scored: 50, gated: 0, passed: 0, decided: 0, done: false });

    const rest = await replay.step(free);
    expect(rest.stoppedBy).toBe("done");
    const p = replay.progress();
    expect(p.gated).toBe(p.cases);
    expect(p.scored).toBe(p.cases);
  });

  it("asks the models about the newest of the cases that passed, first", async () => {
    const { replay, db } = world({ target: 500 });
    await replay.step({ ...free, maxAsked: 20 });
    const askedAbout = db
      .query<{ t: number }, []>(
        `SELECT DISTINCT h.t FROM model_decisions d JOIN history_cases h ON h.id = d.case_id
         WHERE d.case_kind = 'history'`
      )
      .all()
      .map((r) => r.t);
    const notYet = db
      .query<{ t: number | null }, []>(
        `SELECT MAX(t) AS t FROM history_cases
         WHERE gate_pass = 1 AND id NOT IN (SELECT case_id FROM model_decisions WHERE case_kind = 'history')`
      )
      .get()!.t as number;
    expect(askedAbout.length).toBeGreaterThan(0);
    expect(Math.min(...askedAbout)).toBeGreaterThanOrEqual(notYet);
  });

  it("stops at its budget and picks up where it left off", async () => {
    const { replay, arena } = world({ target: 60 });
    const first = await replay.step({ ...free, budgetUsd: 0.5 });
    expect(first.stoppedBy).toBe("budget");
    expect(first.spentUsd).toBeLessThan(0.5 + 0.05);
    const after = replay.progress().decided;
    expect(after).toBeGreaterThan(5);
    expect(after).toBeLessThan(60);

    const second = await replay.step(free);
    expect(second.stoppedBy).toBe("done");
    expect(replay.progress().decided).toBe(60);
    // nothing was asked twice
    for (const s of arena.stats("entry")) expect(s.graded).toBe(60);
  });

  it("respects the limits on one sitting", async () => {
    const { replay } = world({ target: 60 });
    const step = await replay.step({ ...free, maxAsked: 10 });
    expect(step).toMatchObject({ stoppedBy: "limit", asked: 10 });
  });

  it("stops without spending when it may not", async () => {
    const { replay, asked } = world();
    const step = await replay.step({ ...free, canSpend: () => false });
    expect(step.stoppedBy).toBe("unavailable");
    expect(asked).toHaveLength(0);
  });

  it("stops cleanly when the AI is down", async () => {
    const { replay } = world({ ai: fakeAi({ fail: true }) });
    const step = await replay.step(free);
    expect(step).toMatchObject({ stoppedBy: "unavailable", scored: 0, asked: 0 });
  });

  it("says so when there is no history", async () => {
    const db = openDb(":memory:");
    const clock = new SimClock(NOW);
    const journal = new Journal(db, clock);
    journal.upsertStrategy({ spec: seedStrategies()[0]!, status: "shadow", origin: "seed" });
    const { replay } = world({ db });
    expect((await replay.step(free)).stoppedBy).toBe("no history");
  });

  it("survives a restart without redoing work", async () => {
    const db = openDb(":memory:");
    const a = world({ db, target: 30 });
    await a.replay.step({ ...free, maxAsked: 20 });
    const before = a.replay.progress().decided;

    const b = world({ db, target: 30 });
    expect(b.replay.progress().decided).toBe(before);
    await b.replay.step(free);
    expect(b.replay.progress().decided).toBe(30);
    expect(b.asked.filter((x) => x.url.includes("/chat")).length).toBe((30 - before) * 2);
  });
});

describe("what the replay finds", () => {
  it("measures a skilled model against one that guesses", async () => {
    const { replay, arena } = world({ target: 400 });
    await replay.step(free);
    const stats = arena.stats("entry");
    const sharp = stats.find((s) => s.model === SHARP)!;
    const dull = stats.find((s) => s.model === DULL)!;

    expect(sharp.graded).toBeGreaterThan(200);
    expect(sharp.graded).toBe(dull.graded);
    // both faced the same opportunities, so the bar to beat is the same
    expect(sharp.baseline).toBeCloseTo(dull.baseline, 10);

    // guessing does no better than taking everything; skill does much better
    expect(Math.abs(dull.value - dull.baseline / 2)).toBeLessThan(0.15);
    expect(sharp.value).toBeGreaterThan(dull.value + 0.2);
    expect(sharp.value).toBeGreaterThan(sharp.baseline + 0.2);
    expect(sharp.avgActR).toBeGreaterThan(0.5);

    const c = arena.compare("entry", SHARP, DULL);
    expect(c.n).toBe(sharp.graded);
    expect(c.evidenceBetter).toBeGreaterThan(100);
  });

  it("changes the model in use when the evidence is there, and not before", async () => {
    const { replay, arena } = world({ target: 400 });
    expect(arena.champion("entry")).toBe(DULL);
    expect(arena.championInfo("entry").measured).toBe(false);

    // 30 cases each: the skilled model is already ahead, but this is too
    // little to go on
    await replay.step({ ...free, maxAsked: 60 });
    expect(arena.compare("entry", SHARP, DULL).diff).toBeGreaterThan(0);
    expect(arena.review("entry")).toBeNull();
    expect(arena.champion("entry")).toBe(DULL);

    await replay.step(free);
    const change = arena.review("entry");
    expect(change).toMatchObject({ from: DULL, to: SHARP });
    expect(change!.reason).toContain("more per decision");
    expect(arena.championInfo("entry")).toMatchObject({ model: SHARP, measured: true });
    // measured on history alone, and recorded as such
    expect(arena.stats("entry").find((s) => s.model === SHARP)).toMatchObject({ live: 0 });
  });

  it("does not change model when neither is better", async () => {
    // No lookup of outcomes here, so both models are guessing.
    const { replay, arena } = world({ ai: fakeAi({ passAll: true }), target: 400 });
    for (let i = 0; i < 8; i++) {
      await replay.step({ ...free, maxAsked: 80 });
      arena.review("entry");
    }
    expect(arena.stats("entry")[0]!.graded).toBeGreaterThan(200);
    expect(arena.changes()).toEqual([]);
    expect(arena.champion("entry")).toBe(DULL);
  }, 30_000);

  it("reports whether the classifier can tell winners from losers", async () => {
    const { replay } = world({ ai: fakeAi(), target: 50 });
    await replay.step(free);
    const r = replay.classifier();
    expect(r.n).toBeGreaterThan(50);
    // this stand-in scores at random, and is reported as such
    expect(r.auc).toBeGreaterThan(0.35);
    expect(r.auc).toBeLessThan(0.65);
    expect(r.passRate).toBeGreaterThan(0);
    expect(r.passRate).toBeLessThan(1);
    expect(replay.labeledPoints()).toHaveLength(r.n);
  });
});
