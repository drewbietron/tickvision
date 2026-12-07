/**
 * Paper broker. Simulates fills against the prices the engine is actually
 * seeing, with the same pessimistic assumptions as the backtester: slippage on
 * every market and stop fill, fees on every round turn, and a target that
 * only fills when price trades through it.
 *
 * State is persisted, so a restart does not lose open paper positions.
 */

import type { Clock } from "../core/clock";
import { roundToTick } from "../core/instruments";
import {
  err,
  ok,
  type Bar,
  type ExitReason,
  type InstrumentSpec,
  type Result,
  type Side,
} from "../core/types";
import type { KvStore } from "../storage/db";
import type {
  Broker,
  BrokerAccount,
  BrokerPosition,
  BrokerStatus,
  EntryFill,
  EntryRequest,
  ExitFill,
} from "./broker";

interface PaperPosition {
  symbol: string;
  side: Side;
  qty: number;
  entry: number;
  entryT: number;
  stop: number;
  target: number;
  tag: string;
}

interface PaperState {
  balance: number;
  positions: PaperPosition[];
}

export interface PaperBrokerOptions {
  startingBalance: number;
  slippageTicks?: number;
  /** A price older than this cannot be traded against */
  maxPriceAgeMs?: number;
  accountName?: string;
  /** The account being imitated. Each has its own simulated balance. */
  accountId?: string;
}

const stateKey = (accountId: string) => `paper_broker:${accountId}`;

export class PaperBroker implements Broker {
  readonly name = "paper";
  readonly mode = "paper" as const;

  private state: PaperState;
  private prices = new Map<string, { price: number; t: number }>();
  private exits: ExitFill[] = [];
  private readonly slippageTicks: number;
  private readonly maxPriceAgeMs: number;

  constructor(
    private instruments: Map<string, InstrumentSpec>,
    private kv: KvStore,
    private clock: Clock,
    private opts: PaperBrokerOptions
  ) {
    this.slippageTicks = opts.slippageTicks ?? 1;
    this.maxPriceAgeMs = opts.maxPriceAgeMs ?? 3 * 60_000;
    this.id = opts.accountId ?? "paper";
    this.accountName = opts.accountName ?? "Paper account";
    this.state = kv.get<PaperState>(stateKey(this.id)) ?? {
      balance: opts.startingBalance,
      positions: [],
    };
  }

  private id: string;
  private accountName: string;

  get accountId(): string {
    return this.id;
  }

  private persist(): void {
    this.kv.set(stateKey(this.id), this.state);
  }

  async selectAccount(
    id: string,
    startingBalance: number,
    name?: string
  ): Promise<Result<BrokerAccount>> {
    if (this.state.positions.length > 0) {
      return err("A position is open. Close it before changing account.");
    }
    this.persist();
    this.id = id;
    if (name) this.accountName = name;
    this.exits = [];
    this.state = this.kv.get<PaperState>(stateKey(id)) ?? {
      balance: startingBalance,
      positions: [],
    };
    this.persist();
    return this.account();
  }

  /** Take money out of the simulated account, as a payout does. */
  withdraw(amount: number): void {
    this.state.balance -= amount;
    this.persist();
  }

  private spec(symbol: string): InstrumentSpec | undefined {
    return this.instruments.get(symbol);
  }

  async connect(): Promise<Result<BrokerAccount>> {
    return this.account();
  }

  async account(): Promise<Result<BrokerAccount>> {
    return ok({
      id: this.id,
      name: this.accountName,
      balance: this.state.balance,
      canTrade: true,
    });
  }

  async positions(): Promise<Result<BrokerPosition[]>> {
    return ok(
      this.state.positions.map((p) => ({
        symbol: p.symbol,
        contractId: this.spec(p.symbol)?.contractId ?? p.symbol,
        side: p.side,
        qty: p.qty,
        avgPrice: p.entry,
      }))
    );
  }

  lastPrice(symbol: string): number | null {
    return this.prices.get(symbol)?.price ?? null;
  }

  async enter(req: EntryRequest): Promise<Result<EntryFill>> {
    const spec = this.spec(req.symbol);
    if (!spec) return err(`Unknown instrument ${req.symbol}`);
    if (!Number.isInteger(req.qty) || req.qty < 1) {
      return err(`Invalid quantity ${req.qty}`);
    }
    if (this.state.positions.some((p) => p.symbol === req.symbol)) {
      return err(`Already holding ${req.symbol}`);
    }

    const now = this.clock.now();
    const last = this.prices.get(req.symbol);
    if (!last || now - last.t > this.maxPriceAgeMs) {
      return err(`No recent price for ${req.symbol}`);
    }

    const dir = req.side === "long" ? 1 : -1;
    const price = roundToTick(
      last.price + dir * this.slippageTicks * spec.tickSize,
      spec.tickSize
    );
    if ((price - req.stopPrice) * dir <= 0) {
      return err("Price has already reached the stop");
    }
    if ((req.targetPrice - price) * dir <= 0) {
      return err("Price has already reached the target");
    }

    this.state.positions.push({
      symbol: req.symbol,
      side: req.side,
      qty: req.qty,
      entry: price,
      entryT: now,
      stop: req.stopPrice,
      target: req.targetPrice,
      tag: req.tag,
    });
    this.persist();

    return ok({
      price,
      t: now,
      stopPrice: req.stopPrice,
      targetPrice: req.targetPrice,
      refs: { tag: req.tag },
    });
  }

  async moveStop(symbol: string, stopPrice: number): Promise<Result<void>> {
    const pos = this.state.positions.find((p) => p.symbol === symbol);
    if (!pos) return err(`No position in ${symbol}`);
    const spec = this.spec(symbol);
    const last = this.prices.get(symbol);
    const dir = pos.side === "long" ? 1 : -1;
    if (last && (last.price - stopPrice) * dir <= 0) {
      return err("Stop would be at or through the market");
    }
    pos.stop = spec ? roundToTick(stopPrice, spec.tickSize) : stopPrice;
    this.persist();
    return ok(undefined);
  }

  private settle(
    pos: PaperPosition,
    price: number,
    reason: ExitReason,
    t: number
  ): ExitFill {
    const spec = this.spec(pos.symbol) as InstrumentSpec;
    const dir = pos.side === "long" ? 1 : -1;
    const ticks = ((price - pos.entry) * dir) / spec.tickSize;
    const fees = spec.feeRoundTurn * pos.qty;
    const pnl = ticks * spec.tickValue * pos.qty - fees;

    this.state.balance += pnl;
    this.state.positions = this.state.positions.filter((p) => p !== pos);
    this.persist();

    return { symbol: pos.symbol, price, t, reason, qty: pos.qty, pnl, fees };
  }

  async close(symbol: string, reason: ExitReason): Promise<Result<ExitFill>> {
    const pos = this.state.positions.find((p) => p.symbol === symbol);
    if (!pos) return err(`No position in ${symbol}`);
    const spec = this.spec(symbol);
    const last = this.prices.get(symbol);
    if (!spec || !last) return err(`No price for ${symbol}`);

    const dir = pos.side === "long" ? 1 : -1;
    const price = roundToTick(
      last.price - dir * this.slippageTicks * spec.tickSize,
      spec.tickSize
    );
    return ok(this.settle(pos, price, reason, this.clock.now()));
  }

  async pollExits(): Promise<ExitFill[]> {
    const out = this.exits;
    this.exits = [];
    return out;
  }

  /** A live quote: resting orders trigger the moment price reaches them. */
  onPrice(symbol: string, price: number, t: number): void {
    if (!Number.isFinite(price) || price <= 0) return;
    this.prices.set(symbol, { price, t });
    const spec = this.spec(symbol);
    if (!spec) return;

    for (const pos of [...this.state.positions]) {
      if (pos.symbol !== symbol) continue;
      const long = pos.side === "long";
      const dir = long ? 1 : -1;

      if (long ? price <= pos.stop : price >= pos.stop) {
        // Filled at the stop or at the price that jumped past it, whichever is worse
        const trigger = long ? Math.min(pos.stop, price) : Math.max(pos.stop, price);
        const fill = roundToTick(
          trigger - dir * this.slippageTicks * spec.tickSize,
          spec.tickSize
        );
        this.exits.push(this.settle(pos, fill, "stop", t));
      } else if (
        long ? price >= pos.target + spec.tickSize : price <= pos.target - spec.tickSize
      ) {
        this.exits.push(this.settle(pos, pos.target, "target", t));
      }
    }
  }

  /** A closed bar: used when no quote stream is available. */
  onBar(symbol: string, bar: Bar, barMs: number): void {
    const spec = this.spec(symbol);
    if (!spec) return;
    const closeT = bar.t + barMs;
    const slip = this.slippageTicks * spec.tickSize;

    for (const pos of [...this.state.positions]) {
      // Skip bars that ended before the entry. A bar the entry fell inside is
      // kept: it may include prices from before the fill, which can only make
      // the simulation harsher, never kinder.
      if (pos.symbol !== symbol || closeT <= pos.entryT) continue;

      const long = pos.side === "long";
      const dir = long ? 1 : -1;

      const gapStop = long ? bar.o <= pos.stop : bar.o >= pos.stop;
      const gapTarget = long ? bar.o >= pos.target : bar.o <= pos.target;
      const stopHit = long ? bar.l <= pos.stop : bar.h >= pos.stop;
      const targetHit = long
        ? bar.h >= pos.target + spec.tickSize
        : bar.l <= pos.target - spec.tickSize;

      if (gapStop) {
        this.exits.push(
          this.settle(pos, roundToTick(bar.o - dir * slip, spec.tickSize), "stop", bar.t)
        );
      } else if (gapTarget) {
        this.exits.push(this.settle(pos, bar.o, "target", bar.t));
      } else if (stopHit) {
        this.exits.push(
          this.settle(pos, roundToTick(pos.stop - dir * slip, spec.tickSize), "stop", closeT)
        );
      } else if (targetHit) {
        this.exits.push(this.settle(pos, pos.target, "target", closeT));
      }
    }
    this.prices.set(symbol, { price: bar.c, t: closeT });
  }

  status(): BrokerStatus {
    return { connected: true, detail: "Simulated fills, no orders sent" };
  }

  /** Reset the simulated account. */
  reset(balance = this.opts.startingBalance): void {
    this.state = { balance, positions: [] };
    this.exits = [];
    this.persist();
  }
}
