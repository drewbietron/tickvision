/**
 * Shared domain types for the trading system.
 */

import type { MarketHours } from "./time";

export type Side = "long" | "short";
export type Timeframe = "1m" | "5m" | "15m" | "1h";
export type TradingMode = "paper" | "live";

/** OHLCV bar. `t` is the bar OPEN time in epoch milliseconds (UTC). */
export interface Bar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  /**
   * Volume bought at the offer and sold at the bid, from the trade stream
   * (see src/market/flow.ts). Absent where the flow was not wholly seen,
   * including all history from before it was recorded.
   */
  bv?: number;
  sv?: number;
}

export type AssetGroup = "equity_index" | "energy" | "metals" | "crypto" | "rates" | "fx" | "agriculture";

export interface InstrumentSpec {
  /**
   * The market, named by its full-size contract: "NQ" for the Nasdaq-100,
   * whichever size is traded. Prices, tests, signals and trades are all
   * kept under it.
   */
  symbol: string;
  /**
   * Exchange root of the contract size these numbers describe: "NQ" or
   * "MNQ" for the Nasdaq-100, "MBT" for Bitcoin. Orders, the broker's
   * positions and Topstep's per-product rules go by it.
   */
  root: string;
  /** The market's name, e.g. "Nasdaq-100" */
  name: string;
  /** The contract's own name, e.g. "Micro E-mini Nasdaq-100" */
  contractName: string;
  tickSize: number;
  /** Dollar value of one tick for one contract */
  tickValue: number;
  /** All-in round-turn cost per contract (commission + exchange + NFA), USD */
  feeRoundTurn: number;
  /**
   * What one contract counts for against Topstep's position limits, which
   * are stated in minis: 1 for a full-size contract, 0.1 for a micro. Micro
   * Bitcoin and Micro Ether are counted as minis.
   */
  miniEquivalent: number;
  /** Instruments in the same group are treated as correlated by the risk engine */
  group: AssetGroup;
  /** Smallest stop distance (ticks) the system will accept, to stay clear of "tight bracket" scalping */
  minStopTicks: number;
  /**
   * The market's own hours, where they are shorter than the account's: the
   * grains and livestock close early in the afternoon, and a position may
   * not be carried past that. Unset for a market that trades around the
   * clock.
   */
  hours?: MarketHours;
  /** The contract orders go to, resolved at runtime from the broker, e.g. "CON.F.US.MNQ.Z26" */
  contractId?: string;
  /**
   * The contract whose prices stand for the market: its full-size contract,
   * which a micro tracks one to one and which has the deeper history. Bars
   * and quotes come from this contract; orders go to `contractId`. Left
   * unset, the traded contract serves.
   */
  dataContractId?: string;
}

export const TIMEFRAME_MS: Record<Timeframe, number> = {
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
  "1h": 3_600_000,
};

/** Market regime label shared by the classifier, bandit and dashboard. */
export type Regime =
  | "trending_up"
  | "trending_down"
  | "ranging"
  | "volatile"
  | "quiet"
  | "unknown";

export const REGIMES: Regime[] = [
  "trending_up",
  "trending_down",
  "ranging",
  "volatile",
  "quiet",
];

/** Flat numeric feature map produced by the feature engine at each bar close. */
export type Features = Record<string, number>;

export interface FeatureSnapshot {
  symbol: string;
  tf: Timeframe;
  /** Bar open time of the bar these features were computed on */
  t: number;
  /** Time the bar closed (t + timeframe) */
  closeT: number;
  f: Features;
  /** Features from the previous bar, needed for cross conditions */
  prev: Features | null;
}

/** A trade idea produced by a deterministic scout, before any intelligence is applied. */
export interface Candidate {
  id?: number;
  t: number;
  symbol: string;
  strategyId: string;
  strategyName: string;
  side: Side;
  entry: number;
  stop: number;
  target: number;
  riskTicks: number;
  targetR: number;
  regime: Regime;
  session: string;
  features: Features;
  plan: ManagementPlan;
}

export interface ManagementPlan {
  /** Move stop to entry once open profit reaches this many R. 0/undefined disables. */
  breakevenAtR?: number;
  /** Trail the stop this many ATRs behind price once `trailAfterR` is reached. */
  trailAtrMult?: number;
  trailAfterR?: number;
  /** Exit at market after this many signal-timeframe bars. */
  timeStopBars?: number;
}

export type ExitReason =
  | "stop"
  | "trailing_stop"
  | "target"
  | "time_stop"
  | "flatten"
  | "thesis_invalidated"
  | "risk_halt"
  | "news_risk"
  | "price_limit"
  | "hedge_guard"
  | "manual"
  | "session_end"
  | "unknown";

export interface ClosedTradeSummary {
  symbol: string;
  strategyId: string;
  side: Side;
  qty: number;
  entryT: number;
  exitT: number;
  entryPrice: number;
  exitPrice: number;
  pnl: number;
  fees: number;
  rMultiple: number;
  exitReason: ExitReason;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const err = <T = never>(error: string): Result<T> => ({
  ok: false,
  error,
});
