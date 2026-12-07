import { describe, expect, it } from "bun:test";
import { getInstrument } from "../core/instruments";
import { seededRng } from "../core/random";
import type { FeatureSnapshot, Features } from "../core/types";
import {
  featuresUsed,
  readsOrderFlow,
  buildCandidate,
  describeSpec,
  specKey,
  evaluateCondition,
  inWindows,
  listComparisons,
  validateSpec,
  type StrategySpec,
} from "./dsl";
import { seedStrategies } from "./library";
import { mirrorSpec } from "./mirror";
import {
  fadeSpec, mutateSpec } from "./mutate";

const MNQ = getInstrument("NQ");

// 09:30 CT on Tuesday 2026-09-29
const T = Date.parse("2026-09-29T14:30:00Z");

function snapshot(f: Features, prev: Features | null = null): FeatureSnapshot {
  return {
    symbol: "NQ",
    tf: "5m",
    t: T,
    closeT: T + 300_000,
    f: { minute_of_day: 570, atr: 20, close: 20000, ...f },
    prev,
  };
}

const spec = (over: Partial<StrategySpec> = {}): StrategySpec => ({
  id: "t-long",
  name: "Test long",
  description: "",
  side: "long",
  entry: { left: "rsi", op: ">", right: 50 },
  stop: { type: "atr", mult: 1.5 },
  target: { type: "r", mult: 2 },
  windows: [{ start: "08:30", end: "15:00" }],
  cooldownBars: 6,
  management: {},
  ...over,
});

describe("evaluateCondition", () => {
  const f = { close: 105, ema20: 100, rsi: 60, atr: 2 };

  it("compares a feature to a constant and to another feature", () => {
    expect(evaluateCondition({ left: "rsi", op: ">", right: 50 }, f, null)).toBe(true);
    expect(evaluateCondition({ left: "rsi", op: "<=", right: 50 }, f, null)).toBe(false);
    expect(evaluateCondition({ left: "close", op: ">", right: "ema20" }, f, null)).toBe(true);
  });

  it("applies an ATR offset to the right-hand side", () => {
    // ema20 + 3*ATR = 106 > close 105
    expect(
      evaluateCondition({ left: "close", op: ">", right: "ema20", offsetAtr: 3 }, f, null)
    ).toBe(false);
    expect(
      evaluateCondition({ left: "close", op: ">", right: "ema20", offsetAtr: 2 }, f, null)
    ).toBe(true);
  });

  it("combines with all / any / not", () => {
    const yes = { left: "rsi", op: ">" as const, right: 50 };
    const no = { left: "rsi", op: ">" as const, right: 90 };
    expect(evaluateCondition({ all: [yes, no] }, f, null)).toBe(false);
    expect(evaluateCondition({ any: [yes, no] }, f, null)).toBe(true);
    expect(evaluateCondition({ not: no }, f, null)).toBe(true);
  });

  it("detects a cross only on the bar where it happens", () => {
    const cross = { left: "close", op: "crosses_above" as const, right: "ema20" };
    expect(evaluateCondition(cross, f, { close: 99, ema20: 100, atr: 2 })).toBe(true);
    // already above on the previous bar: a state, not an event
    expect(evaluateCondition(cross, f, { close: 101, ema20: 100, atr: 2 })).toBe(false);
    // no previous bar: cannot know
    expect(evaluateCondition(cross, f, null)).toBe(false);
  });

  it("is false, never an error, when a feature is missing or not finite", () => {
    expect(evaluateCondition({ left: "nope", op: ">", right: 1 }, f, null)).toBe(false);
    expect(
      evaluateCondition({ left: "rsi", op: ">", right: 1 }, { rsi: NaN }, null)
    ).toBe(false);
  });
});

describe("inWindows", () => {
  it("handles ordinary and midnight-wrapping windows", () => {
    expect(inWindows(600, [{ start: "09:00", end: "11:00" }])).toBe(true);
    expect(inWindows(660, [{ start: "09:00", end: "11:00" }])).toBe(false);
    const overnight = [{ start: "18:00", end: "02:00" }];
    expect(inWindows(23 * 60, overnight)).toBe(true);
    expect(inWindows(60, overnight)).toBe(true);
    expect(inWindows(12 * 60, overnight)).toBe(false);
  });

  it("treats no windows as always open", () => {
    expect(inWindows(0, [])).toBe(true);
  });
});

describe("buildCandidate", () => {
  it("builds a long with stop below and target above, on the tick grid", () => {
    const { candidate } = buildCandidate(spec(), snapshot({ rsi: 60 }), MNQ);
    expect(candidate).not.toBeNull();
    // 1.5 * ATR(20) = 30 points = 120 ticks
    expect(candidate!.entry).toBe(20000);
    expect(candidate!.stop).toBe(19970);
    expect(candidate!.riskTicks).toBe(120);
    expect(candidate!.target).toBe(20060);
    expect(candidate!.targetR).toBe(2);
    expect(candidate!.session).toBe("rth_open");
  });

  it("builds a short with stop above and target below", () => {
    const short = spec({ side: "short", entry: { left: "rsi", op: "<", right: 50 } });
    const { candidate } = buildCandidate(short, snapshot({ rsi: 40 }), MNQ);
    expect(candidate!.stop).toBe(20030);
    expect(candidate!.target).toBe(19940);
  });

  it("returns nothing when the entry condition is false or outside the window", () => {
    expect(buildCandidate(spec(), snapshot({ rsi: 40 }), MNQ).candidate).toBeNull();
    expect(
      buildCandidate(spec(), snapshot({ rsi: 60, minute_of_day: 300 }), MNQ).candidate
    ).toBeNull();
  });

  it("respects the instrument filter", () => {
    const only = spec({ symbols: ["ES"] });
    expect(buildCandidate(only, snapshot({ rsi: 60 }), MNQ).candidate).toBeNull();
  });

  it("widens a too-tight stop to the floor instead of trading a scalp", () => {
    const tight = spec({ stop: { type: "atr", mult: 0.5 } });
    // 0.5 * ATR(4) = 2 points = 8 ticks, below MNQ's 40-tick floor
    const { candidate } = buildCandidate(tight, snapshot({ rsi: 60, atr: 4 }), MNQ);
    expect(candidate!.riskTicks).toBe(MNQ.minStopTicks);
    expect(candidate!.stop).toBe(19990);
  });

  it("skips the trade when even the floor is too wide for current volatility", () => {
    const tight = spec({ stop: { type: "atr", mult: 0.5 } });
    // the 10-point floor is 5 ATR when ATR is 2, beyond the 3 ATR ceiling
    const res = buildCandidate(tight, snapshot({ rsi: 60, atr: 2 }), MNQ);
    expect(res.candidate).toBeNull();
    expect(res.rejected).toContain("exceeds max");
  });

  it("rejects a stop wider than the ATR ceiling, with a reason", () => {
    const wide = spec({ stop: { type: "level", feature: "day_low" } });
    const res = buildCandidate(wide, snapshot({ rsi: 60, day_low: 19800 }), MNQ);
    expect(res.candidate).toBeNull();
    expect(res.rejected).toContain("exceeds max");
  });

  it("rejects a level stop on the wrong side of entry", () => {
    const bad = spec({ stop: { type: "level", feature: "day_high" } });
    const res = buildCandidate(bad, snapshot({ rsi: 60, day_high: 20050 }), MNQ);
    expect(res.candidate).toBeNull();
    expect(res.rejected).toContain("wrong side");
  });

  it("rejects a level target that offers too little reward", () => {
    const near = spec({ target: { type: "level", feature: "vwap" } });
    const res = buildCandidate(near, snapshot({ rsi: 60, vwap: 20010 }), MNQ);
    expect(res.candidate).toBeNull();
    expect(res.rejected).toContain("Reward/risk");
  });
});

describe("validateSpec", () => {
  const valid = {
    name: "LLM idea",
    side: "long",
    entry: { all: [{ left: "close", op: ">", right: "vwap" }] },
    stop: { type: "atr", mult: 1.5 },
    target: { type: "r", mult: 2 },
    windows: [{ start: "09:00", end: "11:00" }],
  };

  it("accepts a well-formed spec and fills defaults", () => {
    const r = validateSpec(valid);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.id).toBe("llm-idea");
      expect(r.value.cooldownBars).toBe(6);
    }
  });

  it("rejects unknown features, operators and out-of-range numbers", () => {
    const cases: [unknown, string][] = [
      [{ ...valid, entry: { left: "secret_sauce", op: ">", right: 1 } }, "Unknown feature"],
      [{ ...valid, entry: { left: "close", op: "~=", right: 1 } }, "Unknown operator"],
      [{ ...valid, stop: { type: "atr", mult: 0.1 } }, "stop.mult"],
      [{ ...valid, target: { type: "r", mult: 50 } }, "target.mult"],
      [{ ...valid, side: "both" }, "side"],
      [{ ...valid, windows: [{ start: "9am", end: "11:00" }] }, "windows"],
      [{ ...valid, entry: { all: [] } }, "non-empty"],
      ["not an object", "object"],
    ];
    for (const [input, expected] of cases) {
      const r = validateSpec(input);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain(expected);
    }
  });

  it("rejects conditions that are too deep or too large", () => {
    let deep: unknown = { left: "close", op: ">", right: 1 };
    for (let i = 0; i < 8; i++) deep = { not: deep };
    expect(validateSpec({ ...valid, entry: deep }).ok).toBe(false);

    const many = { all: Array(20).fill({ left: "close", op: ">", right: 1 }) };
    expect(validateSpec({ ...valid, entry: many }).ok).toBe(false);
  });
});

describe("seed strategies", () => {
  const seeds = seedStrategies();

  it("all validate and have unique ids", () => {
    for (const s of seeds) {
      const r = validateSpec(s);
      if (!r.ok) throw new Error(`${s.id}: ${r.error}`);
    }
    expect(new Set(seeds.map((s) => s.id)).size).toBe(seeds.length);
  });

  it("come in long/short pairs", () => {
    expect(seeds.filter((s) => s.side === "long").length).toBe(
      seeds.filter((s) => s.side === "short").length
    );
  });
});

describe("mirrorSpec", () => {
  it("is its own inverse for every seed", () => {
    for (const s of seedStrategies().filter((x) => x.side === "long")) {
      expect(mirrorSpec(mirrorSpec(s))).toEqual(s);
    }
  });

  it("flips price comparisons, signed features and oscillators", () => {
    const long = spec({
      entry: {
        all: [
          { left: "close", op: "crosses_above", right: "or_high" },
          { left: "low", op: "<=", right: "ema20" },
          { left: "rsi", op: "<=", right: 30 },
          { left: "zscore", op: "<=", right: -2 },
          { left: "adx", op: ">=", right: 20 },
        ],
      },
      stop: { type: "level", feature: "or_low" },
      target: { type: "level", feature: "prior_high" },
    });
    const short = mirrorSpec(long);
    expect(short.side).toBe("short");
    expect(short.id).toBe("t-short");
    expect(listComparisons(short.entry)).toEqual([
      { left: "close", op: "crosses_below", right: "or_low" },
      { left: "high", op: ">=", right: "ema20" },
      { left: "rsi", op: ">=", right: 70 },
      { left: "zscore", op: ">=", right: 2 },
      { left: "adx", op: ">=", right: 20 }, // direction-neutral
    ]);
    expect(short.stop).toEqual({ type: "level", feature: "or_high" });
    expect(short.target).toEqual({ type: "level", feature: "prior_low" });
  });

  it("a mirrored strategy fires on mirrored market conditions", () => {
    const long = spec({ entry: { left: "close", op: ">", right: "vwap" } });
    const short = mirrorSpec(long);
    expect(buildCandidate(long, snapshot({ vwap: 19990 }), MNQ).candidate).not.toBeNull();
    expect(buildCandidate(short, snapshot({ vwap: 19990 }), MNQ).candidate).toBeNull();
    expect(buildCandidate(short, snapshot({ vwap: 20010 }), MNQ).candidate).not.toBeNull();
  });
});

describe("mutateSpec", () => {
  const parent = seedStrategies()[0] as StrategySpec;

  it("produces valid, changed variants without touching the parent", () => {
    const before = structuredClone(parent);
    const rng = seededRng(42);
    let produced = 0;
    for (let i = 0; i < 50; i++) {
      const m = mutateSpec(parent, rng, `t${i}`);
      if (!m) continue;
      produced++;
      expect(validateSpec(m.spec).ok).toBe(true);
      expect(m.changes.length).toBeGreaterThan(0);
      expect(m.spec.id).not.toBe(parent.id);
      expect(m.spec.side).toBe(parent.side);
    }
    expect(produced).toBeGreaterThan(40);
    expect(parent).toEqual(before);
  });

  it("is reproducible from a seed", () => {
    const a = mutateSpec(parent, seededRng(7), "x");
    const b = mutateSpec(parent, seededRng(7), "x");
    expect(a).toEqual(b);
  });

  it("never removes the cross that makes an entry an event", () => {
    const rng = seededRng(3);
    for (let i = 0; i < 200; i++) {
      const m = mutateSpec(parent, rng, `k${i}`);
      if (!m) continue;
      const hasCross = listComparisons(m.spec.entry).some((c) =>
        c.op.startsWith("crosses")
      );
      expect(hasCross).toBe(true);
    }
  });

  it("does not replace version suffixes cumulatively", () => {
    const first = mutateSpec(parent, seededRng(1), "a1")!;
    const second = mutateSpec(first.spec, seededRng(2), "b2")!;
    expect(second.spec.id).toBe(`${parent.id}-vb2`);
  });
});

describe("describeSpec", () => {
  it("reads a strategy back in words, with what each name means", () => {
    const d = describeSpec(
      spec({
        entry: {
          all: [
            { left: "close", op: "crosses_above", right: "vwap" },
            { any: [{ left: "rvol", op: ">=", right: 1.2 }, { left: "adx", op: ">", right: 25 }] },
            { left: "low", op: "<=", right: "prior_low", offsetAtr: 0.5 },
          ],
        },
        stop: { type: "level", feature: "prior_low", bufferAtr: 0.25 },
        target: { type: "r", mult: 2 },
        windows: [{ start: "09:30", end: "13:00" }],
        symbols: ["GC"],
        management: { breakevenAtR: 1, timeStopBars: 36 },
      })
    );
    expect(d.entry).toEqual([
      "close crosses above vwap",
      "rvol ≥ 1.2 or adx > 25",
      "low ≤ prior_low + 0.5 ATR",
    ]);
    expect(d.stop).toBe("beyond prior_low by 0.25 ATR");
    expect(d.target).toBe("2 times the risk");
    expect(d.hours).toBe("09:30–13:00 CT");
    expect(d.markets).toBe("GC");
    expect(d.management).toEqual(["stop to breakeven at 1R", "out after 36 bars (180 min)", "waits 6 bars before signaling again"]);
    expect(d.features.map((f) => f.name).sort()).toEqual(["adx", "close", "low", "prior_low", "rvol", "vwap"]);
    expect(d.features.every((f) => f.doc.length > 0)).toBe(true);
  });

  it("describes every seed without gaps", () => {
    for (const s of seedStrategies()) {
      const d = describeSpec(s);
      expect(d.entry.length).toBeGreaterThan(0);
      expect(d.entry.join(" ")).not.toContain("undefined");
    }
  });
});

describe("specKey", () => {
  const base = spec({
    entry: { all: [{ left: "close", op: "crosses_above", right: "vwap" }, { left: "rvol", op: ">=", right: 1.2 }] },
  });

  it("is the same for the same rules, whatever they are called or however ordered", () => {
    const renamed = { ...base, id: "other", name: "Another name", description: "Different words" };
    const reordered = { ...base, entry: { all: [{ left: "rvol", op: ">=", right: 1.2 }, { left: "close", op: "crosses_above", right: "vwap" }] } } as StrategySpec;
    expect(specKey(renamed)).toBe(specKey(base));
    expect(specKey(reordered)).toBe(specKey(base));
  });

  it("differs when anything traded on differs", () => {
    expect(specKey({ ...base, stop: { type: "atr", mult: 1.6 } })).not.toBe(specKey(base));
    expect(specKey({ ...base, side: "short" })).not.toBe(specKey(base));
    expect(specKey({ ...base, symbols: ["GC"] })).not.toBe(specKey(base));
    expect(specKey({ ...base, management: { timeStopBars: 20 } })).not.toBe(specKey(base));
  });

  it("tells the LLM what to write instead of ==", () => {
    const r = validateSpec({ ...base, entry: { left: "is_rth", op: "==", right: 1 } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('use ">=" 1');
  });
});

describe("mirrored names", () => {
  it("gives every seed and its mirror different names, saying who is doing the work", () => {
    const seeds = seedStrategies();
    const names = seeds.map((s) => s.name);
    expect(new Set(names).size).toBe(names.length);
    const short = (id: string) => seeds.find((s) => s.id === id)!;
    expect(short("flow-orb-short").name).toBe("Opening range breakout with sellers behind it");
    expect(short("flow-absorption-val-short").name).toBe("Sellers absorbing above value");
    expect(short("flow-absorption-val-short").description).toContain("sold at the bid: the buying above value was absorbed");
    // "Long" describing a wick is not the side.
    expect(short("failed-auction-low-short").description).toContain("with a long upper wick: sellers refused the upper prices");
  });
});

describe("fadeSpec", () => {
  const breakout = seedStrategies().find((x) => x.id === "donchian-breakout-long")!;

  it("keeps the trigger and trades the other side, as its own lineage", () => {
    const fade = fadeSpec(breakout)!;
    expect(fade).not.toBeNull();
    expect(fade.side).toBe("short");
    expect(fade.entry).toEqual(breakout.entry);
    expect(fade.id).toBe("donchian-breakout-long-fade");
    expect(fade.name).toBe("20-bar breakout long, faded");
    expect(fade.description).toContain("traded against");
    expect(fadeSpec(fade)).toBeNull();
    // A variation of the original fades to the same lineage as the original's fade.
    expect(fadeSpec({ ...breakout, id: "donchian-breakout-long-v3k" })?.id).toBe("donchian-breakout-long-fade");
  });

  it("turns a stop or target set at a level into one in ATRs, which has a mirror", () => {
    const withLevels = { ...breakout, stop: { type: "level" as const, feature: "prior_low", bufferAtr: 0.2 }, target: { type: "level" as const, feature: "prior_high" } };
    const fade = fadeSpec(withLevels)!;
    expect(fade.stop).toEqual({ type: "atr", mult: 1.5 });
    expect(fade.target).toEqual({ type: "r", mult: 2 });
  });
});

describe("what a strategy reads", () => {
  it("lists every feature, and knows which strategies read order flow", () => {
    const flow = seedStrategies().find((x) => x.id === "flow-orb-long")!;
    const breakout = seedStrategies().find((x) => x.id === "donchian-breakout-long")!;
    expect([...featuresUsed(breakout)]).toEqual(expect.arrayContaining(["close", "donchian_high", "rvol", "adx"]));
    expect(readsOrderFlow(breakout)).toBe(false);
    expect(readsOrderFlow(flow)).toBe(true);
    expect([...featuresUsed(flow)]).toEqual(expect.arrayContaining(["delta_ratio_3", "cvd_rth"]));
  });
});
