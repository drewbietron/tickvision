/**
 * Strategy DSL.
 *
 * A strategy is a JSON document: entry conditions over named features, a stop
 * rule, a target rule and a management plan. Because strategies are data, the
 * research lab can mutate them and an LLM can propose new ones without any
 * generated code ever being executed; every spec goes through `validateSpec`.
 */

import { createHash } from "node:crypto";
import { roundToTick } from "../core/instruments";
import { parseHm, sessionBucket } from "../core/time";
import {
  err,
  ok,
  type Candidate,
  type FeatureSnapshot,
  type Features,
  type InstrumentSpec,
  type ManagementPlan,
  type Result,
  type Side,
} from "../core/types";
import { FEATURE_DOCS, FLOW_FEATURES } from "../features/featureEngine";
import { classifyRegime } from "../features/regime";

export type CompareOp =
  | ">"
  | ">="
  | "<"
  | "<="
  | "crosses_above"
  | "crosses_below";

export const COMPARE_OPS: CompareOp[] = [
  ">",
  ">=",
  "<",
  "<=",
  "crosses_above",
  "crosses_below",
];

export interface Comparison {
  left: string;
  op: CompareOp;
  /** A feature name or a constant */
  right: string | number;
  /** Shifts the right-hand side by this many ATRs */
  offsetAtr?: number;
}

export type Condition =
  | Comparison
  | { all: Condition[] }
  | { any: Condition[] }
  | { not: Condition };

export type StopRule =
  | { type: "atr"; mult: number }
  | { type: "level"; feature: string; bufferAtr?: number };

export type TargetRule =
  | { type: "r"; mult: number }
  | { type: "atr"; mult: number }
  | { type: "level"; feature: string };

export interface TimeWindow {
  /** "HH:MM" Central Time; a window may wrap past midnight */
  start: string;
  end: string;
}

export interface StrategySpec {
  id: string;
  name: string;
  description: string;
  side: Side;
  entry: Condition;
  stop: StopRule;
  target: TargetRule;
  windows: TimeWindow[];
  /** Restrict to these root symbols; omit to allow any instrument */
  symbols?: string[];
  /** Bars to wait after a signal before this strategy may signal again */
  cooldownBars: number;
  management: ManagementPlan;
  /** Reject setups whose stop is wider than this many ATRs */
  maxStopAtr?: number;
  /** Reject setups whose reward-to-risk is below this */
  minTargetR?: number;
}

const isComparison = (c: Condition): c is Comparison =>
  typeof (c as Comparison).left === "string";

function operand(
  x: string | number,
  f: Features
): number | undefined {
  return typeof x === "number" ? x : f[x];
}

export function evaluateCondition(
  cond: Condition,
  f: Features,
  prev: Features | null
): boolean {
  if ("all" in cond) return cond.all.every((c) => evaluateCondition(c, f, prev));
  if ("any" in cond) return cond.any.some((c) => evaluateCondition(c, f, prev));
  if ("not" in cond) return !evaluateCondition(cond.not, f, prev);

  const shift = (cond.offsetAtr ?? 0) * (f.atr ?? 0);
  const left = f[cond.left];
  const rightRaw = operand(cond.right, f);
  if (left === undefined || rightRaw === undefined) return false;
  if (!Number.isFinite(left) || !Number.isFinite(rightRaw)) return false;
  const right = rightRaw + shift;

  switch (cond.op) {
    case ">":
      return left > right;
    case ">=":
      return left >= right;
    case "<":
      return left < right;
    case "<=":
      return left <= right;
    case "crosses_above":
    case "crosses_below": {
      if (!prev) return false;
      const pl = prev[cond.left];
      const prRaw = operand(cond.right, prev);
      if (pl === undefined || prRaw === undefined) return false;
      const pr = prRaw + (cond.offsetAtr ?? 0) * (prev.atr ?? 0);
      return cond.op === "crosses_above"
        ? pl <= pr && left > right
        : pl >= pr && left < right;
    }
  }
}

export function inWindows(minuteOfDay: number, windows: TimeWindow[]): boolean {
  if (windows.length === 0) return true;
  return windows.some((w) => {
    const s = parseHm(w.start);
    const e = parseHm(w.end);
    return s <= e
      ? minuteOfDay >= s && minuteOfDay < e
      : minuteOfDay >= s || minuteOfDay < e;
  });
}

export interface BuildResult {
  candidate: Candidate | null;
  /** Why a signal that fired did not become a candidate */
  rejected?: string;
}

/**
 * Evaluate a strategy at a bar close. Returns a candidate when the entry
 * condition fires and the resulting stop and target are coherent.
 */
export function buildCandidate(
  spec: StrategySpec,
  snap: FeatureSnapshot,
  instrument: InstrumentSpec
): BuildResult {
  const f = snap.f;
  if (spec.symbols && !spec.symbols.includes(instrument.symbol)) {
    return { candidate: null };
  }
  if (!inWindows(f.minute_of_day ?? 0, spec.windows)) return { candidate: null };
  if (!evaluateCondition(spec.entry, f, snap.prev)) return { candidate: null };

  const atr = f.atr ?? 0;
  if (!(atr > 0)) return { candidate: null, rejected: "ATR unavailable" };

  const dir = spec.side === "long" ? 1 : -1;
  const entry = roundToTick(f.close ?? 0, instrument.tickSize);

  let stopDistance: number;
  if (spec.stop.type === "atr") {
    stopDistance = spec.stop.mult * atr;
  } else {
    const level = f[spec.stop.feature];
    if (level === undefined || !Number.isFinite(level)) {
      return { candidate: null, rejected: `Stop level ${spec.stop.feature} unavailable` };
    }
    stopDistance = (entry - level) * dir + (spec.stop.bufferAtr ?? 0) * atr;
    if (stopDistance <= 0) {
      return { candidate: null, rejected: "Stop level is on the wrong side of entry" };
    }
  }

  // Floors keep stops out of noise and away from exploit-style tight brackets.
  const minDistance = Math.max(
    instrument.minStopTicks * instrument.tickSize,
    0.5 * atr
  );
  stopDistance = Math.max(stopDistance, minDistance);

  const maxStopAtr = spec.maxStopAtr ?? 3;
  if (stopDistance > maxStopAtr * atr) {
    return {
      candidate: null,
      rejected: `Stop ${(stopDistance / atr).toFixed(1)} ATR exceeds max ${maxStopAtr}`,
    };
  }

  const stop = roundToTick(entry - dir * stopDistance, instrument.tickSize);
  const riskTicks = Math.round(Math.abs(entry - stop) / instrument.tickSize);
  if (riskTicks <= 0) return { candidate: null, rejected: "Zero risk distance" };
  const risk = riskTicks * instrument.tickSize;

  let target: number;
  if (spec.target.type === "r") {
    target = entry + dir * spec.target.mult * risk;
  } else if (spec.target.type === "atr") {
    target = entry + dir * spec.target.mult * atr;
  } else {
    const level = f[spec.target.feature];
    if (level === undefined || !Number.isFinite(level)) {
      return { candidate: null, rejected: `Target level ${spec.target.feature} unavailable` };
    }
    target = level;
  }
  target = roundToTick(target, instrument.tickSize);

  const reward = (target - entry) * dir;
  const targetR = reward / risk;
  const minTargetR = spec.minTargetR ?? 1;
  if (!(targetR >= minTargetR)) {
    return {
      candidate: null,
      rejected: `Reward/risk ${targetR.toFixed(2)} below minimum ${minTargetR}`,
    };
  }

  return {
    candidate: {
      t: snap.closeT,
      symbol: instrument.symbol,
      strategyId: spec.id,
      strategyName: spec.name,
      side: spec.side,
      entry,
      stop,
      target,
      riskTicks,
      targetR: Number(targetR.toFixed(3)),
      regime: classifyRegime(f),
      session: sessionBucket(snap.t),
      features: f,
      plan: spec.management,
    },
  };
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const MAX_DEPTH = 4;
const MAX_COMPARISONS = 12;

function validateCondition(
  c: unknown,
  depth: number,
  counter: { n: number }
): string | null {
  if (depth > MAX_DEPTH) return "Condition nesting too deep";
  if (typeof c !== "object" || c === null) return "Condition must be an object";
  const o = c as Record<string, unknown>;

  for (const key of ["all", "any"] as const) {
    if (key in o) {
      const list = o[key];
      if (!Array.isArray(list) || list.length === 0) {
        return `"${key}" must be a non-empty array`;
      }
      for (const child of list) {
        const e = validateCondition(child, depth + 1, counter);
        if (e) return e;
      }
      return null;
    }
  }
  if ("not" in o) return validateCondition(o.not, depth + 1, counter);

  counter.n++;
  if (counter.n > MAX_COMPARISONS) return "Too many comparisons";
  if (typeof o.left !== "string" || !(o.left in FEATURE_DOCS)) {
    return `Unknown feature "${String(o.left)}"`;
  }
  if (!COMPARE_OPS.includes(o.op as CompareOp)) {
    return o.op === "=="
      ? 'Unknown operator "=="; to require a flag such as is_rth, use ">=" 1'
      : `Unknown operator "${String(o.op)}"`;
  }
  if (typeof o.right === "string") {
    if (!(o.right in FEATURE_DOCS)) return `Unknown feature "${o.right}"`;
  } else if (typeof o.right !== "number" || !Number.isFinite(o.right)) {
    return "Comparison right side must be a feature name or a number";
  }
  if (o.offsetAtr !== undefined) {
    if (typeof o.offsetAtr !== "number" || Math.abs(o.offsetAtr) > 5) {
      return "offsetAtr must be a number within [-5, 5]";
    }
  }
  return null;
}

const inRange = (x: unknown, lo: number, hi: number): x is number =>
  typeof x === "number" && Number.isFinite(x) && x >= lo && x <= hi;

/** Validate an untrusted object (for example LLM output) as a strategy spec. */
export function validateSpec(input: unknown): Result<StrategySpec> {
  if (typeof input !== "object" || input === null) {
    return err("Spec must be an object");
  }
  const o = input as Record<string, unknown>;

  if (typeof o.name !== "string" || o.name.trim().length < 3) {
    return err("name is required");
  }
  if (o.side !== "long" && o.side !== "short") {
    return err('side must be "long" or "short"');
  }

  const condError = validateCondition(o.entry, 0, { n: 0 });
  if (condError) return err(`entry: ${condError}`);

  const stop = o.stop as Record<string, unknown> | undefined;
  if (!stop || typeof stop !== "object") return err("stop is required");
  if (stop.type === "atr") {
    if (!inRange(stop.mult, 0.5, 4)) return err("stop.mult must be within [0.5, 4]");
  } else if (stop.type === "level") {
    if (typeof stop.feature !== "string" || !(stop.feature in FEATURE_DOCS)) {
      return err(`stop.feature "${String(stop.feature)}" is unknown`);
    }
    if (stop.bufferAtr !== undefined && !inRange(stop.bufferAtr, 0, 2)) {
      return err("stop.bufferAtr must be within [0, 2]");
    }
  } else {
    return err('stop.type must be "atr" or "level"');
  }

  const target = o.target as Record<string, unknown> | undefined;
  if (!target || typeof target !== "object") return err("target is required");
  if (target.type === "r") {
    if (!inRange(target.mult, 0.75, 6)) return err("target.mult must be within [0.75, 6]");
  } else if (target.type === "atr") {
    if (!inRange(target.mult, 0.5, 10)) return err("target.mult must be within [0.5, 10]");
  } else if (target.type === "level") {
    if (typeof target.feature !== "string" || !(target.feature in FEATURE_DOCS)) {
      return err(`target.feature "${String(target.feature)}" is unknown`);
    }
  } else {
    return err('target.type must be "r", "atr" or "level"');
  }

  const windows = (o.windows ?? []) as unknown;
  if (!Array.isArray(windows)) return err("windows must be an array");
  for (const w of windows) {
    const win = w as Record<string, unknown>;
    try {
      parseHm(String(win?.start));
      parseHm(String(win?.end));
    } catch {
      return err("windows entries need start and end as HH:MM");
    }
  }

  const cooldown = o.cooldownBars ?? 6;
  if (!inRange(cooldown, 0, 200)) return err("cooldownBars must be within [0, 200]");

  const m = (o.management ?? {}) as Record<string, unknown>;
  const management: ManagementPlan = {};
  if (m.breakevenAtR !== undefined) {
    // Breakeven inside 1R is the tight-bracket pattern Topstep prohibits.
    if (!inRange(m.breakevenAtR, 1, 5)) return err("breakevenAtR must be within [1, 5]");
    management.breakevenAtR = m.breakevenAtR;
  }
  if (m.trailAtrMult !== undefined) {
    if (!inRange(m.trailAtrMult, 0.5, 6)) return err("trailAtrMult must be within [0.5, 6]");
    management.trailAtrMult = m.trailAtrMult;
    management.trailAfterR = inRange(m.trailAfterR, 0, 5) ? m.trailAfterR : 1;
  }
  if (m.timeStopBars !== undefined) {
    if (!inRange(m.timeStopBars, 2, 500)) return err("timeStopBars must be within [2, 500]");
    management.timeStopBars = Math.round(m.timeStopBars);
  }

  let symbols: string[] | undefined;
  if (o.symbols !== undefined) {
    if (!Array.isArray(o.symbols) || o.symbols.some((s) => typeof s !== "string")) {
      return err("symbols must be an array of strings");
    }
    symbols = (o.symbols as string[]).map((s) => s.toUpperCase());
  }

  if (o.maxStopAtr !== undefined && !inRange(o.maxStopAtr, 0.5, 6)) {
    return err("maxStopAtr must be within [0.5, 6]");
  }
  if (o.minTargetR !== undefined && !inRange(o.minTargetR, 0.5, 6)) {
    return err("minTargetR must be within [0.5, 6]");
  }

  const name = o.name.trim().slice(0, 80);
  return ok({
    id: typeof o.id === "string" && o.id ? o.id : slugify(name),
    name,
    description:
      typeof o.description === "string" ? o.description.slice(0, 400) : "",
    side: o.side,
    entry: o.entry as Condition,
    stop: stop as unknown as StopRule,
    target: target as unknown as TargetRule,
    windows: windows as TimeWindow[],
    symbols,
    cooldownBars: Math.round(cooldown),
    management,
    maxStopAtr: o.maxStopAtr as number | undefined,
    minTargetR: o.minTargetR as number | undefined,
  });
}

export function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

/** Visit every comparison in a condition tree, returning a transformed copy. */
export function mapComparisons(
  cond: Condition,
  fn: (c: Comparison) => Comparison
): Condition {
  if ("all" in cond) return { all: cond.all.map((c) => mapComparisons(c, fn)) };
  if ("any" in cond) return { any: cond.any.map((c) => mapComparisons(c, fn)) };
  if ("not" in cond) return { not: mapComparisons(cond.not, fn) };
  return fn({ ...cond });
}

export function listComparisons(cond: Condition): Comparison[] {
  const out: Comparison[] = [];
  mapComparisons(cond, (c) => {
    out.push(c);
    return c;
  });
  return out;
}

export { isComparison };

/** Every feature a strategy reads: in its entry, and as a stop or target level. */
export function featuresUsed(spec: StrategySpec): Set<string> {
  const out = new Set<string>();
  for (const c of listComparisons(spec.entry)) {
    out.add(c.left);
    if (typeof c.right === "string") out.add(c.right);
  }
  if (spec.stop.type === "level") out.add(spec.stop.feature);
  if (spec.target.type === "level") out.add(spec.target.feature);
  return out;
}

/** Whether a strategy reads order flow, which exists only for the days it was recorded. */
export function readsOrderFlow(spec: StrategySpec): boolean {
  const used = featuresUsed(spec);
  return FLOW_FEATURES.some((f) => used.has(f));
}

// ---------------------------------------------------------------------------
// In words
// ---------------------------------------------------------------------------

const OP_WORDS: Record<CompareOp, string> = {
  ">": ">",
  ">=": "≥",
  "<": "<",
  "<=": "≤",
  crosses_above: "crosses above",
  crosses_below: "crosses below",
};

function comparisonText(c: Comparison): string {
  const shift = c.offsetAtr ? ` ${c.offsetAtr > 0 ? "+" : "−"} ${Math.abs(c.offsetAtr)} ATR` : "";
  return `${c.left} ${OP_WORDS[c.op]} ${c.right}${shift}`;
}

export function conditionText(cond: Condition): string {
  if ("all" in cond) return cond.all.map((c) => ("any" in c ? `(${conditionText(c)})` : conditionText(c))).join(" and ");
  if ("any" in cond) return cond.any.map((c) => ("all" in c ? `(${conditionText(c)})` : conditionText(c))).join(" or ");
  if ("not" in cond) return `not (${conditionText(cond.not)})`;
  return comparisonText(cond);
}

export interface SpecDescription {
  side: Side;
  /** Every one of these must hold at a bar close */
  entry: string[];
  stop: string;
  target: string;
  hours: string;
  markets: string;
  management: string[];
  /** The features it reads, with what each means */
  features: { name: string; doc: string }[];
}

/** A strategy in words, for a person checking that it says what they meant. */
export function describeSpec(spec: StrategySpec): SpecDescription {
  const entry = "all" in spec.entry ? spec.entry.all.map(conditionText) : [conditionText(spec.entry)];

  const stop =
    spec.stop.type === "atr"
      ? `${spec.stop.mult} ATR from entry`
      : `beyond ${spec.stop.feature}${spec.stop.bufferAtr ? ` by ${spec.stop.bufferAtr} ATR` : ""}`;
  const target =
    spec.target.type === "r"
      ? `${spec.target.mult} times the risk`
      : spec.target.type === "atr"
        ? `${spec.target.mult} ATR from entry`
        : `at ${spec.target.feature}`;

  const m = spec.management;
  const management = [
    m.breakevenAtR !== undefined ? `stop to breakeven at ${m.breakevenAtR}R` : null,
    m.trailAtrMult !== undefined ? `trail ${m.trailAtrMult} ATR once ${m.trailAfterR ?? 1}R up` : null,
    m.timeStopBars !== undefined ? `out after ${m.timeStopBars} bars (${m.timeStopBars * 5} min)` : null,
    `waits ${spec.cooldownBars} bars before signaling again`,
  ].filter((x): x is string => x !== null);

  const used = new Set<string>();
  for (const c of listComparisons(spec.entry)) {
    used.add(c.left);
    if (typeof c.right === "string") used.add(c.right);
  }
  if (spec.stop.type === "level") used.add(spec.stop.feature);
  if (spec.target.type === "level") used.add(spec.target.feature);

  return {
    side: spec.side,
    entry,
    stop,
    target,
    hours: spec.windows.length ? `${spec.windows.map((w) => `${w.start}–${w.end}`).join(", ")} CT` : "any time the market is open",
    markets: spec.symbols?.length ? spec.symbols.join(", ") : "every market",
    management,
    features: [...used].filter((n) => n in FEATURE_DOCS).map((name) => ({ name, doc: FEATURE_DOCS[name] as string })),
  };
}

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

/** JSON with object keys sorted, so equal values always print the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** A condition with the parts of every "all" and "any" in a fixed order. */
function sortedCondition(cond: Condition): Condition {
  if ("all" in cond) return { all: cond.all.map(sortedCondition).sort((a, b) => canonical(a).localeCompare(canonical(b))) };
  if ("any" in cond) return { any: cond.any.map(sortedCondition).sort((a, b) => canonical(a).localeCompare(canonical(b))) };
  if ("not" in cond) return { not: sortedCondition(cond.not) };
  return cond;
}

/**
 * What a strategy trades on, apart from what it is called: two specs with
 * the same key are the same test. Names, ids and descriptions are left out,
 * and the order of conditions under "all" or "any" does not matter.
 */
export function specKey(spec: StrategySpec): string {
  const body = {
    side: spec.side,
    entry: sortedCondition(spec.entry),
    stop: spec.stop,
    target: spec.target,
    windows: [...spec.windows].map((w) => `${w.start}-${w.end}`).sort(),
    symbols: spec.symbols ? [...spec.symbols].sort() : null,
    cooldownBars: spec.cooldownBars,
    management: spec.management,
    maxStopAtr: spec.maxStopAtr ?? null,
    minTargetR: spec.minTargetR ?? null,
  };
  return createHash("sha256").update(canonical(body)).digest("hex").slice(0, 24);
}
