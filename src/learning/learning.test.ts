import { beforeEach, describe, expect, it } from "bun:test";
import { SimClock } from "../core/clock";
import { getInstrument } from "../core/instruments";
import { seededRng } from "../core/random";
import type { Bar, Candidate, InstrumentSpec } from "../core/types";
import { openDb, type Db } from "../storage/db";
import { Journal } from "../storage/journal";
import { Bandit, normalCdf } from "./bandit";
import {
  calibrate,
  computeAuc,
  expectedR,
  fitCalibration,
  reliabilityBins,
  type LabeledPoint,
} from "./calibration";
import { Lessons, similarity } from "./lessons";
import { ShadowTracker } from "./shadow";
import { featureDistance, findSimilar } from "./similar";

const NOW = Date.parse("2026-09-29T15:00:00Z");
const BAR_MS = 300_000;

let db: Db;
let clock: SimClock;
let journal: Journal;

beforeEach(() => {
  db = openDb(":memory:");
  clock = new SimClock(NOW);
  journal = new Journal(db, clock);
});

describe("normalCdf", () => {
  it("matches known values", () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 6);
    expect(normalCdf(1.96)).toBeCloseTo(0.975, 3);
    expect(normalCdf(-1.96)).toBeCloseTo(0.025, 3);
  });
});

describe("Bandit", () => {
  it("starts neutral: no evidence means a coin flip and the smallest size", () => {
    const b = new Bandit(db, clock);
    expect(b.probPositive("s", "ranging", "rth_open")).toBe(0.5);
    expect(b.sizeFactor("s", "ranging", "rth_open")).toBe(0.25);
  });

  it("is not swept away by a single lucky trade", () => {
    const b = new Bandit(db, clock);
    const neutralSd = b.posterior("s", "ranging", "rth_open").sd;
    b.update("s", "ranging", "rth_open", 9);
    const p = b.posterior("s", "ranging", "rth_open");
    // clipped to 4R, then one observation against six pseudo-observations of zero
    expect(p.mean).toBeCloseTo(4 / 7, 10);
    // a surprise makes the estimate less certain, not more
    expect(p.sd).toBeGreaterThan(neutralSd);
    // and one trade is not a track record
    expect(b.sizeFactor("s", "ranging", "rth_open")).toBeLessThan(0.3);
  });

  it("earns full size only with both confidence and a track record", () => {
    const b = new Bandit(db, clock);
    const sizes: number[] = [];
    for (let i = 0; i < 30; i++) {
      b.update("s", "ranging", "rth_open", i % 3 === 0 ? -1 : 1.5);
      sizes.push(b.sizeFactor("s", "ranging", "rth_open"));
    }
    expect(sizes[4]).toBeLessThan(0.45);
    expect(sizes[29]).toBeGreaterThan(0.9);
    // size never jumps: it builds gradually
    for (let i = 1; i < sizes.length; i++) {
      expect(sizes[i]! - sizes[i - 1]!).toBeLessThan(0.15);
    }
  });

  it("never counts an observation twice", () => {
    const b = new Bandit(db, clock);
    for (let i = 0; i < 10; i++) b.update("s", "ranging", "rth_open", 1);
    // a strategy with one context has the same record overall as in that context
    expect(b.strategyPosterior("s").mean).toBeCloseTo(
      b.posterior("s", "ranging", "rth_open").mean,
      10
    );
    expect(b.strategyPosterior("s").n).toBe(10);
  });

  it("grows confident in an arm that keeps winning", () => {
    const b = new Bandit(db, clock);
    const seen: number[] = [];
    for (let i = 0; i < 40; i++) {
      b.update("s", "trending_up", "rth_open", i % 3 === 0 ? -1 : 1.5);
      seen.push(b.probPositive("s", "trending_up", "rth_open"));
    }
    expect(seen.at(-1)).toBeGreaterThan(0.95);
    expect(b.sizeFactor("s", "trending_up", "rth_open")).toBe(1);
    expect(b.posterior("s", "trending_up", "rth_open").mean).toBeGreaterThan(0.4);
  });

  it("loses confidence in an arm that keeps losing", () => {
    const b = new Bandit(db, clock);
    for (let i = 0; i < 30; i++) b.update("s", "ranging", "asia", i % 4 === 0 ? 1 : -1);
    expect(b.probPositive("s", "ranging", "asia")).toBeLessThan(0.1);
    expect(b.sizeFactor("s", "ranging", "asia")).toBe(0.25);
  });

  it("lets a new context borrow from the strategy's overall record", () => {
    const b = new Bandit(db, clock);
    for (let i = 0; i < 40; i++) b.update("good", "trending_up", "rth_open", 1);
    for (let i = 0; i < 40; i++) b.update("bad", "trending_up", "rth_open", -1);
    // neither strategy has traded in this context
    expect(b.probPositive("good", "volatile", "asia")).toBeGreaterThan(0.8);
    expect(b.probPositive("bad", "volatile", "asia")).toBeLessThan(0.2);
  });

  it("lets local evidence override the overall record", () => {
    const b = new Bandit(db, clock);
    for (let i = 0; i < 40; i++) b.update("s", "trending_up", "rth_open", 1);
    for (let i = 0; i < 25; i++) b.update("s", "ranging", "asia", -1);
    expect(b.probPositive("s", "trending_up", "rth_open")).toBeGreaterThan(0.9);
    expect(b.probPositive("s", "ranging", "asia")).toBeLessThan(0.2);
  });

  it("forgets: an edge that stops working is noticed", () => {
    const b = new Bandit(db, clock, { halfLifeDays: 20 });
    const day = 86_400_000;
    for (let i = 0; i < 60; i++) {
      b.update("s", "ranging", "rth_mid", 1);
      clock.advance(day);
    }
    const before = b.probPositive("s", "ranging", "rth_mid");
    for (let i = 0; i < 40; i++) {
      b.update("s", "ranging", "rth_mid", -1);
      clock.advance(day);
    }
    const after = b.probPositive("s", "ranging", "rth_mid");
    expect(before).toBeGreaterThan(0.95);
    // 60 wins then 40 losses is net positive, but the wins are old news
    expect(after).toBeLessThan(0.1);
  });

  it("lets stale evidence fade back toward neutral", () => {
    const b = new Bandit(db, clock, { halfLifeDays: 20 });
    for (let i = 0; i < 30; i++) b.update("s", "ranging", "rth_mid", 1);
    const fresh = b.probPositive("s", "ranging", "rth_mid");
    clock.advance(200 * 86_400_000);
    const stale = b.probPositive("s", "ranging", "rth_mid");
    expect(fresh).toBeGreaterThan(0.95);
    expect(stale).toBeLessThan(0.6);
    expect(stale).toBeGreaterThanOrEqual(0.5);
  });

  it("weights hypothetical outcomes less than real ones", () => {
    const real = new Bandit(openDb(":memory:"), clock);
    const shadow = new Bandit(openDb(":memory:"), clock);
    for (let i = 0; i < 10; i++) {
      real.update("s", "r", "x", 1, 1);
      shadow.update("s", "r", "x", 1, 0.5);
    }
    expect(shadow.probPositive("s", "r", "x")).toBeLessThan(real.probPositive("s", "r", "x"));
    expect(shadow.posterior("s", "r", "x").n).toBeLessThan(real.posterior("s", "r", "x").n);
  });

  it("clips freak results and ignores junk", () => {
    const b = new Bandit(db, clock);
    b.update("s", "r", "x", 500);
    expect(b.posterior("s", "r", "x").mean).toBeLessThan(1);
    b.update("s", "r", "x", NaN);
    b.update("s", "r", "x", 1, 0);
    expect(b.posterior("s", "r", "x").n).toBe(1);
  });

  it("seeds from a backtest only once, and only as weak evidence", () => {
    const b = new Bandit(db, clock);
    b.seedFromBacktest("s", 0.4, 200);
    const seeded = b.strategyPosterior("s");
    expect(seeded.mean).toBeGreaterThan(0);
    expect(seeded.n).toBeLessThanOrEqual(6); // 40 trades * 0.15
    b.seedFromBacktest("s", -5, 200);
    expect(b.strategyPosterior("s").mean).toBeCloseTo(seeded.mean, 10);
    // a backtest is a prior for live contexts, not a context of its own
    expect(b.contexts("s")).toEqual([]);
    expect(b.probPositive("s", "ranging", "rth_open")).toBeGreaterThan(0.5);
  });

  it("lets forward results outweigh a flattering backtest", () => {
    const b = new Bandit(db, clock);
    b.seedFromBacktest("s", 0.8, 500);
    for (let i = 0; i < 25; i++) b.update("s", "ranging", "rth_open", -1);
    expect(b.probPositive("s", "ranging", "rth_open")).toBeLessThan(0.1);
  });

  it("survives a restart", () => {
    const first = new Bandit(db, clock);
    for (let i = 0; i < 20; i++) first.update("s", "ranging", "rth_open", 1);
    const p = first.probPositive("s", "ranging", "rth_open");
    const second = new Bandit(db, clock);
    expect(second.probPositive("s", "ranging", "rth_open")).toBeCloseTo(p, 10);
    expect(second.contexts("s")).toHaveLength(1);
  });

  it("Thompson samples spread out when uncertain and tighten with evidence", () => {
    const b = new Bandit(db, clock);
    const spread = (id: string) => {
      const rng = seededRng(1);
      const xs = Array.from({ length: 400 }, () => b.sample(id, "r", "x", rng));
      const m = xs.reduce((a, c) => a + c, 0) / xs.length;
      return Math.sqrt(xs.reduce((a, c) => a + (c - m) ** 2, 0) / xs.length);
    };
    const wide = spread("new");
    for (let i = 0; i < 100; i++) b.update("old", "r", "x", i % 2 ? 1 : -1);
    expect(spread("old")).toBeLessThan(wide * 0.5);
  });
});

function points(n: number, informative: boolean, seed = 5): LabeledPoint[] {
  const rng = seededRng(seed);
  return Array.from({ length: n }, () => {
    const p = 0.2 + rng() * 0.6;
    // informative: true win rate tracks p, but compressed (p=0.8 wins 60%)
    const trueRate = informative ? 0.3 + (p - 0.2) * 0.5 : 0.45;
    const win = rng() < trueRate;
    return { p, win, r: win ? 1.9 : -1.05 };
  });
}

describe("calibration", () => {
  it("measures discrimination: informative scores beat uninformative ones", () => {
    expect(computeAuc(points(2000, true))).toBeGreaterThan(0.58);
    const noise = computeAuc(points(2000, false));
    expect(noise).toBeGreaterThan(0.46);
    expect(noise).toBeLessThan(0.54);
  });

  it("computes AUC exactly on small cases, including ties", () => {
    const mk = (p: number, win: boolean): LabeledPoint => ({ p, win, r: win ? 1 : -1 });
    expect(computeAuc([mk(0.9, true), mk(0.1, false)])).toBe(1);
    expect(computeAuc([mk(0.1, true), mk(0.9, false)])).toBe(0);
    expect(computeAuc([mk(0.5, true), mk(0.5, false)])).toBe(0.5);
    expect(computeAuc([mk(0.5, true)])).toBe(0.5);
  });

  it("corrects an overconfident classifier toward real win rates", () => {
    const m = fitCalibration(points(3000, true), 60);
    // raw 0.8 really wins about 60%; raw 0.2 about 30%
    expect(calibrate(m, 0.8)).toBeGreaterThan(0.52);
    expect(calibrate(m, 0.8)).toBeLessThan(0.68);
    expect(calibrate(m, 0.2)).toBeGreaterThan(0.22);
    expect(calibrate(m, 0.2)).toBeLessThan(0.38);
    expect(m.brierCalibrated).toBeLessThanOrEqual(m.brierRaw);
    expect(m.trusted).toBe(true);
  });

  it("is monotonic: a higher score never maps to a lower win rate", () => {
    const m = fitCalibration(points(800, true), 60);
    let prev = -1;
    for (let p = 0; p <= 1.0001; p += 0.01) {
      const v = calibrate(m, p);
      expect(v).toBeGreaterThanOrEqual(prev - 1e-12);
      prev = v;
    }
  });

  it("does not trust a classifier with no signal", () => {
    const m = fitCalibration(points(3000, false), 60);
    expect(m.trusted).toBe(false);
    // and flattens its scores to roughly the base rate
    expect(Math.abs(calibrate(m, 0.8) - calibrate(m, 0.2))).toBeLessThan(0.1);
  });

  it("does not trust a small sample, however good it looks", () => {
    const few = Array.from({ length: 20 }, (_, i) => ({
      p: i < 10 ? 0.2 : 0.8,
      win: i >= 10,
      r: i >= 10 ? 2 : -1,
    }));
    const m = fitCalibration(few, 60);
    expect(m.auc).toBe(1);
    expect(m.trusted).toBe(false);
    // smoothing keeps a 10-for-10 bucket from claiming certainty
    expect(calibrate(m, 0.8)).toBeLessThan(0.85);
  });

  it("passes probabilities through when there is no data", () => {
    const m = fitCalibration([], 60);
    expect(calibrate(m, 0.63)).toBe(0.63);
    expect(m.trusted).toBe(false);
  });

  it("computes expected value, preferring realized win and loss sizes", () => {
    expect(expectedR(0.5, 2)).toBeCloseTo(0.5 * 2 - 0.5 * 1.05, 10);
    expect(expectedR(0.3, 2)).toBeLessThan(0);
    // realized wins average 1.4R because of trailing and time stops
    const model = { avgWinR: 1.4, avgLossR: -1.1, n: 100 };
    expect(expectedR(0.5, 2, model)).toBeCloseTo(0.5 * 1.4 - 0.5 * 1.1, 10);
    // too little data: fall back to the nominal target
    expect(expectedR(0.5, 2, { ...model, n: 5 })).toBeCloseTo(0.475, 10);
  });

  it("bins for the reliability chart", () => {
    const bins = reliabilityBins(points(1000, true), 5);
    expect(bins.reduce((a, b) => a + b.n, 0)).toBe(1000);
    expect(bins.every((b) => b.meanP >= b.lo && b.meanP <= b.hi)).toBe(true);
  });
});

describe("Lessons", () => {
  let lessons: Lessons;
  beforeEach(() => {
    lessons = new Lessons(db, clock, { maxActive: 3, minUsesToJudge: 4 });
  });

  it("stores a lesson and rejects junk and near-duplicates", () => {
    const a = lessons.add(
      "Opening range breakouts fail when the range is wider than four ATRs.",
      ["orb-long", "NQ"],
      "reflection"
    );
    expect(a?.tags).toEqual(["orb-long", "nq"]);
    expect(lessons.add("too short", ["general"], "x")).toBeNull();
    expect(lessons.add("x".repeat(500), ["general"], "x")).toBeNull();
    expect(
      lessons.add(
        "Opening range breakouts fail when range is wider than four ATRs!",
        ["orb-long"],
        "reflection"
      )
    ).toBeNull();
    expect(lessons.active()).toHaveLength(1);
  });

  it("scores similarity by shared words", () => {
    expect(similarity("fade extended moves into resistance", "fade extended moves into resistance")).toBe(1);
    expect(similarity("fade extended moves", "trade with the higher timeframe trend")).toBe(0);
  });

  it("retrieves lessons matching the context, plus general ones", () => {
    lessons.add("Avoid breakouts in the first five minutes after a major release.", ["general"], "r");
    lessons.add("Gold reverts faster than index futures after a volatility spike.", ["GC"], "r");
    lessons.add("Trend pullbacks work best when ADX is rising, not just high.", ["trend-pullback-long"], "r");

    const forGold = lessons.relevant(["GC", "range-fade-long"], 5).map((l) => l.text);
    expect(forGold).toHaveLength(2);
    expect(forGold[0]).toContain("Gold");
    expect(forGold.some((t) => t.includes("Trend pullbacks"))).toBe(false);
  });

  it("holds lessons to account and retires the ones that lose", () => {
    const bad = lessons.add("Always buy the first red bar after a gap up open.", ["general"], "r")!;
    const good = lessons.add("Skip entries when relative volume is below average.", ["general"], "r")!;
    for (let i = 0; i < 4; i++) {
      lessons.recordOutcome([bad.id], -1);
      lessons.recordOutcome([good.id], 1.5);
    }
    const active = lessons.active().map((l) => l.id);
    expect(active).toContain(good.id);
    expect(active).not.toContain(bad.id);
    expect(lessons.all().find((l) => l.id === good.id)).toMatchObject({ uses: 4, wins: 4, sumR: 6 });
  });

  it("does not judge a lesson before it has enough uses", () => {
    const l = lessons.add("Reduce size in the hour before the Federal Reserve speaks.", ["general"], "r")!;
    for (let i = 0; i < 3; i++) lessons.recordOutcome([l.id], -1);
    expect(lessons.active().map((x) => x.id)).toContain(l.id);
  });

  it("caps the active set, dropping the weakest and keeping the newest", () => {
    const texts = [
      "First lesson about waiting for confirmation on breakout entries.",
      "Second lesson about respecting prior day levels during lunch hours.",
      "Third lesson about avoiding countertrend fades in strong momentum.",
    ];
    const ids = texts.map((t) => lessons.add(t, ["general"], "r")!.id);
    lessons.recordOutcome([ids[0] as number], -1);
    lessons.recordOutcome([ids[1] as number], 2);
    const newest = lessons.add(
      "Fourth lesson regarding overnight inventory and the regular session open.",
      ["general"],
      "r"
    )!;
    const active = lessons.active().map((l) => l.id);
    expect(active).toHaveLength(3);
    expect(active).toContain(newest.id);
    expect(active).not.toContain(ids[0]);
  });
});

const candidate = (over: Partial<Candidate> = {}): Candidate => ({
  t: NOW,
  symbol: "NQ",
  strategyId: "orb-long",
  strategyName: "ORB long",
  side: "long",
  entry: 20000,
  stop: 19980,
  target: 20040,
  riskTicks: 80,
  targetR: 2,
  regime: "trending_up",
  session: "rth_open",
  features: { adx: 25, rsi: 60, rvol: 1.5, atr: 20 },
  plan: {},
  ...over,
});

describe("similar cases", () => {
  it("measures distance in scaled feature space", () => {
    const a = { adx: 25, rsi: 60 };
    expect(featureDistance(a, a)).toBe(0);
    expect(featureDistance(a, { adx: 40, rsi: 60 })).toBeCloseTo(Math.sqrt(0.5), 10);
    expect(featureDistance(a, { zscore: 1 })).toBe(Infinity);
  });

  it("finds the nearest resolved cases and summarizes them", () => {
    const mk = (adx: number, r: number, daysAgo: number) => {
      const t = NOW - daysAgo * 86_400_000;
      const id = journal.insertCandidate(
        candidate({ t, features: { adx, rsi: 60, rvol: 1.5 } }),
        { stage: "scout", action: "shadow" }
      );
      journal.updateCandidate(id, {
        outcome: r > 0 ? "win" : "loss",
        outcomeR: r,
        outcomeT: t + 3_600_000,
      });
    };
    mk(26, 2, 1);
    mk(24, -1, 2);
    mk(27, 2, 3);
    mk(60, -1, 4); // far away in feature space

    const history = journal.labeledCandidates({ strategyId: "orb-long", limit: 100 });
    const s = findSimilar({ adx: 25, rsi: 60, rvol: 1.5 }, history, NOW, 3);
    expect(s.n).toBe(3);
    expect(s.wins).toBe(2);
    expect(s.avgR).toBe(1);
    expect(s.cases[0]!.distance).toBeLessThanOrEqual(s.cases[1]!.distance);
    expect(s.cases.every((c) => c.distance < 1)).toBe(true);
  });

  it("never uses a case that resolved after the decision time", () => {
    const id = journal.insertCandidate(candidate({ t: NOW - 1000 }), {
      stage: "scout",
      action: "shadow",
    });
    journal.updateCandidate(id, { outcome: "win", outcomeR: 2, outcomeT: NOW + 60_000 });
    const history = journal.labeledCandidates({ strategyId: "orb-long", limit: 10 });
    expect(history).toHaveLength(1);
    expect(findSimilar(candidate().features, history, NOW).n).toBe(0);
    expect(findSimilar(candidate().features, history, NOW + 120_000).n).toBe(1);
  });
});

describe("ShadowTracker", () => {
  const instruments = new Map<string, InstrumentSpec>([["NQ", getInstrument("NQ")]]);
  const session = { hardCloseMin: 15 * 60 + 10, holidays: new Set<string>() };
  let shadow: ShadowTracker;

  const bar = (i: number, o: number, h: number, l: number, c: number): Bar => ({
    t: NOW + i * BAR_MS,
    o,
    h,
    l,
    c,
    v: 100,
  });

  const add = (over: Partial<Candidate> = {}, action: "shadow" | "traded" = "shadow") => {
    const id = journal.insertCandidate(candidate(over), { stage: "scout", action });
    shadow.track(journal.getCandidate(id)!);
    return id;
  };

  beforeEach(() => {
    shadow = new ShadowTracker(journal, instruments, session);
  });

  it("follows a skipped opportunity to a win and records it", () => {
    const id = add();
    expect(shadow.onBar("NQ", bar(0, 20000, 20020, 19990, 20015), BAR_MS, 20)).toEqual([]);
    const results = shadow.onBar("NQ", bar(1, 20015, 20045, 20010, 20040), BAR_MS, 20);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ candidateId: id, outcome: "win", wasTraded: false });

    const row = journal.getCandidate(id)!;
    expect(row.outcome).toBe("win");
    // entry 20000.25 after slippage, target 20040: 159 ticks on 81 ticks of risk, less fees
    expect(row.outcomeR).toBeCloseTo((159 * 0.5 - 1.22) / (81 * 0.5), 3);
    expect(row.barsHeld).toBe(1);
    expect(shadow.size).toBe(0);
  });

  it("records a loss worse than -1R once slippage and fees are counted", () => {
    const id = add();
    const [r] = shadow.onBar("NQ", bar(0, 20000, 20005, 19970, 19975), BAR_MS, 20);
    expect(r?.outcome).toBe("loss");
    expect(journal.getCandidate(id)!.outcomeR).toBeLessThan(-1);
  });

  it("closes what is still open before the hard close as a timeout", () => {
    add();
    // 14:55 CT bar closes at 15:00 CT, 10 minutes before the hard close
    const t = Date.parse("2026-09-29T19:55:00Z");
    const [r] = shadow.onBar("NQ", { t, o: 20000, h: 20010, l: 19995, c: 20008, v: 1 }, BAR_MS, 20);
    expect(r).toMatchObject({ outcome: "timeout", reason: "flatten" });
  });

  it("only advances candidates for the bar's own instrument", () => {
    add();
    expect(shadow.onBar("ES", bar(0, 5000, 5100, 4900, 5000), BAR_MS, 5)).toEqual([]);
    expect(shadow.size).toBe(1);
  });

  it("ignores bars from before the signal", () => {
    add({ t: NOW + 2 * BAR_MS });
    expect(shadow.onBar("NQ", bar(0, 20000, 20100, 19900, 20000), BAR_MS, 20)).toEqual([]);
    expect(shadow.size).toBe(1);
  });

  it("remembers that a candidate was really traded", () => {
    const id = add();
    shadow.markTraded(id);
    const [r] = shadow.onBar("NQ", bar(0, 20000, 20045, 19995, 20040), BAR_MS, 20);
    expect(r?.wasTraded).toBe(true);
  });

  it("counts a trailed stop that locked in profit as a win", () => {
    add({ plan: { trailAtrMult: 1, trailAfterR: 1 } });
    // runs +30 points (1.5R), trail to 20030 - 20 = 20010
    shadow.onBar("NQ", bar(0, 20000, 20030, 19995, 20030), BAR_MS, 20);
    const [r] = shadow.onBar("NQ", bar(1, 20030, 20032, 20005, 20008), BAR_MS, 20);
    expect(r).toMatchObject({ reason: "stop", outcome: "win" });
    expect(r!.r).toBeGreaterThan(0);
  });

  it("restores unresolved candidates after a restart and expires stale ones", () => {
    const fresh = journal.insertCandidate(candidate({ t: NOW - 3_600_000 }), {
      stage: "scout",
      action: "shadow",
    });
    const stale = journal.insertCandidate(candidate({ t: NOW - 3 * 86_400_000 }), {
      stage: "scout",
      action: "shadow",
    });
    const restarted = new ShadowTracker(journal, instruments, session);
    restarted.restore(NOW);
    expect(restarted.size).toBe(1);
    expect(journal.getCandidate(stale)!.outcome).toBe("expired");
    expect(journal.getCandidate(fresh)!.outcome).toBeNull();
  });
});

describe("Journal", () => {
  it("stores and reads back bars in order, replacing on conflict", () => {
    const bars: Bar[] = [2, 0, 1].map((i) => ({ t: NOW + i * BAR_MS, o: 1, h: 2, l: 0, c: 1, v: i }));
    journal.upsertBars("NQ", "5m", bars);
    journal.upsertBars("NQ", "5m", [{ t: NOW, o: 9, h: 9, l: 9, c: 9, v: 9 }]);
    const out = journal.getBars("NQ", "5m");
    expect(out.map((b) => b.t)).toEqual([NOW, NOW + BAR_MS, NOW + 2 * BAR_MS]);
    expect(out[0]?.c).toBe(9);
    expect(journal.lastBarTime("NQ", "5m")).toBe(NOW + 2 * BAR_MS);
    expect(journal.lastBarTime("ES", "5m")).toBeNull();
    expect(journal.lastBars("NQ", "5m", 2).map((b) => b.t)).toEqual([NOW + BAR_MS, NOW + 2 * BAR_MS]);
  });

  it("round-trips a trade through open and closed", () => {
    const id = journal.insertTrade({
      candidateId: null,
      mode: "paper",
      symbol: "NQ",
      contractId: "CON.F.US.MNQ.Z26",
      strategyId: "orb-long",
      strategyName: "ORB long",
      side: "long",
      qty: 2,
      entryT: NOW,
      entryPrice: 20000,
      initialStop: 19980,
      targetPrice: 20040,
      thesis: "Breakout with volume",
      plan: { breakevenAtR: 1 },
      regime: "trending_up",
      session: "rth_open",
      lessonsUsed: [3, 4],
      brokerRefs: { entryOrderId: 1 },
    });
    expect(journal.openTrades()).toHaveLength(1);
    journal.updateTrade(id, {
      status: "closed",
      exitT: NOW + 600_000,
      exitPrice: 20040,
      exitReason: "target",
      pnl: 37.56,
      fees: 2.44,
      rMultiple: 1.88,
    });
    expect(journal.openTrades()).toHaveLength(0);
    const t = journal.getTrade(id)!;
    expect(t).toMatchObject({
      status: "closed",
      exitReason: "target",
      pnl: 37.56,
      plan: { breakevenAtR: 1 },
      lessonsUsed: [3, 4],
      tradingDay: "2026-09-29",
    });
    expect(journal.closedTrades({ mode: "paper" })).toHaveLength(1);
    expect(journal.closedTrades({ mode: "live" })).toHaveLength(0);
  });

  it("ignores patch keys that are not real columns", () => {
    const id = journal.insertCandidate(candidate(), { stage: "scout", action: "shadow" });
    const hostile = {
      reason: "ok",
      "symbol; DROP TABLE candidates": "x",
    } as unknown as Parameters<Journal["updateCandidate"]>[1];
    journal.updateCandidate(id, hostile);
    expect(journal.getCandidate(id)!.reason).toBe("ok");
    expect(journal.recentCandidates(5)).toHaveLength(1);
  });

  it("keeps an AI cost ledger", () => {
    const ledger = journal.ledger();
    const call = { kind: "jev" as const, model: "typesafe/jev-1.13", purpose: "gate", inputTokens: 500, outputTokens: 0, latencyMs: 120 };
    ledger.record({ ...call, t: NOW - 1000, costUsd: 0.00002, ok: true });
    ledger.record({ ...call, t: NOW, costUsd: 0.00003, ok: true });
    ledger.record({ ...call, t: NOW, costUsd: 0, ok: false, error: "timeout" });
    expect(ledger.spentSince(NOW)).toBeCloseTo(0.00003, 10);
    expect(ledger.spentSince(0)).toBeCloseTo(0.00005, 10);
    const [row] = journal.aiBreakdown(0);
    expect(row).toMatchObject({ calls: 3, failures: 1, inputTokens: 1500, avgLatencyMs: 120 });
  });

  it("thins a long equity series but keeps the last point", () => {
    for (let i = 0; i < 100; i++) {
      journal.insertEquity({ t: NOW + i, balance: i, equity: i, unrealized: 0, dayPnl: 0, lossFloor: 0 });
    }
    const s = journal.equitySeries(0, 10);
    expect(s.length).toBeLessThanOrEqual(11);
    expect(s.at(-1)?.balance).toBe(99);
  });

  it("deduplicates news by id", () => {
    const n = { id: "a", t: NOW, source: "x", title: "Fed holds rates" };
    expect(journal.insertNews(n)).toBe(true);
    expect(journal.insertNews(n)).toBe(false);
    expect(journal.unclassifiedNews(0, 10)).toHaveLength(1);
    journal.classifyNews("a", { relevance: 0.9, impact: 2.5, direction: "bearish", assets: ["equity_index"] });
    expect(journal.unclassifiedNews(0, 10)).toHaveLength(0);
    expect(journal.recentNews(0, 10, 0.5)[0]).toMatchObject({ direction: "bearish", assets: ["equity_index"] });
  });
});
