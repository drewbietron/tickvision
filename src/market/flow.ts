/**
 * Order flow: who was the aggressor in each trade, counted per minute.
 *
 * The gateway streams every trade with the side that crossed the spread.
 * Summed per minute into volume bought at the offer and sold at the bid,
 * that is the raw material for delta and cumulative delta, which bars and
 * quotes cannot show.
 *
 * A minute's flow is handed over only when it is trustworthy: the stream was
 * up for the whole minute, and the volume counted is close to the volume the
 * bar reports. Otherwise the bar carries no flow at all, and strategies that
 * read flow stay quiet on it rather than act on a partial count.
 */

const MINUTE = 60_000;
/** Counted volume must be within this factor of the bar's own volume */
const VOLUME_TOLERANCE = 0.5;

export interface FlowTrade {
  t: number;
  size: number;
  side: "buy" | "sell";
}

/**
 * Trades from a stream message. The gateway's format is not documented in
 * one place, so either spelling is accepted: `{price, size, side}` or
 * `{price, volume, type}`, one trade or a list, where 0 is a buy at the
 * offer and 1 a sell at the bid. Anything else is dropped.
 */
export function parseTrades(data: unknown, now: number): FlowTrade[] {
  const list = Array.isArray(data) ? data : [data];
  const out: FlowTrade[] = [];
  for (const raw of list) {
    if (typeof raw !== "object" || raw === null) continue;
    const r = raw as Record<string, unknown>;
    const size = Number(r.size ?? r.volume);
    const code = Number(r.side ?? r.type);
    if (!(size > 0) || (code !== 0 && code !== 1)) continue;
    const stamped = typeof r.timestamp === "string" ? Date.parse(r.timestamp) : NaN;
    out.push({ t: Number.isFinite(stamped) ? stamped : now, size, side: code === 0 ? "buy" : "sell" });
  }
  return out;
}

interface Minute {
  buy: number;
  sell: number;
}

export interface FlowCoverage {
  /** One-minute bars offered, and those given flow */
  bars: number;
  withFlow: number;
  /** Trades counted since the stream started */
  trades: number;
}

export class OrderFlow {
  private minutes = new Map<string, Map<number, Minute>>();
  /** When the stream last came up; null while it is down */
  private upSince: number | null = null;
  private coverage: FlowCoverage = { bars: 0, withFlow: 0, trades: 0 };

  streamUp(t: number): void {
    this.upSince = t;
  }

  streamDown(): void {
    this.upSince = null;
    this.minutes.clear();
  }

  add(symbol: string, trades: FlowTrade[]): void {
    if (this.upSince === null) return;
    let bySymbol = this.minutes.get(symbol);
    if (!bySymbol) {
      bySymbol = new Map();
      this.minutes.set(symbol, bySymbol);
    }
    for (const tr of trades) {
      const start = Math.floor(tr.t / MINUTE) * MINUTE;
      const m = bySymbol.get(start) ?? { buy: 0, sell: 0 };
      if (tr.side === "buy") m.buy += tr.size;
      else m.sell += tr.size;
      bySymbol.set(start, m);
      this.coverage.trades++;
    }
  }

  /**
   * The flow of a closed one-minute bar stamped at its open, or undefined
   * when it was not wholly seen or does not add up. Older minutes are
   * forgotten as bars are handed over.
   */
  forBar(symbol: string, bar: { t: number; v: number }): { bv: number; sv: number } | undefined {
    this.coverage.bars++;
    const bySymbol = this.minutes.get(symbol);
    const m = bySymbol?.get(bar.t) ?? { buy: 0, sell: 0 };
    if (bySymbol) {
      for (const start of bySymbol.keys()) if (start <= bar.t) bySymbol.delete(start);
    }
    // The whole minute must have been watched.
    if (this.upSince === null || this.upSince > bar.t) return undefined;
    const counted = m.buy + m.sell;
    if (bar.v > 0) {
      if (Math.abs(counted - bar.v) > VOLUME_TOLERANCE * bar.v) return undefined;
    } else if (counted > 0) {
      return undefined;
    }
    this.coverage.withFlow++;
    return { bv: m.buy, sv: m.sell };
  }

  status(): FlowCoverage {
    return { ...this.coverage };
  }
}
