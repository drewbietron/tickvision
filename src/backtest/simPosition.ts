/**
 * Bar-by-bar position simulation, shared by the backtester, the paper broker
 * and the shadow tracker so that all three resolve exits identically.
 *
 * Assumptions are deliberately pessimistic:
 *  - if a bar's range contains both the stop and the target, the stop is hit first
 *  - stops fill with slippage; gaps through a stop fill at the (worse) open
 *  - a limit target only fills when price trades through it, not on a touch
 */

import { roundToTick } from "../core/instruments";
import type { Bar, ExitReason, ManagementPlan, Side } from "../core/types";

export interface SimPosition {
  side: Side;
  entry: number;
  stop: number;
  target: number;
  /** Entry-to-initial-stop distance in price units; the definition of 1R */
  initialRisk: number;
  entryT: number;
  barsHeld: number;
  /** Maximum favorable / adverse excursion, in price units (both >= 0) */
  mfe: number;
  mae: number;
  plan: ManagementPlan;
}

export interface FillModel {
  tickSize: number;
  slippageTicks: number;
  limitNeedsTradeThrough: boolean;
}

export interface ExitEvent {
  price: number;
  reason: ExitReason;
  t: number;
}

export function openSimPosition(args: {
  side: Side;
  entry: number;
  stop: number;
  target: number;
  entryT: number;
  plan: ManagementPlan;
}): SimPosition {
  return {
    ...args,
    initialRisk: Math.abs(args.entry - args.stop),
    barsHeld: 0,
    mfe: 0,
    mae: 0,
  };
}

/** Market exit price after slippage against the position. */
export function marketExitPrice(
  pos: SimPosition,
  price: number,
  fill: FillModel
): number {
  const dir = pos.side === "long" ? 1 : -1;
  return roundToTick(
    price - dir * fill.slippageTicks * fill.tickSize,
    fill.tickSize
  );
}

/**
 * Advance a position through one bar. Returns an exit if the bar closes the
 * position; otherwise applies the management plan (effective from the next
 * bar) and returns null.
 */
export function stepPosition(
  pos: SimPosition,
  bar: Bar,
  barMs: number,
  atr: number,
  fill: FillModel
): ExitEvent | null {
  const long = pos.side === "long";
  const dir = long ? 1 : -1;
  const closeT = bar.t + barMs;
  const slip = fill.slippageTicks * fill.tickSize;

  // Gap through a level at the open.
  const gapStop = long ? bar.o <= pos.stop : bar.o >= pos.stop;
  if (gapStop) {
    pos.mae = Math.max(pos.mae, (pos.entry - bar.o) * dir);
    return {
      price: roundToTick(bar.o - dir * slip, fill.tickSize),
      reason: "stop",
      t: bar.t,
    };
  }
  const gapTarget = long ? bar.o >= pos.target : bar.o <= pos.target;
  if (gapTarget) {
    pos.mfe = Math.max(pos.mfe, (bar.o - pos.entry) * dir);
    return { price: bar.o, reason: "target", t: bar.t };
  }

  const favorable = long ? bar.h : bar.l;
  const adverse = long ? bar.l : bar.h;

  const stopHit = long ? bar.l <= pos.stop : bar.h >= pos.stop;
  if (stopHit) {
    pos.mae = Math.max(pos.mae, (pos.entry - pos.stop) * dir);
    return {
      price: roundToTick(pos.stop - dir * slip, fill.tickSize),
      reason: "stop",
      t: closeT,
    };
  }

  const through = fill.limitNeedsTradeThrough ? fill.tickSize : 0;
  const targetHit = long
    ? bar.h >= pos.target + through
    : bar.l <= pos.target - through;
  if (targetHit) {
    pos.mfe = Math.max(pos.mfe, (pos.target - pos.entry) * dir);
    return { price: pos.target, reason: "target", t: closeT };
  }

  pos.mfe = Math.max(pos.mfe, (favorable - pos.entry) * dir);
  pos.mae = Math.max(pos.mae, (pos.entry - adverse) * dir);
  pos.barsHeld++;

  if (pos.plan.timeStopBars && pos.barsHeld >= pos.plan.timeStopBars) {
    return {
      price: marketExitPrice(pos, bar.c, fill),
      reason: "time_stop",
      t: closeT,
    };
  }

  applyManagement(pos, bar.c, atr, fill.tickSize);
  return null;
}

/**
 * Tighten the stop according to the plan. The stop only ever moves in the
 * position's favor, and never past the current price.
 */
export function applyManagement(
  pos: SimPosition,
  price: number,
  atr: number,
  tickSize: number
): boolean {
  const long = pos.side === "long";
  const dir = long ? 1 : -1;
  const risk = pos.initialRisk;
  if (!(risk > 0)) return false;

  let next = pos.stop;
  const better = (a: number, b: number) => (long ? a > b : a < b);

  if (pos.plan.breakevenAtR && pos.mfe >= pos.plan.breakevenAtR * risk) {
    if (better(pos.entry, next)) next = pos.entry;
  }

  if (
    pos.plan.trailAtrMult &&
    atr > 0 &&
    pos.mfe >= (pos.plan.trailAfterR ?? 1) * risk
  ) {
    const trail = roundToTick(price - dir * pos.plan.trailAtrMult * atr, tickSize);
    if (better(trail, next)) next = trail;
  }

  // A stop at or beyond the market would trigger immediately; leave a tick.
  const limit = price - dir * tickSize;
  if (better(next, limit)) next = roundToTick(limit, tickSize);

  if (better(next, pos.stop)) {
    pos.stop = next;
    return true;
  }
  return false;
}

/** Result of a closed simulated position, per contract. */
export interface SimOutcome {
  grossPnl: number;
  netPnl: number;
  r: number;
  mfeR: number;
  maeR: number;
}

export function settle(
  pos: SimPosition,
  exitPrice: number,
  tickSize: number,
  tickValue: number,
  feeRoundTurn: number
): SimOutcome {
  const dir = pos.side === "long" ? 1 : -1;
  const ticks = ((exitPrice - pos.entry) * dir) / tickSize;
  const grossPnl = ticks * tickValue;
  const netPnl = grossPnl - feeRoundTurn;
  const riskUsd = (pos.initialRisk / tickSize) * tickValue;
  return {
    grossPnl,
    netPnl,
    r: riskUsd > 0 ? netPnl / riskUsd : 0,
    mfeR: pos.initialRisk > 0 ? pos.mfe / pos.initialRisk : 0,
    maeR: pos.initialRisk > 0 ? pos.mae / pos.initialRisk : 0,
  };
}
