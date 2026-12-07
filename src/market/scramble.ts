/**
 * The same prices with their order scrambled, for asking whether the lab's
 * ideas find anything real.
 *
 * Each bar's move is replaced by the move of a bar at the same time of day
 * on a random day. Volatility and volume keep their shape through the day,
 * and the tails keep their weight; any pattern a strategy could trade on,
 * from one bar to the next or one day to the next, is gone. An idea that
 * does as well here as on the real prices is finding luck.
 */

import { roundToTick } from "../core/instruments";
import type { Rng } from "../core/random";
import { ctParts } from "../core/time";
import type { Bar } from "../core/types";

/** The largest move, as a share of price, a five-minute bar is believed to make */
const MAX_MOVE = 0.2;

interface Move {
  /** Open, close, and the wicks beyond them, as fractions of the prior close */
  gap: number;
  ret: number;
  up: number;
  down: number;
  v: number;
}

export function scrambleBars(bars: Bar[], tickSize: number, rng: Rng): Bar[] {
  if (bars.length < 2) return bars.map((b) => ({ ...b }));

  const slotOf = (t: number) => ctParts(t).minuteOfDay;
  const pools = new Map<number, Move[]>();
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i] as Bar;
    const prev = (bars[i - 1] as Bar).c;
    if (!(prev > 0)) continue;
    const move: Move = {
      gap: b.o / prev - 1,
      ret: b.c / prev - 1,
      up: (b.h - Math.max(b.o, b.c)) / prev,
      down: (Math.min(b.o, b.c) - b.l) / prev,
      v: b.v,
    };
    // A move measured against a price near zero is not a move any market
    // makes in five minutes; applied elsewhere it would be anything at all.
    if (Math.abs(move.gap) > MAX_MOVE || Math.abs(move.ret) > MAX_MOVE || move.up > MAX_MOVE || move.down > MAX_MOVE) continue;
    const slot = slotOf(b.t);
    const pool = pools.get(slot);
    if (pool) pool.push(move);
    else pools.set(slot, [move]);
  }

  const out: Bar[] = [{ ...(bars[0] as Bar) }];
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i] as Bar;
    const pool = pools.get(slotOf(b.t));
    const prev = (out[i - 1] as Bar).c;
    if (!pool || pool.length === 0 || !(prev > 0)) {
      out.push({ ...b });
      continue;
    }
    const m = pool[Math.floor(rng() * pool.length)] as Move;
    const o = roundToTick(prev * (1 + m.gap), tickSize);
    const c = roundToTick(prev * (1 + m.ret), tickSize);
    const h = Math.max(roundToTick(Math.max(o, c) + m.up * prev, tickSize), o, c);
    const l = Math.min(roundToTick(Math.min(o, c) - m.down * prev, tickSize), o, c);
    // Prices stay prices: a scrambled bar that would cross zero is the real one instead.
    if (!(l > 0) || ![o, h, c].every(Number.isFinite)) {
      out.push({ ...b });
      continue;
    }
    out.push({ t: b.t, o, h, l, c, v: m.v });
  }
  return out;
}
