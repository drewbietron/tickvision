/**
 * Continuous price history across contract rolls.
 *
 * A futures contract expires. Before it is the front month it barely
 * trades, so the history of the contract being traded today is thin for
 * most of its life. History fit for finding signals in comes from whichever
 * contract was the front month at the time, joined at each roll.
 *
 * Which contract is the front month is read from the data: on each trading
 * day, the one with the most volume. At each roll the older contract's
 * prices are shifted by the difference between the two contracts, so the
 * series does not jump where nothing happened in the market.
 */

import { tradingDay } from "../core/time";
import type { Bar } from "../core/types";

const MONTH_CODES = "FGHJKMNQUVXZ";

export interface ParsedContract {
  /** Everything before the root, e.g. "CON.F.US" */
  prefix: string;
  /** The product as the gateway names it, e.g. "MCLE" */
  root: string;
  /** Month code, e.g. "X" */
  month: string;
  /** Two-digit year, e.g. 26 */
  year: number;
}

/** Read a gateway contract id such as "CON.F.US.MCLE.X26". */
export function parseContractId(id: string): ParsedContract | null {
  const m = /^(.*)\.([A-Z0-9]+)\.([FGHJKMNQUVXZ])(\d{2})$/.exec(id);
  if (!m) return null;
  return {
    prefix: m[1] as string,
    root: m[2] as string,
    month: m[3] as string,
    year: Number(m[4]),
  };
}

export function contractId(p: ParsedContract): string {
  return `${p.prefix}.${p.root}.${p.month}${String(p.year).padStart(2, "0")}`;
}

/**
 * The ids of the contracts for the `n` calendar months before this one,
 * nearest first. A product is not listed in every month; a month it is not
 * listed in simply has no bars.
 */
export function previousContracts(id: string, n: number): string[] {
  const p = parseContractId(id);
  if (!p) return [];
  const out: string[] = [];
  let index = MONTH_CODES.indexOf(p.month);
  let year = p.year;
  for (let i = 0; i < n; i++) {
    index--;
    if (index < 0) {
      index = MONTH_CODES.length - 1;
      year--;
    }
    out.push(contractId({ ...p, month: MONTH_CODES[index] as string, year }));
  }
  return out;
}

export interface ContractBars {
  contractId: string;
  bars: Bar[];
}

export interface Roll {
  /** First bar of the newer contract as the front month */
  t: number;
  from: string;
  to: string;
  /** Added to every price of the older contract: joins the two without a jump, in points */
  offset: number;
  /**
   * What the older contract's prices are multiplied by instead, which joins
   * the two without a jump in proportion. Over years of rolls a sum of
   * offsets can carry a market's old prices through zero (crude's did, from
   * 2017 to 2021); a product of ratios never can. Null when the two never
   * traded at the same time.
   */
  ratio: number | null;
}

export interface Stitched {
  bars: Bar[];
  rolls: Roll[];
  /** Which contract each stretch of the series came from, oldest first */
  segments: { contractId: string; from: number; to: number; bars: number }[];
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};

/**
 * Join contracts into one series. `contracts` is ordered newest first, the
 * contract being traded today at the front. The front month can only move
 * forward: once a newer contract has taken over, an older one is never used
 * again, whatever its volume on a later day. So a newer one takes over only
 * when it leads two trading days running, or the front has stopped trading.
 */
export function stitch(contracts: ContractBars[], tickSize = 0): Stitched {
  const withBars = contracts.filter((c) => c.bars.length > 0);
  if (withBars.length === 0) return { bars: [], rolls: [], segments: [] };

  // Volume by trading day, per contract.
  const byDay = withBars.map((c) => {
    const days = new Map<string, { volume: number; bars: Bar[] }>();
    for (const b of c.bars) {
      const d = tradingDay(b.t);
      const entry = days.get(d) ?? { volume: 0, bars: [] };
      entry.volume += b.v;
      entry.bars.push(b);
      days.set(d, entry);
    }
    return days;
  });

  const allDays = [...new Set(withBars.flatMap((c) => c.bars.map((b) => tradingDay(b.t))))].sort();

  // Choose the front month for each day, never moving back to an older
  // contract. A newer contract takes over when it trades more than the front
  // and does so again on the next day either of them trades: one day's burst
  // in a far month is not a roll, and the series could not come back from
  // it. Once the front has stopped trading for good, the first day another
  // contract trades is the roll. Index 0 is the newest contract.
  const volume = (i: number, day: string): number => byDay[i]?.get(day)?.volume ?? -1;
  const lastDay = byDay.map((days) => [...days.keys()].reduce((a, b) => (a > b ? a : b), ""));
  let front = withBars.length - 1;
  const choice = new Map<string, number>();
  for (let d = 0; d < allDays.length; d++) {
    const day = allDays[d] as string;
    let best = front;
    let bestVolume = volume(front, day);
    for (let i = front - 1; i >= 0; i--) {
      const v = volume(i, day);
      if (v > bestVolume) {
        best = i;
        bestVolume = v;
      }
    }
    if (bestVolume < 0) continue; // no contract has bars that day
    if (best !== front && (lastDay[front] as string) >= day) {
      // The front trades on: the newcomer has to lead again the next time either trades.
      let confirmed = true; // at the end of the record there is no next day to ask
      for (let n = d + 1; n < allDays.length; n++) {
        const vf = volume(front, allDays[n] as string);
        const vb = volume(best, allDays[n] as string);
        if (vf < 0 && vb < 0) continue;
        confirmed = vb > vf;
        break;
      }
      if (!confirmed) {
        if (volume(front, day) < 0) continue; // the front sat the day out: the day is left to it
        best = front;
      }
    }
    front = best;
    choice.set(day, front);
  }

  // Segments, oldest first, and the offset at each roll.
  const days = [...choice.keys()].sort();
  const rolls: Roll[] = [];
  const segments: Stitched["segments"] = [];
  const offsets = new Map<number, number>(); // contract index -> price shift
  let previous: number | null = null;
  for (const day of days) {
    const idx = choice.get(day) as number;
    if (previous !== null && idx !== previous) {
      const older = withBars[previous] as ContractBars;
      const newer = withBars[idx] as ContractBars;
      // The two contracts' prices at the same moments: on the roll day and
      // the day before where they traded side by side, otherwise on the
      // nearest earlier day they did, up to two weeks back. The gap between
      // two months moves slowly, so an earlier day's is far nearer the
      // truth than none.
      const newerByT = new Map(newer.bars.map((b) => [b.t, b.c]));
      const earlier = days.filter((d) => d < day).slice(-10).reverse();
      const windows: Set<string>[] = [new Set([day, ...earlier.slice(0, 1)]), ...earlier.slice(1).map((d) => new Set([d]))];
      let diffs: number[] = [];
      let ratios: number[] = [];
      for (const window of windows) {
        diffs = [];
        ratios = [];
        for (const b of older.bars) {
          if (!window.has(tradingDay(b.t))) continue;
          const c = newerByT.get(b.t);
          if (c === undefined) continue;
          diffs.push(c - b.c);
          if (b.c > 0 && c > 0) ratios.push(c / b.c);
        }
        if (diffs.length > 0) break;
      }
      let offset = diffs.length ? median(diffs) : 0;
      if (tickSize > 0) offset = Math.round(offset / tickSize) * tickSize;
      const firstNew = newer.bars.find((b) => tradingDay(b.t) === day);
      rolls.push({
        t: firstNew?.t ?? 0,
        from: older.contractId,
        to: newer.contractId,
        offset,
        ratio: ratios.length ? Number(median(ratios).toFixed(10)) : null,
      });
    }
    previous = idx;
  }
  // Offsets accumulate: the oldest contract is shifted by every roll after it.
  let cumulative = 0;
  for (let i = rolls.length - 1; i >= 0; i--) {
    const r = rolls[i] as Roll;
    cumulative += r.offset;
    const olderIdx = withBars.findIndex((c) => c.contractId === r.from);
    offsets.set(olderIdx, cumulative);
  }

  const out: Bar[] = [];
  const round = (x: number) =>
    tickSize > 0 ? Number((Math.round(x / tickSize) * tickSize).toFixed(10)) : x;
  for (const day of days) {
    const idx = choice.get(day) as number;
    const shift = offsets.get(idx) ?? 0;
    const bars = byDay[idx]?.get(day)?.bars ?? [];
    for (const b of bars) {
      out.push(
        shift === 0
          ? b
          : { ...b, o: round(b.o + shift), h: round(b.h + shift), l: round(b.l + shift), c: round(b.c + shift) }
      );
    }
    const last = segments[segments.length - 1];
    const first = bars[0] as Bar | undefined;
    const end = bars[bars.length - 1] as Bar | undefined;
    if (!first || !end) continue;
    if (last && last.contractId === (withBars[idx] as ContractBars).contractId) {
      last.to = end.t;
      last.bars += bars.length;
    } else {
      segments.push({
        contractId: (withBars[idx] as ContractBars).contractId,
        from: first.t,
        to: end.t,
        bars: bars.length,
      });
    }
  }
  out.sort((a, b) => a.t - b.t);
  return { bars: out, rolls, segments };
}

// ---------------------------------------------------------------------------
// Naming contracts in storage
// ---------------------------------------------------------------------------

/**
 * How a contract is named in storage: the market, the month code and the
 * two-digit year, e.g. "NQZ26". The same whichever way the data came: the
 * gateway calls the December Nasdaq "CON.F.US.ENQ.Z26", the exchange "NQZ6".
 */
export function contractKey(market: string, month: string, year: number): string {
  return `${market}${month}${String(year % 100).padStart(2, "0")}`;
}

export function parseContractKey(key: string): { market: string; month: string; year: number } | null {
  const m = /^([A-Z0-9]+?)([FGHJKMNQUVXZ])(\d{2})$/.exec(key);
  if (!m) return null;
  return { market: m[1] as string, month: m[2] as string, year: 2000 + Number(m[3]) };
}

/** The storage key of a gateway contract id such as "CON.F.US.ENQ.Z26", for `market`. */
export function keyFromGatewayId(market: string, id: string): string | null {
  const p = parseContractId(id);
  return p ? contractKey(market, p.month, p.year) : null;
}

/**
 * The storage key of an exchange symbol such as "ESZ6", seen trading at `t`.
 * The exchange writes one digit of the year, which comes round every decade;
 * the contract meant is the first with that digit not yet a month past its
 * delivery month at `t`. Null for anything that is not an outright contract
 * of `market`, such as a spread "ESZ6-ESH7".
 */
export function keyFromExchangeSymbol(market: string, symbol: string, t: number): string | null {
  const m = /^([A-Z0-9]+?)([FGHJKMNQUVXZ])(\d{1,2})$/.exec(symbol.trim());
  if (!m || m[1] !== market) return null;
  const code = m[2] as string;
  const digits = m[3] as string;
  if (digits.length === 2) return contractKey(market, code, 2000 + Number(digits));

  const month = MONTH_CODES.indexOf(code) + 1;
  const d = new Date(t);
  const seenMonths = d.getUTCFullYear() * 12 + d.getUTCMonth() + 1;
  let year = d.getUTCFullYear() - (d.getUTCFullYear() % 10) + Number(digits);
  if (year * 12 + month < seenMonths - 1) year += 10;
  return contractKey(market, code, year);
}

/** Newest first: the order `stitch` wants contracts in. */
export function newestFirst(keys: string[]): string[] {
  const rank = (k: string) => {
    const p = parseContractKey(k);
    return p ? p.year * 12 + MONTH_CODES.indexOf(p.month) : -1;
  };
  return [...keys].sort((a, b) => rank(b) - rank(a));
}

/**
 * What the newer contract's close is as a multiple of the older's at the
 * same moments: the factor that joins the two without a jump in proportion.
 * Null when they never traded at the same time, or not above zero.
 */
export function rollRatio(older: Bar[], newer: Bar[]): number | null {
  const newerByT = new Map(newer.map((b) => [b.t, b.c]));
  const ratios: number[] = [];
  for (const b of older) {
    const c = newerByT.get(b.t);
    if (c !== undefined && b.c > 0 && c > 0) ratios.push(c / b.c);
  }
  return ratios.length ? Number(median(ratios).toFixed(10)) : null;
}

/**
 * How much higher the newer contract trades than the older, from their closes
 * at the same moments: the shift that joins the two without a jump. Null when
 * they never traded at the same time.
 */
export function rollOffset(older: Bar[], newer: Bar[], tickSize = 0): number | null {
  const newerByT = new Map(newer.map((b) => [b.t, b.c]));
  const diffs: number[] = [];
  for (const b of older) {
    const c = newerByT.get(b.t);
    if (c !== undefined) diffs.push(c - b.c);
  }
  if (diffs.length === 0) return null;
  let offset = median(diffs);
  if (tickSize > 0) offset = Math.round(offset / tickSize) * tickSize;
  return Number(offset.toFixed(10));
}
