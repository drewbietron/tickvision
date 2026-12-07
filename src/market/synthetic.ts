/**
 * Synthetic market data for tests and demos.
 *
 * Generates bars with regime switching, intraday volatility and volume
 * seasonality, and the real Globex session schedule. It exists to exercise the
 * machinery. It says nothing about real markets, and results on it must never
 * be read as evidence that a strategy works.
 */

import { roundToTick } from "../core/instruments";
import { gaussian, seededRng, type Rng } from "../core/random";
import { ctParts, isTradableTime, type SessionRules } from "../core/time";
import { TIMEFRAME_MS, type Bar, type Timeframe } from "../core/types";

export interface SyntheticOptions {
  symbol: string;
  tf: Timeframe;
  /** Start time, epoch ms */
  from: number;
  /** End time, epoch ms */
  to: number;
  startPrice: number;
  tickSize: number;
  /** Typical per-bar volatility as a fraction of price, before seasonality */
  barVol: number;
  seed: number;
}

type SimRegime = "up" | "down" | "range" | "wild";

interface RegimeParams {
  drift: number;
  vol: number;
  meanRevert: number;
}

const REGIME: Record<SimRegime, RegimeParams> = {
  up: { drift: 0.12, vol: 1, meanRevert: 0 },
  down: { drift: -0.12, vol: 1.1, meanRevert: 0 },
  range: { drift: 0, vol: 0.7, meanRevert: 0.08 },
  wild: { drift: 0, vol: 1.9, meanRevert: 0.02 },
};

const SESSION: SessionRules = { hardCloseMin: 16 * 60, holidays: new Set() };

/** Volatility and volume run highest around the regular-hours open and close. */
function seasonality(minuteOfDay: number): number {
  const bump = (center: number, width: number, height: number) =>
    height * Math.exp(-((minuteOfDay - center) ** 2) / (2 * width * width));
  return (
    0.45 +
    bump(8 * 60 + 45, 45, 1.4) + // regular-hours open
    bump(14 * 60 + 30, 40, 0.8) + // close
    bump(2 * 60, 60, 0.3) // European open
  );
}

function nextRegime(rng: Rng, current: SimRegime): SimRegime {
  const r = rng();
  if (current === "range") return r < 0.4 ? "up" : r < 0.8 ? "down" : "wild";
  if (current === "wild") return r < 0.6 ? "range" : r < 0.8 ? "up" : "down";
  return r < 0.55 ? "range" : r < 0.75 ? "wild" : current === "up" ? "down" : "up";
}

export function generateBars(options: SyntheticOptions): Bar[] {
  const rng = seededRng(options.seed);
  const barMs = TIMEFRAME_MS[options.tf];
  const bars: Bar[] = [];

  let price = options.startPrice;
  let anchor = price;
  let regime: SimRegime = "range";
  let regimeBarsLeft = 40;

  const start = Math.ceil(options.from / barMs) * barMs;
  for (let t = start; t < options.to; t += barMs) {
    if (!isTradableTime(t, SESSION)) continue;

    if (--regimeBarsLeft <= 0) {
      regime = nextRegime(rng, regime);
      regimeBarsLeft = 20 + Math.floor(rng() * 90);
      anchor = price;
    }

    const params = REGIME[regime];
    const season = seasonality(ctParts(t).minuteOfDay);
    const sigma = options.barVol * params.vol * season * price;

    const open = price;
    const pull = params.meanRevert * (anchor - price);
    const move = params.drift * sigma + pull + gaussian(rng) * sigma;
    const closePrice = Math.max(open + move, options.tickSize * 10);

    const wiggle = Math.abs(gaussian(rng)) * sigma * 0.6;
    const high = Math.max(open, closePrice) + wiggle * rng();
    const low = Math.min(open, closePrice) - wiggle * rng();
    const volume = Math.max(
      1,
      Math.round(
        600 * season * params.vol * (0.6 + rng() * 0.8) * (barMs / 60_000)
      )
    );

    bars.push({
      t,
      o: roundToTick(open, options.tickSize),
      h: roundToTick(high, options.tickSize),
      l: roundToTick(low, options.tickSize),
      c: roundToTick(closePrice, options.tickSize),
      v: volume,
    });
    price = closePrice;
  }

  // Rounding can leave high/low inside the body by a tick; restore the invariant.
  for (const b of bars) {
    b.h = Math.max(b.h, b.o, b.c);
    b.l = Math.min(b.l, b.o, b.c);
  }
  return bars;
}
