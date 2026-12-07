/**
 * A market's price history, kept as the contracts that traded it.
 *
 * A futures contract expires, so a market's history is a chain of contracts.
 * Each contract's bars are stored under their own key ("NQZ26"), as traded.
 * A table of rolls says which contract stood for the market from when, and by
 * how much its prices sit above the one before. Reading the series shifts
 * each older stretch up to today's contract, so the record is continuous and
 * the current contract's prices are the real ones orders are placed at. A
 * roll adds one row and rewrites no bar, however long the history.
 *
 * Years of history come from the exchange's record, bought once (see
 * databento.ts). From then on the gateway keeps it current, a bar at a time.
 */

import { tradingDay } from "../core/time";
import type { Timeframe } from "../core/types";
import type { Journal } from "../storage/journal";
import { rollOffset, rollRatio, stitch, type ContractBars } from "./continuous";

/** Rolls are read from five-minute bars, which every contract has */
export const ROLL_TF: Timeframe = "5m";

export interface Recorded {
  bars: number;
  rolls: number;
  /** When the series now begins and ends, if anything is stored */
  from: number | null;
  to: number | null;
}

/**
 * Store each contract's bars and set the market's roll history from them:
 * on each trading day the contract that traded most stood for the market.
 * Contracts come newest first. This replaces what was known about the
 * market's rolls, so it is for a complete history (the import) or a market
 * nothing is known about yet.
 */
export function recordHistory(
  journal: Journal,
  market: string,
  tickSize: number,
  tf: Timeframe,
  contracts: ContractBars[]
): Recorded {
  let bars = 0;
  for (const c of contracts) bars += journal.upsertBars(c.contractId, tf, c.bars);
  const joined = stitch(contracts, tickSize);
  const first = joined.segments[0];
  if (first) {
    journal.setRolls(market, [
      { t: first.from, from: null, to: first.contractId, offset: 0, ratio: 1 },
      ...joined.rolls.map((r) => ({ t: r.t, from: r.from, to: r.to, offset: r.offset, ratio: r.ratio })),
    ]);
  }
  return {
    bars,
    rolls: joined.rolls.length,
    from: journal.seriesFirstTime(market, tf),
    to: journal.seriesLastTime(market, tf),
  };
}

export interface RollResult {
  rolled: boolean;
  from: string | null;
  /** Null when the two contracts never traded at the same time, and the step is unknown */
  offset: number | null;
}

/**
 * Make `contract` the one that stands for the market from `t` on. Nothing
 * changes when it already does. Otherwise the step from the contract before
 * it is read from the two contracts' bars around `t`; when they never traded
 * at the same time the step is taken as zero, and the series has a jump
 * there, which the result says.
 */
export function ensureCurrentContract(
  journal: Journal,
  market: string,
  contract: string,
  tickSize: number,
  t: number,
  tf: Timeframe = ROLL_TF
): RollResult {
  const rows = journal.rolls(market);
  const current = rows.length ? (rows[rows.length - 1] as { to: string }).to : null;
  if (current === contract) return { rolled: false, from: current, offset: null };
  if (current === null) {
    journal.setRolls(market, [{ t: 0, from: null, to: contract, offset: 0, ratio: 1 }]);
    return { rolled: true, from: null, offset: 0 };
  }

  const DAY = 86_400_000;
  const older = journal.getBars(current, tf, t - 4 * DAY, t + DAY);
  const newer = journal.getBars(contract, tf, t - 4 * DAY, t + DAY);
  const offset = rollOffset(older, newer, tickSize);
  const ratio = rollRatio(older, newer);
  // The stretch changes hands at the start of t's trading day, so no day is
  // split between two contracts.
  const day = tradingDay(t);
  const lastT = (rows[rows.length - 1] as { t: number }).t;
  const at = Math.max(newer.find((b) => tradingDay(b.t) === day)?.t ?? t, lastT + 1);
  journal.addRoll(market, { t: at, from: current, to: contract, offset: offset ?? 0, ratio });
  return { rolled: true, from: current, offset };
}
