/**
 * Broker interface. The engine trades through this and nothing else, so paper
 * and live trading run the same code path up to the final order call.
 */

import type {
  Bar,
  ExitReason,
  Result,
  Side,
  TradingMode,
} from "../core/types";

export interface BrokerAccount {
  id: string;
  name: string;
  balance: number;
  canTrade: boolean;
}

export interface BrokerPosition {
  symbol: string;
  contractId: string;
  side: Side;
  qty: number;
  avgPrice: number;
}

export interface EntryRequest {
  symbol: string;
  side: Side;
  qty: number;
  /** Price at the moment of the signal */
  refPrice: number;
  stopPrice: number;
  targetPrice: number;
  /** Unique per order; lets the engine recognize its own orders */
  tag: string;
}

export interface EntryFill {
  price: number;
  t: number;
  /** Stop and target as actually placed, which may differ from the request by slippage */
  stopPrice: number;
  targetPrice: number;
  refs: Record<string, unknown>;
}

export interface ExitFill {
  symbol: string;
  price: number;
  t: number;
  reason: ExitReason;
  qty: number;
  /** Net of fees, for the whole position */
  pnl: number;
  fees: number;
}

export interface BrokerStatus {
  connected: boolean;
  detail: string;
}

export interface Broker {
  readonly name: string;
  readonly mode: TradingMode;

  /** The id of the account being traded; null until one is selected */
  readonly accountId: string | null;
  /**
   * Trade this account from now on, and no other. Refused while the engine
   * holds a position, so nothing is left behind on the account being left.
   */
  selectAccount(id: string, startingBalance: number, name?: string): Promise<Result<BrokerAccount>>;

  connect(): Promise<Result<BrokerAccount>>;
  account(): Promise<Result<BrokerAccount>>;
  /** Every open position on the account, including any the engine did not open */
  positions(): Promise<Result<BrokerPosition[]>>;

  /** Enter at market with a protective stop and a target resting at the broker. */
  enter(req: EntryRequest): Promise<Result<EntryFill>>;
  moveStop(symbol: string, stopPrice: number): Promise<Result<void>>;
  close(symbol: string, reason: ExitReason): Promise<Result<ExitFill>>;

  /** Positions closed by their own stop or target since the last call. */
  pollExits(): Promise<ExitFill[]>;

  /** Latest price the broker knows for a symbol, if any */
  lastPrice(symbol: string): number | null;
  onPrice(symbol: string, price: number, t: number): void;
  onBar(symbol: string, bar: Bar, barMs: number): void;

  status(): BrokerStatus;
}
