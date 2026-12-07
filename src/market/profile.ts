/**
 * Market profile: the auction drawn as time at price.
 *
 * A session is cut into periods (30 minutes by default) and each period gets
 * a letter. The letter is printed on every price row the market traded in
 * during that period, so a row's letter count (its TPOs) says how many
 * periods found that price acceptable. The most printed row is the point of
 * control, and the rows around it holding 70% of all letters are the value
 * area. Volume is spread evenly over each bar's range to give the same
 * reading by volume.
 *
 * Everything here is pure: bars in, profiles out. The feature engine keeps
 * its own running volume profile for strategies; this one is for reading a
 * session, or a run of sessions, whole.
 */

import { ctParts, tradingDay } from "../core/time";
import type { Bar } from "../core/types";

/** Period letters in order: A–Z, then a–z. Longer sessions reuse them. */
export const TPO_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** A window of the day in Central Time, [start, end). It crosses midnight when end <= start. */
export interface SessionWindow {
  startMin: number;
  endMin: number;
}

export const SESSION_WINDOWS = {
  /** Regular trading hours of the equity index futures */
  rth: { startMin: 8 * 60 + 30, endMin: 15 * 60 },
  /** The whole Globex trading day */
  eth: { startMin: 17 * 60, endMin: 16 * 60 },
  /** Overnight: the Globex open to the regular-hours open */
  on: { startMin: 17 * 60, endMin: 8 * 60 + 30 },
} as const satisfies Record<string, SessionWindow>;

/** Row heights, in ticks, that give round prices on every product. */
const NICE_ROW_TICKS = [1, 2, 4, 5, 10, 20, 25, 40, 50, 100, 200, 250, 400, 500, 1000, 2000, 2500, 5000, 10000];

export function inWindow(minuteOfDay: number, w: SessionWindow): boolean {
  return w.endMin > w.startMin
    ? minuteOfDay >= w.startMin && minuteOfDay < w.endMin
    : minuteOfDay >= w.startMin || minuteOfDay < w.endMin;
}

/** Minutes from the window's start to a CT minute of the day. */
function minutesInto(minuteOfDay: number, w: SessionWindow): number {
  return (minuteOfDay - w.startMin + 1440) % 1440;
}

export function windowMinutes(w: SessionWindow): number {
  const d = (w.endMin - w.startMin + 1440) % 1440;
  return d === 0 ? 1440 : d;
}

/**
 * Split bars into the sessions of a window. A session is keyed by the
 * trading day in which it starts, so the overnight that opens Sunday at
 * 17:00 belongs to Monday, as every other Globex reading does.
 */
export function splitSessions(bars: Bar[], w: SessionWindow): Map<string, Bar[]> {
  const out = new Map<string, Bar[]>();
  for (const b of bars) {
    const m = ctParts(b.t).minuteOfDay;
    if (!inWindow(m, w)) continue;
    const key = tradingDay(b.t - minutesInto(m, w) * 60_000);
    const list = out.get(key);
    if (list) list.push(b);
    else out.set(key, [b]);
  }
  return out;
}

/** The smallest round row height that fits a price range into about `rows` rows. */
export function autoRowTicks(range: number, tickSize: number, rows: number): number {
  const need = range / tickSize / Math.max(rows, 1);
  return NICE_ROW_TICKS.find((n) => n >= need) ?? (NICE_ROW_TICKS.at(-1) as number);
}

export interface ProfileOptions {
  tickSize: number;
  /** Price rows are this many ticks tall */
  rowTicks: number;
  /** Minutes per letter */
  periodMin: number;
  window: SessionWindow;
  /** Share of letters (or volume) the value area holds */
  valueShare?: number;
  /** Minutes from the session start that form the initial balance */
  ibMinutes?: number;
  /** Name the day's shape. Only meaningful for regular hours */
  classify?: boolean;
  /** Now, to tell a finished session from a developing one */
  now?: number;
}

export interface ProfileRow {
  /** Price at the bottom of the row; the row holds [price, price + row height) */
  price: number;
  /** Letters printed on the row, in period order. Empty on a composite */
  letters: string;
  tpo: number;
  volume: number;
}

export interface ProfilePeriod {
  index: number;
  letter: string;
  t: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface ProfileLevels {
  poc: number;
  vah: number;
  val: number;
}

export type DayType =
  | "Normal"
  | "Normal variation"
  | "Trend"
  | "Double distribution"
  | "Neutral"
  | "Neutral extreme";

export interface Profile {
  /** The trading day, or "first..last" for a composite */
  key: string;
  days: string[];
  /** When the session (or the first session) began */
  sessionStart: number;
  /** Open time of the first and last bars */
  firstBarT: number;
  lastBarT: number;
  complete: boolean;
  open: number;
  high: number;
  low: number;
  close: number;
  /** Highest price first */
  rows: ProfileRow[];
  periods: ProfilePeriod[];
  tpo: number;
  volume: number;
  /** By letters */
  value: ProfileLevels;
  /** By volume; null when no volume traded */
  volumeValue: ProfileLevels | null;
  /** The first hour's range; null on a composite or when the session's start is missing */
  ib: { high: number; low: number } | null;
  /** How far price went past the initial balance on each side */
  extension: { up: number; down: number } | null;
  /** Runs of single prints between the extremes, two rows or more */
  singles: { low: number; high: number }[];
  /** Rows of single prints at each extreme; a tail is two rows or more */
  tails: { top: number; bottom: number };
  /** An extreme with more than one letter: no excess, likely to be revisited */
  poor: { high: boolean; low: boolean };
  dayType: DayType | null;
}

// ------------------------------------------------------------------ building

interface Cell {
  tpo: number;
  volume: number;
  letters: string;
}

const decimals = (tick: number) => Math.max(0, Math.min(10, Math.ceil(-Math.log10(tick) + 1e-9)));

class Grid {
  readonly cells = new Map<number, Cell>();
  private readonly dp: number;

  constructor(
    private readonly tickSize: number,
    private readonly rowTicks: number
  ) {
    this.dp = decimals(tickSize);
  }

  key(price: number): number {
    return Math.floor(Math.round(price / this.tickSize) / this.rowTicks);
  }

  price(key: number): number {
    return Number((key * this.rowTicks * this.tickSize).toFixed(this.dp));
  }

  get rowSize(): number {
    return this.rowTicks * this.tickSize;
  }

  cell(key: number): Cell {
    let c = this.cells.get(key);
    if (!c) {
      c = { tpo: 0, volume: 0, letters: "" };
      this.cells.set(key, c);
    }
    return c;
  }

  /** Spread a bar's volume evenly over the rows it covered. */
  addVolume(bar: Bar): void {
    if (!(bar.v > 0)) return;
    const lo = this.key(bar.l);
    const hi = this.key(bar.h);
    const each = bar.v / (hi - lo + 1);
    for (let k = lo; k <= hi; k++) this.cell(k).volume += each;
  }
}

/** Point of control and value area over rows ordered lowest first. */
function valueArea(values: number[], share: number): { poc: number; lo: number; hi: number } | null {
  const n = values.length;
  const total = values.reduce((a, v) => a + v, 0);
  if (n === 0 || total <= 0) return null;
  // The most printed row; a tie goes to the row nearest the middle of the range.
  const mid = (n - 1) / 2;
  let poc = 0;
  for (let i = 1; i < n; i++) {
    const v = values[i] as number;
    const best = values[poc] as number;
    if (v > best || (v === best && Math.abs(i - mid) < Math.abs(poc - mid))) poc = i;
  }
  // Widen two rows at a time toward the heavier side until the share is held.
  let lo = poc;
  let hi = poc;
  let held = values[poc] as number;
  const need = total * share;
  while (held < need && (lo > 0 || hi < n - 1)) {
    const up = hi < n - 1 ? (values[hi + 1] as number) + (values[hi + 2] ?? 0) : -1;
    const down = lo > 0 ? (values[lo - 1] as number) + (values[lo - 2] ?? 0) : -1;
    if (up >= down) {
      hi = Math.min(hi + 2, n - 1);
      held += up;
    } else {
      lo = Math.max(lo - 2, 0);
      held += down;
    }
  }
  return { poc, lo, hi };
}

function classify(p: Profile): DayType | null {
  if (!p.ib || !p.extension || !p.complete) return null;
  const ibRange = p.ib.high - p.ib.low;
  const range = p.high - p.low;
  if (ibRange <= 0 || range <= 0) return null;
  const up = p.extension.up > 0;
  const down = p.extension.down > 0;
  const closePos = (p.close - p.low) / range;
  if (up && down) return closePos >= 0.8 || closePos <= 0.2 ? "Neutral extreme" : "Neutral";
  const ratio = range / ibRange;
  if (ratio < 1.15) return "Normal";
  if (p.singles.length > 0 && ratio >= 1.8) return "Double distribution";
  const atExtreme = up ? closePos >= 0.75 : closePos <= 0.25;
  if (ratio >= 2 && atExtreme) return "Trend";
  return "Normal variation";
}

/** Read levels, excess and shape from filled cells. */
function summarize(
  grid: Grid,
  base: Omit<Profile, "rows" | "tpo" | "volume" | "value" | "volumeValue" | "singles" | "tails" | "poor" | "dayType" | "extension">,
  opts: ProfileOptions
): Profile {
  const keys = [...grid.cells.keys()];
  const minK = Math.min(...keys);
  const maxK = Math.max(...keys);
  // Dense, lowest first, so empty rows inside the range count as gaps.
  const dense: Cell[] = [];
  for (let k = minK; k <= maxK; k++) dense.push(grid.cells.get(k) ?? { tpo: 0, volume: 0, letters: "" });
  const share = opts.valueShare ?? 0.7;
  const at = (i: number) => grid.price(minK + i);

  const byTpo = valueArea(dense.map((c) => c.tpo), share);
  const byVol = valueArea(dense.map((c) => c.volume), share);
  const tpo = dense.reduce((a, c) => a + c.tpo, 0);
  const volume = dense.reduce((a, c) => a + c.volume, 0);

  // Single prints: tails at the extremes, and thin runs between them.
  const n = dense.length;
  const one = (i: number) => dense[i]?.tpo === 1;
  let top = 0;
  while (top < n && one(n - 1 - top)) top++;
  let bottom = 0;
  while (bottom < n && one(bottom)) bottom++;
  const singles: { low: number; high: number }[] = [];
  if (top < n) {
    let run = -1;
    for (let i = bottom; i < n - top; i++) {
      if (one(i) && run < 0) run = i;
      if ((!one(i) || i === n - top - 1) && run >= 0) {
        const end = one(i) ? i : i - 1;
        if (end - run + 1 >= 2) singles.push({ low: at(run), high: at(end) });
        run = -1;
      }
    }
  } else {
    // A profile of one period is all single prints; none of them mean anything.
    top = 0;
    bottom = 0;
  }

  const ib = base.ib;
  const profile: Profile = {
    ...base,
    rows: dense
      .map((c, i) => ({ price: at(i), letters: c.letters, tpo: c.tpo, volume: Math.round(c.volume) }))
      .reverse(),
    tpo,
    volume: Math.round(volume),
    value: byTpo
      ? { poc: at(byTpo.poc), vah: at(byTpo.hi), val: at(byTpo.lo) }
      : { poc: base.close, vah: base.high, val: base.low },
    volumeValue: byVol ? { poc: at(byVol.poc), vah: at(byVol.hi), val: at(byVol.lo) } : null,
    extension: ib ? { up: Math.max(0, base.high - ib.high), down: Math.max(0, ib.low - base.low) } : null,
    singles,
    tails: { top: top >= 2 ? top : 0, bottom: bottom >= 2 ? bottom : 0 },
    poor: { high: (dense[n - 1]?.tpo ?? 0) >= 2, low: (dense[0]?.tpo ?? 0) >= 2 },
    dayType: null,
  };
  if (opts.classify) profile.dayType = classify(profile);
  return profile;
}

/** Build one session's profile. `bars` must be that session's bars, oldest first. */
export function buildProfile(key: string, bars: Bar[], opts: ProfileOptions): Profile | null {
  if (bars.length === 0) return null;
  const grid = new Grid(opts.tickSize, opts.rowTicks);
  const first = bars[0] as Bar;
  const last = bars[bars.length - 1] as Bar;
  const sessionStart = first.t - minutesInto(ctParts(first.t).minuteOfDay, opts.window) * 60_000;

  const periods = new Map<number, ProfilePeriod>();
  for (const b of bars) {
    const index = Math.floor(minutesInto(ctParts(b.t).minuteOfDay, opts.window) / opts.periodMin);
    const p = periods.get(index);
    if (p) {
      p.high = Math.max(p.high, b.h);
      p.low = Math.min(p.low, b.l);
      p.close = b.c;
      p.volume += b.v;
    } else {
      periods.set(index, {
        index,
        letter: TPO_LETTERS[index % TPO_LETTERS.length] as string,
        t: sessionStart + index * opts.periodMin * 60_000,
        open: b.o,
        high: b.h,
        low: b.l,
        close: b.c,
        volume: b.v,
      });
    }
    grid.addVolume(b);
  }
  const ordered = [...periods.values()].sort((a, b) => a.index - b.index);
  for (const p of ordered) {
    for (let k = grid.key(p.low); k <= grid.key(p.high); k++) {
      const c = grid.cell(k);
      c.tpo++;
      c.letters += p.letter;
    }
  }

  const ibMinutes = opts.ibMinutes ?? 60;
  const ibPeriods = ordered.filter((p) => p.index * opts.periodMin < ibMinutes);
  const ib =
    periods.has(0) && ibPeriods.length > 0
      ? { high: Math.max(...ibPeriods.map((p) => p.high)), low: Math.min(...ibPeriods.map((p) => p.low)) }
      : null;

  const end = sessionStart + windowMinutes(opts.window) * 60_000;
  return summarize(
    grid,
    {
      key,
      days: [key],
      sessionStart,
      firstBarT: first.t,
      lastBarT: last.t,
      complete: (opts.now ?? Date.now()) >= end,
      open: first.o,
      high: Math.max(...bars.map((b) => b.h)),
      low: Math.min(...bars.map((b) => b.l)),
      close: last.c,
      periods: ordered,
      ib,
    },
    opts
  );
}

/** Merge sessions into one profile. Letters are dropped; counts and volume add up. */
export function compositeProfile(profiles: Profile[], opts: ProfileOptions): Profile | null {
  if (profiles.length === 0) return null;
  const grid = new Grid(opts.tickSize, opts.rowTicks);
  for (const p of profiles) {
    for (const r of p.rows) {
      const c = grid.cell(grid.key(r.price));
      c.tpo += r.tpo;
      c.volume += r.volume;
    }
  }
  const sorted = [...profiles].sort((a, b) => a.sessionStart - b.sessionStart);
  const first = sorted[0] as Profile;
  const last = sorted[sorted.length - 1] as Profile;
  return summarize(
    grid,
    {
      key: `${first.key}..${last.key}`,
      days: sorted.map((p) => p.key),
      sessionStart: first.sessionStart,
      firstBarT: first.firstBarT,
      lastBarT: last.lastBarT,
      complete: last.complete,
      open: first.open,
      high: Math.max(...sorted.map((p) => p.high)),
      low: Math.min(...sorted.map((p) => p.low)),
      close: last.close,
      periods: [],
      ib: null,
    },
    { ...opts, classify: false }
  );
}

// ------------------------------------------------------------------ series

export interface ProfileReading extends Profile {
  /** Where the session opened against the session before it */
  openedVs: { value: "above" | "inside" | "below"; range: "inside" | "outside" } | null;
  /** No later trade has reached the point of control's row */
  naked: boolean;
}

export interface SeriesOptions extends Omit<ProfileOptions, "rowTicks"> {
  /** Row height in ticks, or null to fit the range into `targetRows` */
  rowTicks: number | null;
  targetRows?: number;
  /** Trading days to include, inclusive, as YYYY-MM-DD */
  from?: string;
  to?: string;
  /** Instead of `from`: the last this many sessions up to `to` */
  count?: number;
  composite?: boolean;
}

export interface ProfileSeries {
  rowTicks: number;
  rowSize: number;
  sessions: ProfileReading[];
  composite: Profile | null;
}

/**
 * Profiles for a run of sessions. `bars` may begin before the first session
 * wanted (the one before it is used to say where each session opened) and
 * run on to now (later trade decides whether a point of control is naked).
 */
export function profileSeries(bars: Bar[], opts: SeriesOptions): ProfileSeries {
  const split = splitSessions(bars, opts.window);
  const keys = [...split.keys()].sort();
  const upTo = keys.filter((k) => !opts.to || k <= opts.to);
  const chosen = opts.from
    ? upTo.filter((k) => k >= (opts.from as string))
    : upTo.slice(-Math.max(1, opts.count ?? 1));

  const pick = (k: string) => split.get(k) as Bar[];
  let rowTicks = opts.rowTicks;
  if (rowTicks === null) {
    let hi = -Infinity;
    let lo = Infinity;
    for (const k of chosen) {
      for (const b of pick(k)) {
        if (b.h > hi) hi = b.h;
        if (b.l < lo) lo = b.l;
      }
    }
    rowTicks = Number.isFinite(hi) ? autoRowTicks(hi - lo, opts.tickSize, opts.targetRows ?? 80) : 1;
  }
  const po: ProfileOptions = { ...opts, rowTicks };
  const rowSize = rowTicks * opts.tickSize;

  const firstIdx = chosen.length ? keys.indexOf(chosen[0] as string) : -1;
  const priorKey = firstIdx > 0 ? keys[firstIdx - 1] : undefined;
  let prior = priorKey ? buildProfile(priorKey, pick(priorKey), po) : null;

  const sessions: ProfileReading[] = [];
  for (const k of chosen) {
    const p = buildProfile(k, pick(k), po);
    if (!p) continue;
    const poc = p.value.poc;
    const naked = !bars.some((b) => b.t > p.lastBarT && b.h >= poc && b.l < poc + rowSize);
    const openedVs = prior
      ? {
          value: p.open > prior.value.vah ? ("above" as const) : p.open < prior.value.val ? ("below" as const) : ("inside" as const),
          range: p.open > prior.high || p.open < prior.low ? ("outside" as const) : ("inside" as const),
        }
      : null;
    sessions.push({ ...p, openedVs, naked });
    prior = p;
  }

  return {
    rowTicks,
    rowSize,
    sessions,
    composite: opts.composite ? compositeProfile(sessions, po) : null,
  };
}
