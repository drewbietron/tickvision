/**
 * Strategy mutation. Produces variations of an existing strategy for the
 * research lab to test: nudged thresholds, different stops and targets, added
 * or removed filters. This is the free half of strategy discovery; the LLM
 * supplies the other half with genuinely new ideas.
 */

import { pick, type Rng } from "../core/random";
import {
  listComparisons,
  mapComparisons,
  validateSpec,
  type Comparison,
  type Condition,
  type StrategySpec,
} from "./dsl";

/** Generic filters that can be bolted onto any strategy. */
const LONG_FILTERS: Comparison[] = [
  { left: "adx", op: ">=", right: 20 },
  { left: "adx", op: "<", right: 25 },
  { left: "rvol", op: ">=", right: 1.3 },
  { left: "atr_pctile", op: ">=", right: 0.3 },
  { left: "atr_pctile", op: "<=", right: 0.85 },
  { left: "ema60", op: ">", right: "ema240" },
  { left: "close", op: ">", right: "vwap" },
  { left: "close", op: ">", right: "ema50" },
  { left: "ema20_slope", op: ">", right: 0.1 },
  { left: "is_rth", op: ">=", right: 1 },
  { left: "body_pct", op: ">=", right: 0.5 },
  { left: "rsi", op: "<=", right: 70 },
  { left: "close", op: ">", right: "poc" },
  { left: "close", op: ">", right: "dev_poc" },
  { left: "value_pos", op: ">=", right: 1 },
  { left: "value_pos", op: ">=", right: 0 },
  { left: "accept_above", op: ">=", right: 2 },
  { left: "ib_complete", op: ">=", right: 1 },
  { left: "ib_ext_up", op: "<=", right: 0.5 },
  { left: "one_timeframing", op: ">=", right: 2 },
  { left: "close", op: ">", right: "day_half_back" },
];

const SHORT_FILTERS: Comparison[] = [
  { left: "adx", op: ">=", right: 20 },
  { left: "adx", op: "<", right: 25 },
  { left: "rvol", op: ">=", right: 1.3 },
  { left: "atr_pctile", op: ">=", right: 0.3 },
  { left: "atr_pctile", op: "<=", right: 0.85 },
  { left: "ema60", op: "<", right: "ema240" },
  { left: "close", op: "<", right: "vwap" },
  { left: "close", op: "<", right: "ema50" },
  { left: "ema20_slope", op: "<", right: -0.1 },
  { left: "is_rth", op: ">=", right: 1 },
  { left: "body_pct", op: ">=", right: 0.5 },
  { left: "rsi", op: ">=", right: 30 },
  { left: "close", op: "<", right: "poc" },
  { left: "close", op: "<", right: "dev_poc" },
  { left: "value_pos", op: "<=", right: -1 },
  { left: "value_pos", op: "<=", right: 0 },
  { left: "accept_below", op: ">=", right: 2 },
  { left: "ib_complete", op: ">=", right: 1 },
  { left: "ib_ext_down", op: "<=", right: 0.5 },
  { left: "one_timeframing", op: "<=", right: -2 },
  { left: "close", op: "<", right: "day_half_back" },
];

const clamp = (x: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, x));
const round2 = (x: number) => Math.round(x * 100) / 100;

/** Flags and counters where nudging the constant would change the meaning. */
const FIXED_CONSTANT = new Set([
  "or_complete",
  "is_rth",
  "bar_dir",
  "day_of_week",
  "ib_complete",
  "value_pos",
  "open_vs_value",
  "period_index",
]);

function jitter(rng: Rng, x: number, pct: number): number {
  const factor = 1 + (rng() * 2 - 1) * pct;
  return round2(x * factor);
}

function topLevelList(entry: Condition): Condition[] | null {
  return "all" in entry ? entry.all : null;
}

type Mutation = (spec: StrategySpec, rng: Rng) => string | null;

const nudgeThreshold: Mutation = (spec, rng) => {
  const numeric = listComparisons(spec.entry).filter(
    (c) =>
      typeof c.right === "number" &&
      c.right !== 0 &&
      !FIXED_CONSTANT.has(c.left)
  );
  if (numeric.length === 0) return null;
  const target = pick(rng, numeric);
  let done = false;
  let note = "";
  spec.entry = mapComparisons(spec.entry, (c) => {
    if (
      !done &&
      c.left === target.left &&
      c.op === target.op &&
      c.right === target.right
    ) {
      done = true;
      const next = jitter(rng, c.right as number, 0.25);
      note = `${c.left} ${c.op} ${c.right} -> ${next}`;
      return { ...c, right: next };
    }
    return c;
  });
  return note || null;
};

const changeStop: Mutation = (spec, rng) => {
  if (spec.stop.type !== "atr") {
    spec.stop = { type: "atr", mult: round2(1 + rng() * 1.5) };
    return `stop -> ${spec.stop.mult} ATR`;
  }
  const next = clamp(jitter(rng, spec.stop.mult, 0.3), 0.75, 3.5);
  const note = `stop ${spec.stop.mult} -> ${next} ATR`;
  spec.stop = { type: "atr", mult: next };
  return note;
};

const changeTarget: Mutation = (spec, rng) => {
  if (spec.target.type === "level") {
    spec.target = { type: "r", mult: round2(1.25 + rng() * 1.75) };
    return `target -> ${spec.target.mult}R`;
  }
  const lo = spec.target.type === "r" ? 1 : 1;
  const next = clamp(jitter(rng, spec.target.mult, 0.3), lo, 5);
  const note = `target ${spec.target.mult} -> ${next}`;
  spec.target = { ...spec.target, mult: next };
  return note;
};

const addFilter: Mutation = (spec, rng) => {
  const list = topLevelList(spec.entry);
  if (!list || list.length >= 9) return null;
  const pool = spec.side === "long" ? LONG_FILTERS : SHORT_FILTERS;
  const existing = new Set(
    listComparisons(spec.entry).map((c) => `${c.left}|${c.op}`)
  );
  const options = pool.filter((c) => !existing.has(`${c.left}|${c.op}`));
  if (options.length === 0) return null;
  const chosen = pick(rng, options);
  list.push({ ...chosen });
  return `+ filter ${chosen.left} ${chosen.op} ${chosen.right}`;
};

const removeFilter: Mutation = (spec, rng) => {
  const list = topLevelList(spec.entry);
  if (!list || list.length <= 2) return null;
  // Never drop a cross: it is what makes the entry an event rather than a state.
  const removable = list
    .map((c, i) => ({ c, i }))
    .filter(
      ({ c }) =>
        "left" in c && c.op !== "crosses_above" && c.op !== "crosses_below"
    );
  if (removable.length === 0) return null;
  const { c, i } = pick(rng, removable);
  list.splice(i, 1);
  const cmp = c as Comparison;
  return `- filter ${cmp.left} ${cmp.op} ${cmp.right}`;
};

const changeManagement: Mutation = (spec, rng) => {
  const m = { ...spec.management };
  const choice = Math.floor(rng() * 3);
  let note: string;
  if (choice === 0) {
    m.breakevenAtR = m.breakevenAtR ? undefined : round2(1 + rng());
    note = `breakeven -> ${m.breakevenAtR ?? "off"}`;
  } else if (choice === 1) {
    if (m.trailAtrMult) {
      m.trailAtrMult = undefined;
      m.trailAfterR = undefined;
    } else {
      m.trailAtrMult = round2(2 + rng() * 1.5);
      m.trailAfterR = round2(1 + rng());
    }
    note = `trail -> ${m.trailAtrMult ?? "off"}`;
  } else {
    m.timeStopBars = Math.round(clamp((m.timeStopBars ?? 36) * (0.6 + rng() * 0.9), 6, 120));
    note = `time stop -> ${m.timeStopBars} bars`;
  }
  spec.management = m;
  return note;
};

/**
 * The markets a strategy may be tried on. Set by the lab from what is
 * traded; a strategy is not sent to a market that is not.
 */
export let MARKETS: string[] = ["NQ", "ES", "GC", "CL", "BTC"];
export function setMarkets(symbols: string[]): void {
  MARKETS = [...symbols];
}

/**
 * An idea that works in one market and not another is common: a mean
 * reversion in gold, a breakout in the Nasdaq. Narrow a strategy to a single
 * market, or widen one back to all of them.
 */
const changeMarkets: Mutation = (spec, rng) => {
  if (MARKETS.length < 2) return null;
  const current = spec.symbols ?? MARKETS;
  if (current.length > 1 && rng() < 0.8) {
    const only = pick(rng, current);
    spec.symbols = [only];
    return `only ${only}`;
  }
  if (current.length === 1) {
    const others = MARKETS.filter((s) => !current.includes(s));
    if (others.length === 0) return null;
    if (rng() < 0.5) {
      const added = pick(rng, others);
      spec.symbols = [...current, added];
      return `+ market ${added}`;
    }
    spec.symbols = undefined;
    return "all markets";
  }
  return null;
};

const MUTATIONS: Mutation[] = [
  nudgeThreshold,
  nudgeThreshold,
  changeStop,
  changeTarget,
  addFilter,
  removeFilter,
  changeManagement,
  changeMarkets,
  changeMarkets,
];

export interface MutationResult {
  spec: StrategySpec;
  changes: string[];
}

/**
 * Create a variant of `parent` with one to three changes. Returns null if no
 * valid variant could be produced.
 */
/**
 * The same trigger, the other side. The lab's scrambled-price check found
 * its breakouts failing more often than chance on real prices, which is
 * structure: a trigger whose trades lose steadily is one to trade against.
 * The entry conditions stay as they are, the trade goes the opposite way,
 * and the stop and target follow the side. A stop or target set at a
 * price level has no mirror and becomes a rule in ATRs instead, which the
 * mutations can then move. A fade of a fade is the original, so null.
 */
export function fadeSpec(parent: StrategySpec): StrategySpec | null {
  const base = parent.id.replace(/-v[0-9a-z]+$/, "");
  if (/-fade$/.test(base)) return null;
  const spec: StrategySpec = structuredClone(parent);
  spec.side = parent.side === "long" ? "short" : "long";
  spec.id = `${base}-fade`;
  spec.name = `${parent.name.replace(/ \(v[0-9a-z]+\)$/, "")}, faded`;
  spec.description = `The other side of "${parent.name}": the same trigger, traded against. ${parent.description}`;
  if (spec.stop.type === "level") spec.stop = { type: "atr", mult: 1.5 };
  if (spec.target.type === "level") spec.target = { type: "r", mult: 2 };
  const checked = validateSpec(spec);
  return checked.ok ? checked.value : null;
}

export function mutateSpec(
  parent: StrategySpec,
  rng: Rng,
  suffix: string
): MutationResult | null {
  const spec: StrategySpec = structuredClone(parent);
  const changes: string[] = [];
  const count = 1 + Math.floor(rng() * 3);

  for (let attempts = 0; changes.length < count && attempts < 12; attempts++) {
    const note = pick(rng, MUTATIONS)(spec, rng);
    if (note) changes.push(note);
  }
  if (changes.length === 0) return null;

  const base = parent.id.replace(/-v[0-9a-z]+$/, "");
  spec.id = `${base}-v${suffix}`;
  spec.name = `${parent.name.replace(/ \(v[0-9a-z]+\)$/, "")} (v${suffix})`;

  const checked = validateSpec(spec);
  if (!checked.ok) return null;
  return { spec: checked.value, changes };
}
